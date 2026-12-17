// The Coin Flip: a control Trader that calls no model. It decides on the same
// evenings as the AI Traders of its cadence, from the same briefing pack and
// under the same rules (long-only, the position cap, no borrowing), but every
// choice is a coin toss. If the AI Traders can't do better than it, their
// picks are no better than luck.
//
// The tosses come from a seeded generator: the seed is the Trader's name and
// the decision date, and it is stored with the run, so any evening can be
// replayed and gives the same orders.
import { checkOrders } from '../core/complianceDesk.js'
import { toMicro } from '../core/money.js'
import { rulesFor } from '../core/portfolio.js'
import { ensureModel } from './models.js'
import { cashDay, traderBriefing } from './trader.js'

/** @typedef {import('bun:sqlite').Database} Database */

export const COIN_FLIP_NAME = 'Coin Flip'
/** The models row its runs point at: no provider, nothing to pay. */
export const COIN_MODEL = { provider: 'coin', model_version: 'coin-flip', effort: 'default', input: 0, cached: 0, output: 0 }
export const MARKET_VIEW = 'The Coin Flip has no view of the market: every choice it makes is a coin toss, as a yardstick for luck.'
export const SELL_REASON = 'Tails for this holding, so the Coin Flip sells all of it.'
export const BUY_REASON = 'Heads, so the Coin Flip buys a ticker picked at random from the menu, for a random amount up to what the rules allow.'
export const HOLD_REASON = 'The coins came up tails, so the Coin Flip makes no trades this time.'

/**
 * A 32-bit seed from a string (FNV-1a).
 * @param {string} text
 */
export function seedOf(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return h >>> 0
}

/**
 * A small seeded generator (mulberry32): the same seed gives the same numbers, from 0 up to 1.
 * @param {number} seed
 * @returns {() => number}
 */
export function seededRandom(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The seed text for one Trader's evening. @param {string} name @param {string} date */
export const seedText = (name, date) => `coin-flip|${name}|${date}`

/**
 * The tickers a Trader may buy tonight, from the briefing pack (on_menu true).
 * @param {string} content the pack's JSON
 * @returns {string[]}
 */
export function menuOf(content) {
  const { prices } = JSON.parse(content)
  const ticker = prices.columns.indexOf('ticker')
  const onMenu = prices.columns.indexOf('on_menu')
  return /** @type {any[][]} */ (prices.rows).filter((r) => r[onMenu] === true).map((r) => String(r[ticker])).sort()
}

/**
 * The Coin Flip's orders for one evening. Every holding gets a toss: tails
 * sells all of it. Then it tosses one coin for each position the cap leaves
 * room for (five at a 20% cap): each heads buys a ticker it doesn't hold,
 * picked at random from the menu, for a random amount up to the cap or the
 * cash left. On average that keeps about half the money in stocks: a coin
 * flip between cash and the market. The tosses are drawn in a fixed order, so
 * the same generator always gives the same orders.
 * @param {object} o
 * @param {ReturnType<typeof traderBriefing>['portfolio']} o.portfolio what an AI Trader is shown (dollars)
 * @param {string[]} o.menu tickers that may be bought
 * @param {number} o.capPct the position cap, percent of the portfolio
 * @param {() => number} o.random
 */
export function coinFlipOrders({ portfolio, menu, capPct, random }) {
  const toss = () => random() < 0.5
  /** @type {Array<{ side: 'buy' | 'sell', ticker: string, amount_usd: number | null, sell_all: boolean, reason: string }>} */
  const orders = []
  const holdings = [...portfolio.positions].sort((a, b) => a.ticker.localeCompare(b.ticker))
  for (const p of holdings) {
    if (!toss()) orders.push({ side: 'sell', ticker: p.ticker, amount_usd: null, sell_all: true, reason: SELL_REASON })
  }
  const held = new Set(holdings.map((p) => p.ticker))
  const choices = menu.filter((t) => !held.has(t))
  // max_buy_usd is the cap in dollars for a ticker not held, already net of cash and rounded down.
  const capUsd = portfolio.max_buy_usd
  const coins = Math.max(1, Math.floor(100 / capPct))
  let cash = portfolio.cash_usd
  for (let i = 0; i < coins; i++) {
    if (!toss() || !choices.length) continue
    const ticker = choices.splice(Math.floor(random() * choices.length), 1)[0]
    const amount = Math.floor(random() * Math.min(capUsd, cash) * 100) / 100
    if (amount < 1) continue
    cash -= amount
    orders.push({ side: 'buy', ticker, amount_usd: amount, sell_all: false, reason: BUY_REASON })
  }
  return { orders, no_trades_reason: orders.length ? null : HOLD_REASON, market_view: MARKET_VIEW, journal: '' }
}

/**
 * Run a Coin Flip Trader on a briefing pack: toss, record the run (cost
 * nothing) and the decision, and hand the orders to the Compliance Desk.
 * @param {object} o
 * @param {Database} o.db
 * @param {number} o.traderId
 * @param {number} o.packId
 * @param {boolean} [o.dryRun]
 * @param {() => Date} o.now
 * @returns {import('./trader.js').TraderRunResult}
 */
export function runCoinFlip({ db, traderId, packId, dryRun = false, now }) {
  const trader = /** @type {{ name: string }} */ (db.query('SELECT name FROM traders WHERE id = ?').get(traderId))
  const pack = /** @type {{ trading_date: string, content: string }} */ (db.query('SELECT trading_date, content FROM briefing_packs WHERE id = ?').get(packId))
  const date = pack.trading_date
  const cashOn = cashDay(db, traderId, date, dryRun)
  const { portfolio } = traderBriefing(db, traderId, date, cashOn)
  const rules = rulesFor(db, traderId, date)
  const seed = seedText(trader.name, date)
  const answer = coinFlipOrders({ portfolio, menu: menuOf(pack.content), capPct: rules.position_cap_pct, random: seededRandom(seedOf(seed)) })
  const at = now().toISOString()
  const modelId = ensureModel(db, COIN_MODEL, now())
  return db.transaction(() => {
    const { id: runId } = /** @type {{ id: number }} */ (
      db.query(`INSERT INTO runs (kind, trader_id, model_id, pack_id, dry_run, status, attempt, prompt, response, started_at, finished_at)
                VALUES ('trader', ?, ?, ?, ?, 'succeeded', 1, ?, ?, ?, ?) RETURNING id`)
        .get(traderId, modelId, packId, dryRun ? 1 : 0, JSON.stringify({ coinFlip: { seed, portfolio } }), JSON.stringify(answer), at, at)
    )
    db.run('INSERT INTO decisions (run_id, trader_id, trading_date, market_view, journal, no_trades_reason) VALUES (?, ?, ?, ?, ?, ?)',
      [runId, traderId, date, answer.market_view, answer.journal, answer.no_trades_reason])
    const verdicts = checkOrders(db, {
      traderId, runId, date, dryRun, cashOn, now: now(),
      orders: answer.orders.map((o) => ({ side: o.side, ticker: o.ticker, sellAll: o.sell_all, amountMicro: o.amount_usd === null ? null : toMicro(o.amount_usd), reason: o.reason })),
    })
    return { ok: true, runId, costMicro: 0, verdicts }
  })()
}
