import { beforeEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { createAlpaca } from '../market/alpaca.js'
import { saveCalendar } from '../market/store.js'
import { dryRun, pauseExperiment, resumeExperiment, seedLineUp, startExperiment } from '../jobs/experiment.js'
import { dueSteps, floorRunnerNote, rerunStep, tick } from '../jobs/schedule.js'
import { fakeAlpacaFetch } from './fake-alpaca.js'
import { calendar2026, testMarket, TEST_MENU } from './market-fixture.js'
import { testDb } from './helpers.js'
import traderAnswer from './recorded/trader-answer.json'
import columnistDaily from './recorded/columnist-daily.json'

/** @type {import('bun:sqlite').Database} */
let db
let clock = new Date()
const now = () => clock
/** @param {string} iso */
const at = (iso) => { clock = new Date(iso) }
/** @type {string[]} */
let calls = []

/** A stand-in model: Traders get the recorded answer, the Columnist its recorded post. */
const model = new MockLanguageModelV4({
  doGenerate: async (options) => {
    const system = String(options.prompt[0].content)
    const columnist = system.includes('Market Columnist')
    calls.push(columnist ? 'columnist' : 'trader')
    return {
      content: [{ type: 'text', text: JSON.stringify(columnist ? columnistDaily : traderAnswer) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: undefined }, outputTokens: { total: 200, text: 200, reasoning: undefined } },
      warnings: [],
    }
  },
})

/** @param {{ failFirst?: number }} [options] @param {ReturnType<typeof testMarket>} [market] */
const context = (options = {}, market = testMarket()) => ({
  db,
  now,
  menu: TEST_MENU,
  alpaca: createAlpaca({ keyId: 'k', secretKey: 's', fetch: fakeAlpacaFetch(market, { pageSize: 500, ...options }).fetch, sleep: async () => {}, now }),
  languageModel: () => model,
  sleep: async () => {},
})

const steps = (/** @type {string} */ date) => db.query('SELECT step, status FROM step_runs WHERE trading_date = ? ORDER BY id').all(date)

beforeEach(() => {
  db = testDb()
  calls = []
})

/** Start on Monday 23 November 2026, at noon in New York. */
function startOnMonday() {
  saveCalendar(db, calendar2026())
  at('2026-11-23T17:00:00Z')
  return startExperiment(db, { now: clock })
}

describe('starting the experiment', () => {
  test('the line-up joins on the first decision evening and The Index on the open after it', () => {
    expect(startOnMonday()).toEqual({ startDate: '2026-11-23', dayOne: '2026-11-24' })
    expect(db.query("SELECT COUNT(*) AS n FROM traders WHERE kind = 'ai' AND started_on = '2026-11-23'").get()).toEqual({ n: 8 })
    expect(db.query("SELECT name, started_on FROM traders WHERE kind = 'benchmark'").get()).toEqual({ name: 'The Index', started_on: '2026-11-24' })
    expect(db.query("SELECT name, colour_slot FROM traders WHERE name LIKE 'Gemini%' ORDER BY id").all()).toEqual([{ name: 'Gemini daily', colour_slot: 3 }, { name: 'Gemini weekly', colour_slot: 3 }])
    expect(() => startExperiment(db, { now: clock })).toThrow('already started')
  })

  test('after the evening run has passed, the first decision is the next trading day', () => {
    saveCalendar(db, calendar2026())
    at('2026-11-25T23:00:00Z')
    // Thursday is Thanksgiving, so the next evening is Friday's.
    expect(startExperiment(db, { now: clock }).startDate).toBe('2026-11-27')
  })
})

describe('the scheduler', () => {
  test('does nothing while the experiment is being set up', async () => {
    saveCalendar(db, calendar2026())
    at('2026-11-23T22:00:00Z')
    expect(await tick(context())).toEqual([])
  })

  test('runs the evening steps in order once the close has settled, then the Opening Bell next morning', async () => {
    startOnMonday()
    at('2026-11-23T21:30:00Z') // 16:30 in New York: too early
    expect(dueSteps(db, clock)).toEqual([])

    at('2026-11-23T22:00:00Z')
    const evening = await tick(context())
    expect(evening.map((r) => [r.step, r.status])).toEqual([['floor-runner', 'succeeded'], ['daily-traders', 'succeeded'], ['daily-recap', 'succeeded']])
    expect(calls).toEqual(['trader', 'trader', 'trader', 'trader', 'columnist'])
    expect(db.query("SELECT COUNT(*) AS n FROM orders o JOIN traders t ON t.id = o.trader_id WHERE t.kind = 'ai' AND o.status = 'queued' AND o.fill_on = '2026-11-24'").get()).toEqual({ n: 8 })
    // The eight AI Traders and the two Coin Flips (the Coin Flip calls no model).
    expect(db.query("SELECT COUNT(*) AS n FROM snapshots WHERE trading_date = '2026-11-23'").get()).toEqual({ n: 10 })
    const queued = /** @type {{ n: number }} */ (db.query("SELECT COUNT(*) AS n FROM orders WHERE status = 'queued' AND fill_on = '2026-11-24'").get()).n
    expect(await tick(context())).toEqual([])

    at('2026-11-24T15:00:00Z') // 10:00 in New York
    const morning = await tick(context())
    expect(morning).toEqual([{ step: 'opening-bell', date: '2026-11-24', status: 'succeeded', note: `Filled ${queued + 1} orders.` }])
    expect(db.query("SELECT COUNT(*) AS n FROM positions p JOIN traders t ON t.id = p.trader_id WHERE t.kind = 'benchmark'").get()).toEqual({ n: 1 })
  })

  test('catches up on missed days in order, with the weekly steps on the last day of the week', async () => {
    startOnMonday()
    at('2026-11-27T20:00:00Z') // Friday, after the 13:00 early close settled
    await tick(context())
    expect(db.query("SELECT DISTINCT trading_date FROM step_runs ORDER BY id").values().flat()).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27'])
    expect(steps('2026-11-27')).toEqual(['opening-bell', 'floor-runner', 'daily-traders', 'weekly-traders', 'daily-recap', 'weekly-report'].map((step) => ({ step, status: 'succeeded' })))
    expect(db.query("SELECT kind, period_date FROM columnist_posts WHERE kind = 'weekly'").all()).toEqual([{ kind: 'weekly', period_date: '2026-11-27' }])
    expect(db.query("SELECT COUNT(*) AS n FROM decisions d JOIN traders t ON t.id = d.trader_id WHERE t.cadence = 'weekly'").get()).toEqual({ n: 5 })
  })

  test('retries a failed step on its own a few times, and the Trade Master can run it again', async () => {
    startOnMonday()
    at('2026-11-23T22:00:00Z')
    const down = context({ failFirst: 1000 })
    expect((await tick(down)).map((r) => [r.step, r.status])).toEqual([['floor-runner', 'failed']])
    // The Traders wait for a pack: nothing else ran.
    expect(calls).toEqual([])
    at('2026-11-23T22:10:00Z')
    expect(await tick(down)).toEqual([])
    at('2026-11-23T22:16:00Z')
    await tick(down)
    at('2026-11-23T22:32:00Z')
    await tick(down)
    at('2026-11-23T23:00:00Z')
    expect(await tick(down)).toEqual([])
    expect(db.query("SELECT status, attempt FROM step_runs WHERE step = 'floor-runner'").get()).toEqual({ status: 'failed', attempt: 3 })

    rerunStep(db, 'floor-runner', '2026-11-23')
    expect((await tick(context())).map((r) => r.step)).toEqual(['floor-runner', 'daily-traders', 'daily-recap'])
    // Success doesn't erase why it failed before.
    const after = /** @type {{ status: string, last_error: string | null }} */ (db.query("SELECT status, last_error FROM step_runs WHERE step = 'floor-runner'").get())
    expect(after.status).toBe('succeeded')
    expect(after.last_error).toBeTruthy()
    expect(() => rerunStep(db, 'floor-runner', '2026-11-23')).toThrow('no failed or skipped')
  })

  test('a paused experiment skips its steps; on resume, waiting orders fill at the next open', async () => {
    startOnMonday()
    at('2026-11-23T22:00:00Z')
    await tick(context())
    pauseExperiment(db, clock)
    at('2026-11-24T15:00:00Z')
    expect(await tick(context())).toEqual([{ step: 'opening-bell', date: '2026-11-24', status: 'skipped', note: 'The experiment was paused.' }])
    at('2026-11-24T16:00:00Z')
    resumeExperiment(db, clock)
    expect(db.query("SELECT DISTINCT fill_on FROM orders WHERE status = 'queued'").values().flat()).toEqual(['2026-11-25'])
    at('2026-11-25T15:00:00Z')
    await tick(context())
    // Monday's orders waited through the pause and filled at Wednesday's open.
    expect(db.query("SELECT DISTINCT o.status, f.trading_date FROM orders o LEFT JOIN fills f ON f.order_id = o.id WHERE o.decided_on = '2026-11-23'").all())
      .toEqual([{ status: 'filled', trading_date: '2026-11-25' }])
  })

  test('at the budget ceiling, the weekly Traders and the daily recap pause', async () => {
    saveCalendar(db, calendar2026())
    at('2026-11-27T15:00:00Z')
    startExperiment(db, { now: clock })
    db.run('UPDATE settings SET budget_ceiling_micro = 1')
    at('2026-11-27T20:00:00Z')
    const result = await tick(context())
    expect(result.map((r) => [r.step, r.status])).toEqual([
      ['floor-runner', 'succeeded'], ['daily-traders', 'succeeded'], ['weekly-traders', 'skipped'], ['daily-recap', 'skipped'], ['weekly-report', 'succeeded'],
    ])
    expect(result[2].note).toContain('budget ceiling')
  })
})

describe('keeping the days in order', () => {
  test("the evening's order counts and rule breaks are in the metrics once the Traders have decided", async () => {
    startOnMonday()
    at('2026-11-23T22:00:00Z')
    await tick(context())
    const orders = db.query("SELECT COUNT(*) AS n, SUM(verdict <> 'accepted') AS breaks FROM orders WHERE decided_on = '2026-11-23' AND status <> 'dry_run'").get()
    const metrics = db.query("SELECT SUM(CASE WHEN key = 'orders_placed' THEN value END) AS n, SUM(CASE WHEN key = 'rule_breaks' THEN value END) AS breaks FROM metrics WHERE trading_date = '2026-11-23'").get()
    expect(metrics).toEqual(orders)
    expect(/** @type {any} */ (metrics).n).toBeGreaterThanOrEqual(8)
  })

  test("a later day waits while an earlier day's trading steps are unfinished, and they keep trying", async () => {
    startOnMonday()
    const down = context({ failFirst: 1000 })
    for (const t of ['2026-11-23T22:00:00Z', '2026-11-23T22:16:00Z', '2026-11-23T22:32:00Z']) {
      at(t)
      await tick(down)
    }
    // Tuesday: no open, no Floor Runner, no Traders while Monday has no decisions.
    at('2026-11-24T23:00:00Z')
    const tuesday = await tick(down)
    expect(tuesday.map((r) => [r.date, r.step, r.status])).toEqual([['2026-11-23', 'floor-runner', 'failed']])
    expect(steps('2026-11-24')).toEqual([])
    // Once the data is back, Monday finishes first, then Tuesday runs on top of it.
    at('2026-11-25T00:30:00Z')
    const after = await tick(context())
    expect(after.slice(0, 3).map((r) => [r.date, r.step])).toEqual([['2026-11-23', 'floor-runner'], ['2026-11-23', 'daily-traders'], ['2026-11-23', 'daily-recap']])
    expect(after.slice(3).map((r) => [r.date, r.step, r.status])).toEqual([
      ['2026-11-24', 'opening-bell', 'succeeded'], ['2026-11-24', 'floor-runner', 'succeeded'], ['2026-11-24', 'daily-traders', 'succeeded'], ['2026-11-24', 'daily-recap', 'succeeded'],
    ])
  })

  test("books that don't balance stop the day before any Trader decides", async () => {
    startOnMonday()
    at('2026-11-23T22:00:00Z')
    await tick(context())
    at('2026-11-24T15:00:00Z')
    await tick(context())
    db.run("UPDATE positions SET quantity_micro = quantity_micro + 1 WHERE trader_id = (SELECT MIN(trader_id) FROM positions)")
    calls = []
    at('2026-11-24T22:00:00Z')
    const r = await tick(context())
    expect(r.map((x) => [x.step, x.status])).toEqual([['floor-runner', 'failed']])
    expect(r[0].note).toContain("The books don't balance")
    expect(calls).toEqual([])
  })

  test('a pause during the evening stops the Traders who have not decided yet', async () => {
    startOnMonday()
    at('2026-11-23T22:00:00Z')
    let first = true
    const pausing = new MockLanguageModelV4({
      doGenerate: async () => {
        if (first) pauseExperiment(db, clock)
        first = false
        return {
          content: [{ type: 'text', text: JSON.stringify(traderAnswer) }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } },
          warnings: [],
        }
      },
    })
    const r = await tick({ ...context(), languageModel: () => pausing })
    expect(r.map((x) => [x.step, x.status])).toEqual([['floor-runner', 'succeeded'], ['daily-traders', 'skipped'], ['daily-recap', 'skipped']])
    expect(db.query('SELECT COUNT(*) AS n FROM decisions').get()).toEqual({ n: 1 })
  })

  test('splits and dividends whose ex-date fell during a pause are applied at the next open', async () => {
    startOnMonday()
    at('2026-11-23T22:00:00Z')
    await tick(context())
    at('2026-11-24T15:00:00Z')
    await tick(context())
    const aapl = /** @type {{ id: number }} */ (db.query("SELECT id FROM instruments WHERE ticker = 'AAPL'").get()).id
    // The AI Traders' holdings (the Coin Flip may sell at random in between).
    const held = "SELECT trader_id, quantity_micro FROM positions WHERE instrument_id = ? AND trader_id IN (SELECT id FROM traders WHERE kind <> 'control') ORDER BY trader_id"
    const before = db.query(held).all(aapl)
    db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, split_from, split_to) VALUES (?, 'split', '2026-11-25', 1, 2)", [aapl])
    db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, cash_per_share_micro) VALUES (?, 'dividend', '2026-11-25', 1000000)", [aapl])
    pauseExperiment(db, clock)
    at('2026-11-25T15:00:00Z')
    await tick(context())
    resumeExperiment(db, clock)
    at('2026-11-27T15:00:00Z')
    await tick(context())
    expect(db.query(held).all(aapl))
      .toEqual(before.map((/** @type {any} */ p) => ({ ...p, quantity_micro: p.quantity_micro * 2 })))
    expect(db.query("SELECT COUNT(*) AS n FROM cash_ledger WHERE kind IN ('split', 'dividend') AND trader_id IN (SELECT id FROM traders WHERE kind <> 'control')").get()).toEqual({ n: before.length * 2 })
  })
})

describe('spin-offs at the open', () => {
  test('the Opening Bell fetches the new shares\' opening price and pays holders in cash', async () => {
    startOnMonday()
    at('2026-11-23T22:00:00Z')
    await tick(context())
    at('2026-11-24T15:00:00Z')
    await tick(context())
    const spy = /** @type {{ id: number }} */ (db.query("SELECT id FROM instruments WHERE ticker = 'SPY'").get()).id
    db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, spin_ticker, spin_shares_micro) VALUES (?, 'spin_off', '2026-11-25', 'SPUN', 1000000)", [spy])
    const market = testMarket()
    market.bars.SPUN = [{ t: '2026-11-25T05:00:00Z', o: 10, h: 11, l: 9, c: 10.5, v: 1000 }]
    at('2026-11-25T15:00:00Z')
    const bell = (await tick(context({}, market))).find((r) => r.step === 'opening-bell' && r.date === '2026-11-25')
    expect(bell?.note).toMatch(/paid \d+ spin-off holdings? in cash/)
    expect(db.query("SELECT spin_open_micro FROM corporate_actions WHERE kind = 'spin_off'").get()).toEqual({ spin_open_micro: 10_000_000 })
    expect(db.query("SELECT COUNT(*) AS n FROM cash_ledger l JOIN traders t ON t.id = l.trader_id WHERE l.kind = 'spin_off' AND t.kind = 'benchmark'").get()).toEqual({ n: 1 })
  })
})

test('a spin-off with no opening price at its open is held, flagged, and paid at the next open that finds one', async () => {
  startOnMonday()
  at('2026-11-23T22:00:00Z')
  await tick(context())
  at('2026-11-24T15:00:00Z')
  await tick(context())
  const spy = /** @type {{ id: number }} */ (db.query("SELECT id FROM instruments WHERE ticker = 'SPY'").get()).id
  db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, spin_ticker, spin_shares_micro) VALUES (?, 'spin_off', '2026-11-25', 'SPUN', 1000000)", [spy])
  at('2026-11-25T15:00:00Z')
  const first = (await tick(context())).find((r) => r.step === 'opening-bell' && r.date === '2026-11-25')
  expect(first?.note).toContain('no opening price yet for the shares SPY spun off')
  const market = testMarket()
  market.bars.SPUN = [{ t: '2026-11-25T05:00:00Z', o: 10, h: 11, l: 9, c: 10.5, v: 1000 }]
  at('2026-11-27T15:00:00Z')
  const later = (await tick(context({}, market))).find((r) => r.step === 'opening-bell' && r.date === '2026-11-27')
  expect(later?.note).toMatch(/paid \d+ spin-off holdings? in cash/)
  expect(db.query("SELECT COUNT(*) AS n FROM cash_ledger l JOIN traders t ON t.id = l.trader_id WHERE l.kind = 'spin_off' AND t.kind = 'benchmark' AND l.trading_date = '2026-11-27'").get()).toEqual({ n: 1 })
})

describe('the end of the paper phase', () => {
  test('after the last day the experiment pauses itself; resuming carries on with no end', async () => {
    startOnMonday()
    // Day 63 is far off, so the test moves the end to Wednesday, day 2.
    db.run("UPDATE settings SET end_date = '2026-11-25'")
    at('2026-11-27T20:00:00Z')
    const r = await tick(context())
    expect(steps('2026-11-25')).toEqual([
      { step: 'opening-bell', status: 'succeeded' }, { step: 'floor-runner', status: 'succeeded' },
      { step: 'daily-traders', status: 'skipped' }, { step: 'daily-recap', status: 'succeeded' },
    ])
    expect(steps('2026-11-27')).toEqual([])
    expect(r.at(-1)).toMatchObject({ step: 'end', date: '2026-11-25', status: 'paused' })
    expect(db.query('SELECT experiment_state FROM settings').get()).toEqual({ experiment_state: 'paused' })
    // Nothing was decided on the last evening, so nothing waits to fill after it.
    expect(db.query("SELECT COUNT(*) AS n FROM orders WHERE status = 'queued'").get()).toEqual({ n: 0 })

    resumeExperiment(db, clock)
    expect(db.query('SELECT experiment_state, end_date FROM settings').get()).toEqual({ experiment_state: 'running', end_date: null })
    await tick(context())
    expect(steps('2026-11-27').map((x) => /** @type {any} */ (x).step)).toContain('daily-traders')
  })

  test('starting sets the last day to the 63rd trading day after the start evening', () => {
    saveCalendar(db, calendar2026())
    at('2026-09-14T15:00:00Z')
    const { startDate } = startExperiment(db, { now: clock })
    const days = db.query("SELECT date FROM trading_days WHERE date > ? ORDER BY date LIMIT 63").values(startDate).flat()
    expect(db.query('SELECT end_date FROM settings').get()).toEqual({ end_date: days.length === 63 ? days[62] : null })
  })
})

describe('the dry run', () => {
  test('builds a pack if there is none, and every Trader decides without anything being queued', async () => {
    at('2026-11-24T22:00:00Z')
    const r = await dryRun(context())
    expect(r.packDate).toBe('2026-11-24')
    expect(r.results).toHaveLength(10)
    expect(r.results.every((x) => x.ok)).toBe(true)
    expect(r.results.filter((x) => !x.trader.startsWith('Coin Flip')).every((x) => x.verdicts.length === 2)).toBe(true)
    // The Trade Master can read each answer: the market view and every order with its reason and verdict.
    expect(r.results[0].marketView).toBe(traderAnswer.market_view)
    expect(r.results[0].orders.map((o) => [o.side, o.ticker, o.reason, o.verdict])).toEqual(
      traderAnswer.orders.map((/** @type {any} */ o, /** @type {number} */ i) => [o.side, o.ticker, o.reason, r.results[0].verdicts[i].verdict]))
    expect(db.query("SELECT DISTINCT status FROM orders").values().flat()).toEqual(['dry_run'])
    expect(db.query('SELECT DISTINCT dry_run FROM runs').values().flat()).toEqual([1])
    expect(db.query('SELECT COUNT(*) AS n FROM traders WHERE started_on IS NULL').get()).toEqual({ n: 10 })
    expect(seedLineUp(db, clock)).toBe(0)
  })
})

test("the Floor Runner's note names prices to check, in plain words", () => {
  expect(floorRunnerNote({})).toBeNull()
  expect(floorRunnerNote({ newsCapped: 1 })).toBe('News was capped in 1 hour: some headlines from that hour were not stored.')
  const note = floorRunnerNote({ bigMoves: [{ ticker: 'CTVA', changePct: -84.3 }], unpricedSpinOffs: ['CTVA'] })
  expect(note).toContain('moved by more than half in a day with no stock split or spin-off on record')
  expect(note).toContain('CTVA (−84.3%)')
  expect(note).toContain("couldn't price the spin-off for CTVA")
})
