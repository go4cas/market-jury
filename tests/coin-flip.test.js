import { beforeEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import traderAnswer from './recorded/trader-answer.json'
import columnistDaily from './recorded/columnist-daily.json'
import { BUY_REASON, coinFlipOrders, HOLD_REASON, seededRandom, seedOf, seedText, SELL_REASON } from '../agents/coinFlip.js'
import { columnistData } from '../agents/columnist.js'
import { migrate } from '../db/index.js'
import { ensureControls, startExperiment } from '../jobs/experiment.js'
import { tick } from '../jobs/schedule.js'
import { createAlpaca } from '../market/alpaca.js'
import { saveCalendar } from '../market/store.js'
import { fakeAlpacaFetch } from './fake-alpaca.js'
import { testDb } from './helpers.js'
import { calendar2026, testMarket, TEST_MENU } from './market-fixture.js'

/** A portfolio as an AI Trader is shown it (dollars). */
const portfolio = (/** @type {Partial<ReturnType<typeof base>>} */ p = {}) => ({ ...base(), ...p })
const base = () => ({ date: '2026-11-23', total_value_usd: 1000, cash_usd: 1000, starting_value_usd: 1000, max_buy_usd: 200, positions: /** @type {any[]} */ ([]) })
const MENU = ['AAPL', 'AMZN', 'GOOGL', 'JPM', 'MSFT', 'NVDA', 'QQQ', 'SPY', 'XLE', 'XLV']

describe('the Coin Flip tosses', () => {
  test('the same seed always gives the same numbers, and another seed others', () => {
    const a = seededRandom(seedOf(seedText('Coin Flip daily', '2026-11-23')))
    const b = seededRandom(seedOf(seedText('Coin Flip daily', '2026-11-23')))
    const c = seededRandom(seedOf(seedText('Coin Flip daily', '2026-11-24')))
    const first = Array.from({ length: 20 }, a)
    expect(Array.from({ length: 20 }, b)).toEqual(first)
    expect(Array.from({ length: 20 }, c)).not.toEqual(first)
    expect(first.every((x) => x >= 0 && x < 1)).toBe(true)
  })

  test('buys only menu tickers it does not hold, within the cap and the cash, at most one per coin', () => {
    for (let day = 0; day < 200; day++) {
      const held = [{ ticker: 'AAPL', value_usd: 150, max_buy_usd: 50 }]
      const p = portfolio({ cash_usd: 500, max_buy_usd: 200, positions: held })
      const { orders, no_trades_reason: why } = coinFlipOrders({ portfolio: p, menu: MENU, capPct: 20, random: seededRandom(day) })
      const buys = orders.filter((o) => o.side === 'buy')
      const sells = orders.filter((o) => o.side === 'sell')
      expect(buys.length).toBeLessThanOrEqual(5)
      expect(new Set(buys.map((o) => o.ticker)).size).toBe(buys.length)
      expect(buys.every((o) => MENU.includes(o.ticker) && o.ticker !== 'AAPL' && o.reason === BUY_REASON)).toBe(true)
      expect(buys.every((o) => /** @type {number} */ (o.amount_usd) >= 1 && /** @type {number} */ (o.amount_usd) <= 200)).toBe(true)
      expect(buys.reduce((s, o) => s + /** @type {number} */ (o.amount_usd), 0)).toBeLessThanOrEqual(500)
      expect(sells.every((o) => o.ticker === 'AAPL' && o.sell_all && o.reason === SELL_REASON)).toBe(true)
      expect(why).toBe(orders.length ? null : HOLD_REASON)
    }
  })

  test('a looser cap means more coins: one for each position the cap leaves room for', () => {
    const most = (/** @type {number} */ capPct) => Math.max(...Array.from({ length: 300 }, (_, i) =>
      coinFlipOrders({ portfolio: portfolio({ max_buy_usd: 1000 * capPct / 100 }), menu: MENU, capPct, random: seededRandom(i) }).orders.length))
    expect(most(50)).toBe(2)
    expect(most(25)).toBe(4)
  })

  test('over many evenings, about half the holdings are sold and about half the coins buy', () => {
    let sells = 0
    let buys = 0
    const evenings = 2000
    for (let i = 0; i < evenings; i++) {
      const positions = MENU.slice(0, 2).map((ticker) => ({ ticker, value_usd: 100, max_buy_usd: 100 }))
      const { orders } = coinFlipOrders({ portfolio: portfolio({ positions, cash_usd: 800 }), menu: MENU, capPct: 20, random: seededRandom(i) })
      sells += orders.filter((o) => o.side === 'sell').length
      buys += orders.filter((o) => o.side === 'buy').length
    }
    expect(sells / (evenings * 2)).toBeCloseTo(0.5, 1)
    expect(buys / (evenings * 5)).toBeCloseTo(0.5, 1)
  })
})

describe('the Coin Flip in the experiment', () => {
  /** @type {import('bun:sqlite').Database} */
  let db
  let clock = new Date()
  const now = () => clock
  const context = () => ({
    db, now, menu: TEST_MENU, sleep: async () => {},
    alpaca: createAlpaca({ keyId: 'k', secretKey: 's', fetch: fakeAlpacaFetch(testMarket(), { pageSize: 500 }).fetch, sleep: async () => {}, now }),
    languageModel: () => model,
  })
  /** A stand-in model for the AI Traders and the Columnist (the Coin Flip never calls it). */
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => ({
      content: [{ type: 'text', text: JSON.stringify(String(options.prompt[0].content).includes('Market Columnist') ? columnistDaily : traderAnswer) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: undefined }, outputTokens: { total: 200, text: 200, reasoning: undefined } },
      warnings: [],
    }),
  })

  beforeEach(() => {
    db = testDb()
    saveCalendar(db, calendar2026())
  })

  test('joins a running experiment on its next evening, once, with a change-log entry', () => {
    clock = new Date('2026-11-23T17:00:00Z')
    startExperiment(db, { now: clock })
    // As a server that ran before this version.
    for (const table of ['rule_sets', 'cash_ledger']) db.run(`DELETE FROM ${table} WHERE trader_id IN (SELECT id FROM traders WHERE kind = 'control')`)
    db.run("DELETE FROM traders WHERE kind = 'control'")
    clock = new Date('2026-11-24T23:00:00Z') // Tuesday, after the evening run's time
    expect(ensureControls(db, clock)).toBe(2)
    expect(db.query("SELECT name, cadence, started_on, track_id, model_id IS NOT NULL AS model FROM traders WHERE kind = 'control' ORDER BY id").all()).toEqual([
      { name: 'Coin Flip daily', cadence: 'daily', started_on: '2026-11-25', track_id: null, model: 1 },
      { name: 'Coin Flip weekly', cadence: 'weekly', started_on: '2026-11-27', track_id: null, model: 1 },
    ])
    expect(db.query("SELECT effective_on, area FROM platform_changes WHERE area = 'Cast'").all()).toEqual([{ effective_on: '2026-11-25', area: 'Cast' }])
    expect(db.query("SELECT amount_micro, trading_date FROM cash_ledger l JOIN traders t ON t.id = l.trader_id WHERE t.name = 'Coin Flip daily'").all())
      .toEqual([{ amount_micro: 1_000_000_000, trading_date: '2026-11-25' }])
    expect(ensureControls(db, clock)).toBe(0)
  })

  test('decides each evening at no cost, with its seed stored, and the Compliance Desk checks its orders', async () => {
    clock = new Date('2026-11-23T17:00:00Z')
    startExperiment(db, { now: clock })
    clock = new Date('2026-11-23T22:00:00Z')
    await tick(context())
    const run = /** @type {any} */ (db.query("SELECT r.id, r.status, r.cost_micro, r.prompt, r.response FROM runs r JOIN traders t ON t.id = r.trader_id WHERE t.name = 'Coin Flip daily'").get())
    expect(run).toMatchObject({ status: 'succeeded', cost_micro: 0 })
    expect(JSON.parse(run.prompt).coinFlip.seed).toBe(seedText('Coin Flip daily', '2026-11-23'))
    const answer = JSON.parse(run.response)
    const orders = /** @type {any[]} */ (db.query('SELECT side, ticker, amount_micro, verdict, status FROM orders WHERE run_id = ? ORDER BY id').all(run.id))
    expect(orders.map((o) => [o.side, o.ticker])).toEqual(answer.orders.map((/** @type {any} */ o) => [o.side, o.ticker]))
    // It plays by the rules it is given, so nothing it asks for breaks one.
    expect(orders.every((o) => o.verdict === 'accepted' && o.status === 'queued')).toBe(true)
    expect(db.query("SELECT market_view FROM decisions d JOIN traders t ON t.id = d.trader_id WHERE t.name = 'Coin Flip daily'").get()).toEqual({ market_view: answer.market_view })

    // Replayed on a fresh copy of the same evening, the tosses give the same orders.
    const first = orders.map((o) => [o.side, o.ticker, o.amount_micro])
    db = testDb()
    saveCalendar(db, calendar2026())
    clock = new Date('2026-11-23T17:00:00Z')
    startExperiment(db, { now: clock })
    clock = new Date('2026-11-23T22:00:00Z')
    await tick(context())
    expect(db.query("SELECT o.side, o.ticker, o.amount_micro FROM orders o JOIN traders t ON t.id = o.trader_id WHERE t.name = 'Coin Flip daily' ORDER BY o.id").values()).toEqual(first)
  })

  test("the Columnist is told it is a control, and how the AI Traders compare with it", async () => {
    clock = new Date('2026-11-23T17:00:00Z')
    startExperiment(db, { now: clock })
    clock = new Date('2026-11-24T22:00:00Z')
    await tick(context())
    clock = new Date('2026-11-25T22:00:00Z')
    await tick(context())
    const data = columnistData(db, '2026-11-25', '2026-11-25')
    expect(data.traders.find((t) => t.trader === 'Coin Flip daily')?.kind).toContain('Control, not an AI')
    expect(data.facts.summary).toContain('Coin Flip daily and Coin Flip weekly are controls that pick at random')
    expect(data.facts.summary).toMatch(/\d+ of 8 AI Traders did better than the Coin Flip of their cadence/)
  })
})

test('rebuilding the traders table keeps every Trader and every link to it', () => {
  const db = testDb()
  saveCalendar(db, calendar2026())
  startExperiment(db, { now: new Date('2026-11-23T17:00:00Z') })
  const before = db.query('SELECT * FROM traders ORDER BY id').all()
  db.run("DELETE FROM schema_migrations WHERE name = '0018_coin_flip_control.sql'")
  expect(migrate(db)).toEqual(['0018_coin_flip_control.sql'])
  expect(db.query('SELECT * FROM traders ORDER BY id').all()).toEqual(before)
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
  expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
  expect(() => db.run("INSERT INTO cash_ledger (trader_id, kind, amount_micro, trading_date, created_at) VALUES (999, 'start', 1, '2026-11-23', 'x')")).toThrow()
})
