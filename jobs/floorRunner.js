// The Floor Runner: after the close, collect the day's prices, headlines and
// corporate actions, then build the briefing pack (and the weekly pack after
// the week's last trading day). Safe to run again for the same day.
import { closeInstant, isLastTradingDayOfWeek, isTradingDay, previousTradingDay, tradingDaysBack } from '../core/calendar.js'
import { ensureStockMenu, saveBars, saveCalendar, saveCorporateActions, saveNews, trackedInstruments } from '../market/store.js'
import { buildDailyPack, buildWeeklyPack, packExists, savePack } from '../market/briefingPack.js'
import defaultMenu from '../market/stock-menu.json'

/** @typedef {import('bun:sqlite').Database} Database */
/** @typedef {import('../market/alpaca.js').Alpaca} Alpaca */
/** @typedef {import('../market/store.js').StockMenu} StockMenu */

export const CALENDAR_END = '2029-12-31'
const HISTORY_TRADING_DAYS = 63 // the 3-month change
const CORPORATE_ACTIONS_AHEAD_DAYS = 45
// A close more than half up or down on the day, with no split or spin-off, is flagged.
const BIG_MOVE = 0.5
// Headlines are fetched an hour at a time, each hour with its own cap, so a
// busy afternoon can't push the night's and the morning's news out.
const NEWS_PIECE_MS = 3_600_000
const NEWS_MAX_PER_PIECE = 1000

/** @param {string} date @param {number} days */
const addDays = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/**
 * @param {object} options
 * @param {Database} options.db
 * @param {Alpaca} options.alpaca
 * @param {string} options.date the trading day to collect (New York date)
 * @param {StockMenu} [options.menu] the default menu, loaded on the very first run
 * @param {() => Date} [options.now]
 * @param {number} [options.newsMaxPerHour] headlines kept per hour of the window
 * @returns {Promise<{ daily: number | null, weekly: number | null, skipped?: string, newsCapped?: number, unpricedSpinOffs?: string[], bigMoves?: Array<{ ticker: string, changePct: number }> }>}
 */
export async function runFloorRunner({ db, alpaca, date, menu = defaultMenu, now = () => new Date(), newsMaxPerHour = NEWS_MAX_PER_PIECE }) {
  ensureStockMenu(db, menu, date)

  // The calendar: fetch once, far enough back for three months of history and forward to 2029.
  const calendarReaches = db.query("SELECT 1 FROM trading_days WHERE calendar = 'XNYS' AND date >= ?").get(addDays(date, 30))
  const calendarStarts = db.query("SELECT 1 FROM trading_days WHERE calendar = 'XNYS' AND date <= ?").get(addDays(date, -120))
  if (!calendarReaches || !calendarStarts) saveCalendar(db, await alpaca.calendar(addDays(date, -150), CALENDAR_END))

  if (!isTradingDay(db, date)) return { daily: null, weekly: null, skipped: `The market is closed on ${date}.` }

  const weekly = isLastTradingDayOfWeek(db, date)
  if (packExists(db, 'daily', date) && (!weekly || packExists(db, 'weekly', date))) {
    return { daily: packId(db, 'daily', date), weekly: weekly ? packId(db, 'weekly', date) : null }
  }

  const tickers = trackedInstruments(db).map((i) => i.ticker)

  // Prices: everything since the last stored day, reaching back three months on the first run.
  const historyStart = /** @type {string} */ (tradingDaysBack(db, date, HISTORY_TRADING_DAYS) ?? addDays(date, -100))
  const lastStored = /** @type {{ last: string | null }} */ (db.query('SELECT MAX(date) AS last FROM daily_bars WHERE date < ?').get(date)).last
  const barsFrom = lastStored && lastStored > historyStart ? addDays(lastStored, 1) : historyStart
  saveBars(db, await alpaca.dailyBars(tickers, barsFrom, date), 'alpaca')

  // Headlines published since the previous close.
  const previous = previousTradingDay(db, date)
  const close = /** @type {Date} */ (closeInstant(db, date))
  const newsFrom = previous ? /** @type {Date} */ (closeInstant(db, previous)) : new Date(close.getTime() - 86_400_000)
  let newsCapped = 0
  for (let start = newsFrom.getTime(); start < close.getTime(); start += NEWS_PIECE_MS) {
    const items = await alpaca.news(new Date(start), new Date(Math.min(start + NEWS_PIECE_MS, close.getTime())), { max: newsMaxPerHour })
    if (items.length >= newsMaxPerHour) newsCapped++
    saveNews(db, items)
  }

  // Splits, spin-offs and dividends from the past week (or since the first new
  // bar, after a pause or on the first run) to the coming weeks (announced ones).
  const actionsFrom = barsFrom < addDays(date, -7) ? barsFrom : addDays(date, -7)
  saveCorporateActions(db, await alpaca.corporateActions(tickers, actionsFrom, addDays(date, CORPORATE_ACTIONS_AHEAD_DAYS)))
  const unpricedSpinOffs = await priceSpinOffs(db, alpaca, date)
  const bigMoves = unexplainedMoves(db, date)

  const { stock_menu_version: menuVersion } = /** @type {{ stock_menu_version: string | null }} */ (db.query('SELECT stock_menu_version FROM settings WHERE id = 1').get())
  const context = { menuVersion, now: now() }
  const daily = savePack(db, buildDailyPack(db, date, context))
  return {
    daily,
    weekly: weekly ? savePack(db, buildWeeklyPack(db, date, context)) : null,
    ...(newsCapped && { newsCapped }),
    ...(unpricedSpinOffs.length && { unpricedSpinOffs }),
    ...(bigMoves.length && { bigMoves }),
  }
}

/**
 * Works out each spin-off's price factor once its ex-date has traded: what the
 * parent kept of its price the day before, after the new shares handed out
 * are taken off at their first close. 1 - shares x new close / parent close.
 * @param {Database} db
 * @param {Alpaca} alpaca
 * @param {string} date
 * @returns {Promise<string[]>} parents whose factor is still unknown
 */
async function priceSpinOffs(db, alpaca, date) {
  const open = /** @type {Array<{ id: number, instrument_id: number, ticker: string, ex_date: string, spin_ticker: string | null, spin_shares_micro: number | null }>} */ (
    db.query(`SELECT c.id, c.instrument_id, i.ticker, c.ex_date, c.spin_ticker, c.spin_shares_micro FROM corporate_actions c JOIN instruments i ON i.id = c.instrument_id
              WHERE c.kind = 'spin_off' AND c.price_factor_micro IS NULL AND c.ex_date <= ? ORDER BY c.ex_date, i.ticker`).all(date)
  )
  const unpriced = []
  for (const s of open) {
    const before = previousTradingDay(db, s.ex_date)
    const parent = /** @type {{ close_micro: number } | null} */ (before && db.query('SELECT close_micro FROM daily_bars WHERE instrument_id = ? AND date = ?').get(s.instrument_id, before))
    const shares = s.spin_shares_micro ?? 0
    const spun = s.spin_ticker && s.spin_ticker !== s.ticker && shares ? (await alpaca.dailyBars([s.spin_ticker], s.ex_date, s.ex_date)).find((b) => b.date === s.ex_date) : null
    const factor = parent && spun ? Math.round(1_000_000 - (shares * spun.closeMicro) / parent.close_micro) : 0
    if (factor > 0 && factor < 1_000_000) db.run('UPDATE corporate_actions SET price_factor_micro = ? WHERE id = ?', [factor, s.id])
    else unpriced.push(s.ticker)
  }
  return unpriced
}

/**
 * Closes that moved by more than half since the trading day before, with no
 * split or spin-off on record that day: most likely a corporate action we
 * don't know about, which would make the pack's changes wrong.
 * @param {Database} db
 * @param {string} date
 * @returns {Array<{ ticker: string, changePct: number }>}
 */
function unexplainedMoves(db, date) {
  const before = previousTradingDay(db, date)
  if (!before) return []
  const rows = /** @type {Array<{ ticker: string, now: number, prev: number }>} */ (
    db.query(`SELECT i.ticker, b.close_micro AS now, p.close_micro AS prev FROM instruments i
              JOIN daily_bars b ON b.instrument_id = i.id AND b.date = ?1
              JOIN daily_bars p ON p.instrument_id = i.id AND p.date = ?2
              WHERE NOT EXISTS (SELECT 1 FROM corporate_actions c WHERE c.instrument_id = i.id AND c.kind IN ('split', 'spin_off') AND c.ex_date = ?1)
              ORDER BY i.ticker`).all(date, before)
  )
  return rows
    .filter((r) => r.prev > 0 && Math.abs(r.now / r.prev - 1) > BIG_MOVE)
    .map((r) => ({ ticker: r.ticker, changePct: Math.round((r.now / r.prev - 1) * 1000) / 10 }))
}

/** @param {Database} db @param {string} kind @param {string} date */
function packId(db, kind, date) {
  return /** @type {{ id: number }} */ (db.query('SELECT id FROM briefing_packs WHERE kind = ? AND trading_date = ?').get(kind, date)).id
}
