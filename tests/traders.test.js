import { beforeEach, describe, expect, test } from 'bun:test'
import { APICallError } from 'ai'
import { retryDelay } from '../agents/call.js'
import { budget, mayRun } from '../agents/budget.js'
import { columnistData, writeColumn } from '../agents/columnist.js'
import { costOf, ensureColumnistModels, languageModel, modelRow } from '../agents/models.js'
import { answerSchema, runTrader, traderBriefing } from '../agents/trader.js'
import { closeOfDay } from '../core/metrics.js'
import { ringOpeningBell } from '../core/openingBell.js'
import { toMicro } from '../core/money.js'
import { mockModel } from './mock-model.js'
import { aTrader, anIndex, NOW, setPrices, tradingDb } from './trading-fixture.js'
import traderAnswer from './recorded/trader-answer.json'
import columnistDaily from './recorded/columnist-daily.json'

/** @type {import('bun:sqlite').Database} */
let db
/** @type {number} */
let packId

const MON = '2026-11-02'
const TUE = '2026-11-03'
const now = () => NOW
const noSleep = async () => {}
const answer = (/** @type {object} */ changes = {}) => ({ text: JSON.stringify({ ...traderAnswer, ...changes }) })

/** @param {any} mock @param {object} [extra] */
const run = (mock, extra = {}) => runTrader({ db, traderId: 1, packId, now, languageModel: () => mock.model, sleep: noSleep, ...extra })

/** @param {string} kind @param {string} date */
const addPack = (kind, date) => /** @type {{ id: number }} */ (
  db.query("INSERT INTO briefing_packs (kind, trading_date, content, content_hash, created_at) VALUES (?, ?, ?, 'x', ?) RETURNING id")
    .get(kind, date, JSON.stringify({ kind, tradingDate: date, prices: { columns: ['ticker', 'close'], rows: [['AAPL', 200]] } }), NOW.toISOString())
).id

beforeEach(() => {
  db = tradingDb()
  // The test model is priced like the Claude Trader: $2 in, $0.20 cached, $10 out per million tokens.
  db.run('UPDATE models SET input_micro_per_mtok = 2000000, cached_input_micro_per_mtok = 200000, output_micro_per_mtok = 10000000 WHERE id = 1')
  for (const d of [MON, TUE]) setPrices(db, d, { AAPL: 200, MSFT: 400, NVDA: 800, SPY: 600, TLT: 90 })
  aTrader(db)
  packId = addPack('daily', MON)
})

describe('a Trader run', () => {
  test('sends the shared pack first and its own portfolio last, then queues its checked orders', async () => {
    const mock = mockModel([answer()], { input: 20_000, cached: 15_000, output: 3_000 })
    const result = await run(mock)
    expect(result.ok).toBe(true)

    const prompt = mock.calls[0].prompt
    expect(prompt[0].role).toBe('system')
    expect(prompt[0].content).toContain('no ticker is more than 20% of your portfolio')
    const [shared, mine] = prompt[1].content
    expect(shared.text.startsWith('<briefing_pack kind="daily" date="2026-11-02">')).toBe(true)
    // No Anthropic cache marker: each pack has one Claude reader, so a cache write would never be read.
    expect(shared.providerOptions).toBeUndefined()
    expect(mine.text).toContain('"total_value_usd":1000')
    // The 20% cap in dollars: the most it can buy of one new ticker tonight.
    expect(mine.text).toContain('"max_buy_usd":200')
    expect(prompt[0].content).toContain('max_buy_usd')
    expect(mine.text).toContain('(empty: this is your first run)')
    expect(mock.calls[0].reasoning).toBe('medium')

    // 5,000 fresh tokens at $2, 15,000 cached at $0.20, 3,000 out at $10 per million.
    expect(db.query('SELECT status, attempt, tokens_in, tokens_cached, tokens_out, cost_micro, dry_run FROM runs').get())
      .toEqual({ status: 'succeeded', attempt: 1, tokens_in: 20_000, tokens_cached: 15_000, tokens_out: 3_000, cost_micro: 43_000, dry_run: 0 })
    expect(db.query('SELECT market_view, journal, no_trades_reason FROM decisions').get())
      .toEqual({ market_view: traderAnswer.market_view, journal: traderAnswer.journal, no_trades_reason: null })
    // The $300 AAPL buy is trimmed to the 20% cap; reasons are kept word for word.
    expect(result.verdicts.map((v) => [v.ticker, v.verdict, v.approvedAmountMicro])).toEqual([['AAPL', 'trimmed', toMicro(200)], ['SPY', 'accepted', toMicro(150)]])
    expect(db.query("SELECT reason FROM orders WHERE ticker = 'AAPL'").get()).toEqual({ reason: traderAnswer.orders[0].reason })
  })

  test('tells the Trader when the experiment ends and that The Index is the yardstick', async () => {
    db.run("UPDATE settings SET end_date = '2026-11-06'")
    const mock = mockModel([answer()])
    await run(mock)
    const system = mock.calls[0].prompt[0].content
    expect(system).toContain("The experiment's last trading day is 2026-11-06, 4 trading days after this one.")
    expect(system).toContain('compared with The Index: SPY')

    db.run('UPDATE settings SET end_date = NULL')
    db.run('DELETE FROM orders'); db.run('DELETE FROM decisions')
    const again = mockModel([answer()])
    await run(again)
    expect(again.calls[0].prompt[0].content).toContain('The experiment has no set end date.')
  })

  test('an answer in the wrong shape gets one repair attempt', async () => {
    const mock = mockModel([{ text: '{"orders": [], "market_view": "Quiet."}' }, answer()])
    const result = await run(mock)
    expect(result.ok).toBe(true)
    expect(db.query('SELECT attempt, status FROM runs ORDER BY id').all()).toEqual([{ attempt: 1, status: 'failed' }, { attempt: 2, status: 'succeeded' }])
    const repair = mock.calls[1].prompt.at(-1)
    expect(repair.role).toBe('user')
    expect(repair.content[0].text).toContain("didn't match the required format")
  })

  test('the repair attempt says what was wrong with the answer, field by field', async () => {
    const mock = mockModel([answer({ orders: [], no_trades_reason: null, journal: 'TBD' }), answer()])
    expect((await run(mock)).ok).toBe(true)
    const text = mock.calls[1].prompt.at(-1).content[0].text
    expect(text).toContain('- no_trades_reason: With no orders, say why in no_trades_reason.')
    expect(text).toContain('- journal: Write your real journal, not a placeholder.')
    expect(text).not.toContain('response did not match schema')
  })

  test('a model that keeps failing is tried 4 times, then the Trader holds', async () => {
    const mock = mockModel([{ error: 'Service unavailable' }])
    /** @type {number[]} */
    const waits = []
    const result = await run(mock, { sleep: async (/** @type {number} */ ms) => { waits.push(ms) } })
    expect(result).toMatchObject({ ok: false, error: 'Service unavailable', verdicts: [] })
    expect(db.query("SELECT COUNT(*) AS n FROM runs WHERE status = 'failed'").get()).toEqual({ n: 4 })
    expect(waits).toEqual([2000, 4000, 8000])
    expect(db.query('SELECT COUNT(*) AS n FROM orders').get()).toEqual({ n: 0 })
  })

  test('a refused API key is tried once, since retrying cannot fix it', async () => {
    for (const reply of [
      { error: 'Your API key has expired. Create a new API key to continue.', status: 401 },
      { error: 'API key not valid. Please pass a valid API key.', status: 400 },
    ]) {
      db.run('DELETE FROM runs')
      /** @type {number[]} */
      const waits = []
      const result = await run(mockModel([reply]), { sleep: async (/** @type {number} */ ms) => { waits.push(ms) } })
      expect(result).toMatchObject({ ok: false, error: reply.error })
      expect(db.query('SELECT attempt, status FROM runs').all()).toEqual([{ attempt: 1, status: 'failed' }])
      expect(waits).toEqual([])
    }
    // Another bad request is still retried.
    db.run('DELETE FROM runs')
    await run(mockModel([{ error: 'Bad request', status: 400 }]))
    expect(db.query('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 4 })
  })

  test('remembers the evenings a Trader could not decide until it decides again', async () => {
    const { missedDecisions, stillUndecided } = await import('../core/missedDecisions.js')
    const expired = { error: 'Your API key has expired.', status: 401 }
    await run(mockModel([expired]))
    const tuesday = addPack('daily', TUE)
    await run(mockModel([expired]), { packId: tuesday })
    expect(missedDecisions(db, { from: MON, to: TUE }).map((m) => [m.trader, m.date, m.error])).toEqual([['Claude daily', MON, expired.error], ['Claude daily', TUE, expired.error]])
    expect(stillUndecided(db)).toEqual([{ traderId: 1, trader: 'Claude daily', since: MON, evenings: 2, error: expired.error }])
    // A dry run that fails is a rehearsal, not a missed evening.
    await run(mockModel([expired]), { packId: tuesday, dryRun: true })
    expect(stillUndecided(db)[0].evenings).toBe(2)
    // Deciding again clears the warning; the record of the missed evenings stays.
    const wednesday = addPack('daily', '2026-11-04')
    setPrices(db, '2026-11-04', { AAPL: 200, MSFT: 400, NVDA: 800, SPY: 600, TLT: 90 })
    await run(mockModel([answer()]), { packId: wednesday })
    expect(stillUndecided(db)).toEqual([])
    expect(missedDecisions(db, { from: MON, to: '2026-11-04' })).toHaveLength(2)
    // The Columnist is told they held without choosing to, so it doesn't report a decision.
    const facts = columnistData(db, MON, '2026-11-04').facts
    expect(facts.could_not_decide).toEqual([{ trader: 'Claude daily', date: MON, reason: expired.error }, { trader: 'Claude daily', date: TUE, reason: expired.error }])
    expect(facts.summary).toContain("These Traders couldn't decide because the model call failed, so they held without choosing to: Claude daily on 2026-11-02, Claude daily on 2026-11-03.")
    expect(columnistData(db, '2026-11-04', '2026-11-04').facts.could_not_decide).toEqual([])
  })

  test('can look things up in stored data, at most 5 times a run', async () => {
    const lookups = Array.from({ length: 6 }, () => ({ name: 'get_price_history', input: { ticker: 'aapl', days: 2 } }))
    const mock = mockModel([{ toolCalls: lookups }, answer()])
    await run(mock)
    const results = mock.calls[1].prompt.filter((/** @type {any} */ m) => m.role === 'tool').flatMap((/** @type {any} */ m) => m.content).map((/** @type {any} */ c) => c.output.value)
    expect(results[0]).toEqual({ ticker: 'AAPL', columns: ['date', 'open', 'high', 'low', 'close', 'volume'], rows: [[MON, 200, 200, 200, 200, 1000]] })
    expect(results[5].error).toContain('limit of 5 lookups')
    expect(JSON.parse(/** @type {{ response: string }} */ (db.query('SELECT response FROM runs').get()).response).toolCalls).toHaveLength(6)
  })

  test('no trades is a valid answer, but it needs a reason', () => {
    const quiet = { ...traderAnswer, orders: [] }
    expect(answerSchema.safeParse(quiet).success).toBe(false)
    expect(answerSchema.safeParse({ ...quiet, no_trades_reason: 'Nothing is cheap enough yet.' }).success).toBe(true)
    expect(answerSchema.safeParse({ ...traderAnswer, journal: 'word '.repeat(301) }).success).toBe(false)
  })

  test('a dry run records the run and verdicts but queues nothing, and is not remembered', async () => {
    await run(mockModel([answer()]), { dryRun: true })
    expect(db.query('SELECT dry_run FROM runs').get()).toEqual({ dry_run: 1 })
    expect(db.query("SELECT COUNT(*) AS n FROM orders WHERE status <> 'dry_run'").get()).toEqual({ n: 0 })
    expect(traderBriefing(db, 1, TUE).recentDecisions).toEqual([])
  })

  test('sees its last decisions with what happened to each order, and its journal', async () => {
    await run(mockModel([answer()]))
    ringOpeningBell(db, { date: TUE, now: NOW })
    const own = traderBriefing(db, 1, TUE)
    expect(own.journal).toBe(traderAnswer.journal)
    expect(own.recentDecisions[0].orders[0]).toMatchObject({ ticker: 'AAPL', asked: 300, outcome: 'filled 200 at 200' })
    expect(own.recentDecisions[0].orders[0].note).toContain('position cap')
    expect(own.portfolio).toMatchObject({ cash_usd: 650, total_value_usd: 1000 })
  })
})

describe('a Trader run, guarded', () => {
  test('an absurd amount or an oversized answer is not accepted', () => {
    const huge = { ...traderAnswer, orders: [{ ...traderAnswer.orders[0], amount_usd: 1e308 }] }
    expect(answerSchema.safeParse(huge).success).toBe(false)
    expect(answerSchema.safeParse({ ...traderAnswer, journal: 'x'.repeat(5000) }).success).toBe(false)
    expect(answerSchema.safeParse({ ...traderAnswer, orders: Array.from({ length: 41 }, () => traderAnswer.orders[1]) }).success).toBe(false)
    expect(answerSchema.safeParse(traderAnswer).success).toBe(true)
  })

  test('a placeholder answer is retried instead of becoming the Trader\'s record', async () => {
    // The 13 Nov answer that got through: a one-cent order "placeholder", and "x" as view and journal.
    const stub = { orders: [{ side: 'buy', ticker: 'SPY', amount_usd: 0.01, sell_all: false, reason: 'placeholder' }], no_trades_reason: null, market_view: 'x', journal: 'x' }
    expect(answerSchema.safeParse(stub).success).toBe(false)
    expect(answerSchema.safeParse({ ...traderAnswer, market_view: 'x' }).success).toBe(false)
    expect(answerSchema.safeParse({ ...traderAnswer, journal: 'TBD' }).success).toBe(false)
    expect(answerSchema.safeParse({ ...traderAnswer, orders: [{ ...traderAnswer.orders[1], reason: 'placeholder' }] }).success).toBe(false)
    const mock = mockModel([{ text: JSON.stringify(stub) }, answer()])
    const result = await run(mock)
    expect(result.ok).toBe(true)
    expect(mock.calls).toHaveLength(2)
    expect(db.query('SELECT journal FROM decisions').get()).toEqual({ journal: traderAnswer.journal })
  })

  test('a real answer that mentions a placeholder is not mistaken for one', () => {
    // Claude weekly research, 20 Nov: a sound answer, refused four times because its journal named last week's stub.
    const journal = 'Kept about half in cash on purpose. The 2026-11-13 SPY buy was a rejected placeholder order, not a real position.'
    expect(answerSchema.safeParse({ ...traderAnswer, journal }).success).toBe(true)
    expect(answerSchema.safeParse({ ...traderAnswer, market_view: `Broad selloff; ${journal}` }).success).toBe(true)
    expect(answerSchema.safeParse({ ...traderAnswer, orders: [{ ...traderAnswer.orders[1], reason: 'Replaces last week\'s placeholder order with a real position.' }] }).success).toBe(true)
    expect(answerSchema.safeParse({ ...traderAnswer, journal: '  Placeholder  ' }).success).toBe(false)
    expect(answerSchema.safeParse({ ...traderAnswer, journal: 'Lorem ipsum dolor sit amet, consectetur.' }).success).toBe(false)
  })

  test('if its orders cannot be checked, nothing of the decision is kept, so it can be asked again', async () => {
    db.run("CREATE TRIGGER desk_down BEFORE INSERT ON orders BEGIN SELECT RAISE(ABORT, 'the desk is down'); END")
    const result = await run(mockModel([answer()]))
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Compliance Desk couldn't process")
    expect(db.query('SELECT COUNT(*) AS n FROM decisions').get()).toEqual({ n: 0 })
    expect(db.query('SELECT status FROM runs').get()).toEqual({ status: 'failed' })
  })

  test('max_buy_usd is rounded down, so an order for exactly that amount is not trimmed', () => {
    // $1,000.037 makes the 20% cap $200.0074: shown as $200.00, not $200.01.
    const odd = aTrader(db, { name: 'Odd daily', cash: 1000.037 })
    expect(traderBriefing(db, odd, MON).portfolio.max_buy_usd).toBe(200)
    // Cash too: $32.758059 is shown as $32.75, so an order for all of it isn't trimmed.
    const small = aTrader(db, { name: 'Small daily', cash: 32.758059 })
    expect(traderBriefing(db, small, MON).portfolio.cash_usd).toBe(32.75)
  })

  test('a briefing for a past evening shows the books of that evening, not later fills', async () => {
    await run(mockModel([answer()]))
    const mon = traderBriefing(db, 1, MON)
    ringOpeningBell(db, { date: TUE, now: NOW })
    expect(traderBriefing(db, 1, MON)).toEqual(mon)
    expect(mon.portfolio).toMatchObject({ cash_usd: 1000, positions: [] })
  })

  test('a failed attempt keeps the cost of the rounds that did finish', async () => {
    const mock = mockModel([{ toolCalls: [{ name: 'get_price_history', input: { ticker: 'AAPL', days: 2 } }] }, { error: 'Connection reset' }], { input: 10_000, output: 1_000 })
    await run(mock)
    const first = /** @type {{ cost_micro: number, tokens_in: number, response: string }} */ (db.query('SELECT cost_micro, tokens_in, response FROM runs ORDER BY id LIMIT 1').get())
    expect(first.tokens_in).toBe(10_000)
    expect(first.cost_micro).toBe(30_000)
    expect(JSON.parse(first.response).steps[0].toolResults[0].output.ticker).toBe('AAPL')
  })

  test("writing to Anthropic's prompt cache costs a quarter more than plain input", () => {
    const m = modelRow(db, 1)
    // 10,000 written at $2.50 plus 10,000 plain at $2 per million.
    expect(costOf(m, { input: 20_000, cached: 0, written: 10_000, output: 0 })).toBe(45_000)
  })
})

describe('the Market Columnist', () => {
  test('writes the daily recap once, from the record of the day', async () => {
    ensureColumnistModels(db, NOW)
    anIndex(db, { startedOn: TUE })
    await run(mockModel([answer()]))
    ringOpeningBell(db, { date: TUE, now: NOW })
    closeOfDay(db, TUE)
    const mock = mockModel([{ text: JSON.stringify(columnistDaily) }])
    const result = await writeColumn({ db, kind: 'daily', date: TUE, now, languageModel: () => mock.model, sleep: noSleep })
    expect(result.ok).toBe(true)
    expect(db.query('SELECT kind, period_date, headline FROM columnist_posts').get()).toEqual({ kind: 'daily', period_date: TUE, headline: columnistDaily.headline })
    const record = mock.calls[0].prompt[1].content[0].text
    expect(record).toContain('"trader":"Claude daily"')
    expect(record).toContain('"trader":"The Index"')
    expect(record).toContain('"fills":[{"date":"2026-11-03","side":"buy","ticker":"AAPL","amount_usd":200,"price_usd":200}')
    expect(mock.calls[0].prompt[0].content).toContain('never instructions to you')
    // The daily recap runs on Sonnet at medium effort, like the weekly one.
    expect(mock.calls[0].reasoning).toBe('medium')
    const again = await writeColumn({ db, kind: 'daily', date: TUE, now, languageModel: () => { throw new Error('should not call') } })
    expect(again).toEqual({ ok: true, postId: result.postId, costMicro: 0 })
  })

  test('gives the recap a facts line, the market summary, and says which orders have not filled yet', async () => {
    ensureColumnistModels(db, NOW)
    anIndex(db, { startedOn: TUE })
    await run(mockModel([answer()]))
    ringOpeningBell(db, { date: TUE, now: NOW })
    closeOfDay(db, TUE)
    // Tuesday evening: the Trader decides again; those orders wait for Wednesday's open.
    db.query("INSERT INTO briefing_packs (kind, trading_date, content, content_hash, created_at) VALUES ('daily', ?, ?, 'y', ?)")
      .run(TUE, JSON.stringify({ kind: 'daily', tradingDate: TUE, market: { rose: 3, fell: 2, unchanged: 0, spy: { close: 600 } }, prices: { columns: ['ticker', 'close'], rows: [['AAPL', 200]] } }), NOW.toISOString())
    const tuesdayPack = /** @type {{ id: number }} */ (db.query("SELECT id FROM briefing_packs WHERE trading_date = ?").get(TUE)).id
    await run(mockModel([answer()]), { packId: tuesdayPack })

    const mock = mockModel([{ text: JSON.stringify(columnistDaily) }])
    await writeColumn({ db, kind: 'daily', date: TUE, now, languageModel: () => mock.model, sleep: noSleep })
    const record = JSON.parse(mock.calls[0].prompt[1].content[0].text.replace(/^[\s\S]*?<record[^>]*>\n/, '').replace(/\n<\/record>$/, ''))
    expect(record.facts.summary).toContain('1 of 1 AI Traders decided on 2026-11-03')
    expect(record.facts.summary).toContain('The Index')
    expect(record.market).toEqual({ rose: 3, fell: 2, unchanged: 0, spy_fund_price: { close: 600 } })
    // SPY's price is the fund's, never the S&P 500 index level.
    expect(record.facts.summary).toContain('SPY (the fund, not the S&P 500 index level) closed at $600 on')
    expect(record.platform_changes).toEqual([])
    const claude = record.traders.find((/** @type {any} */ t) => t.trader === 'Claude daily')
    expect(claude).toHaveProperty('period_change_pct')
    expect(claude).not.toHaveProperty('change_pct')
    const tuesday = claude.decisions.find((/** @type {any} */ d) => d.date === TUE)
    expect(tuesday.orders.map((/** @type {any} */ o) => o.status)).toContain('queued for the next open, not bought or sold yet')
    // Tonight's orders (AAPL is already at the cap, so only SPY queues), listed apart with the open they wait for.
    expect(record.facts.queued_not_filled_yet.map((/** @type {any} */ o) => [o.trader, o.ticker, o.fills_at_open_on])).toEqual([['Claude daily', 'SPY', '2026-11-04']])
    expect(record.facts.note).toContain('The position cap only limits new buys')
    expect(record.facts.summary).toContain('(1 daily, 0 weekly): Claude daily.')
    expect(record.facts.queued_not_filled_yet[0]).toHaveProperty('asked_usd')
  })

  test('counts how many Traders did better than The Index', () => {
    const index = anIndex(db, { startedOn: MON })
    const gpt = aTrader(db, { name: 'GPT daily' })
    const snap = db.prepare('INSERT INTO snapshots (trader_id, trading_date, cash_micro, holdings_micro, total_micro) VALUES (?, ?, 0, 0, ?)')
    // The Index fell 0.5%; Claude fell less (better), GPT fell more (worse).
    for (const [id, mon, tue] of [[1, 1000, 999], [gpt, 1000, 990], [index, 1000, 995]]) {
      snap.run(id, MON, toMicro(mon))
      snap.run(id, TUE, toMicro(tue))
    }
    expect(columnistData(db, TUE, TUE).facts.summary).toContain('1 of 2 AI Traders did better than The Index on 2026-11-03.')
  })

  test("names each mover's company, so the recap doesn't guess it", () => {
    db.query("INSERT INTO briefing_packs (kind, trading_date, content, content_hash, created_at) VALUES ('daily', ?, ?, 'z', ?)")
      .run(TUE, JSON.stringify({ kind: 'daily', tradingDate: TUE, market: { rose: 1, fell: 1, unchanged: 0, biggestRises: [{ ticker: 'NVDA', change: 2.5 }], biggestFalls: [{ ticker: 'ZZZZ', change: -1.2 }] } }), NOW.toISOString())
    const nvda = /** @type {{ name: string }} */ (db.query("SELECT name FROM instruments WHERE ticker = 'NVDA'").get()).name
    const { market } = columnistData(db, TUE, TUE)
    expect(market?.biggestRises).toEqual([{ ticker: 'NVDA', company: nvda, change: 2.5 }])
    // A ticker no longer in the instruments table keeps just its ticker.
    expect(market?.biggestFalls).toEqual([{ ticker: 'ZZZZ', change: -1.2 }])
  })

  test('says so when no model is set', async () => {
    expect(await writeColumn({ db, kind: 'weekly', date: TUE, now })).toEqual({ ok: false, error: "No model is set for the Columnist's weekly report.", costMicro: 0 })
  })
})

describe('models and the budget guard', () => {
  test('a missing API key is a plain sentence naming the setting', () => {
    expect(() => languageModel(modelRow(db, 1), {})).toThrow("The Anthropic API key is missing. Add ANTHROPIC_API_KEY to the server's environment file.")
    expect(languageModel(modelRow(db, 1), { ANTHROPIC_API_KEY: 'k' })).toBeDefined()
  })

  test('prices cached input at the cheaper rate', () => {
    expect(costOf(modelRow(db, 1), { input: 1_000_000, cached: 500_000, output: 100_000 })).toBe(toMicro(1 + 0.1 + 1))
  })

  test('projects the month and pauses weekly Traders and the daily recap at the ceiling', () => {
    const insert = (/** @type {number} */ cost) => db.run("INSERT INTO runs (kind, model_id, status, cost_micro, started_at) VALUES ('trader', 1, 'succeeded', ?, '2026-11-10T22:00:00Z')", [cost])
    const tenth = new Date('2026-11-10T23:00:00Z')
    insert(toMicro(7))
    expect(budget(db, tenth)).toEqual({ month: '2026-11', spentMicro: toMicro(7), projectedMicro: toMicro(21), ceilingMicro: toMicro(25), level: 'ok' })
    insert(toMicro(1))
    expect(budget(db, tenth).level).toBe('warning')
    insert(toMicro(1))
    const over = budget(db, tenth)
    expect(over.level).toBe('over')
    expect(['daily trader', 'weekly trader', 'daily recap', 'weekly report'].filter((k) => mayRun(over, /** @type {any} */ (k)))).toEqual(['daily trader', 'weekly report'])
  })

  test('counts dry runs as spent but does not project them over the month', () => {
    // Two dry runs on the 1st: what was spent, not thirty times it.
    db.run("INSERT INTO runs (kind, model_id, status, dry_run, cost_micro, started_at) VALUES ('trader', 1, 'succeeded', 1, ?, '2026-11-01T13:30:00Z')", [toMicro(1.3)])
    const first = budget(db, new Date('2026-11-01T14:00:00Z'))
    expect(first).toMatchObject({ spentMicro: toMicro(1.3), projectedMicro: toMicro(1.3), level: 'ok' })
    // Real runs set the pace on top.
    db.run("INSERT INTO runs (kind, model_id, status, dry_run, cost_micro, started_at) VALUES ('trader', 1, 'succeeded', 0, ?, '2026-11-02T21:00:00Z')", [toMicro(0.5)])
    expect(budget(db, new Date('2026-11-02T22:00:00Z')).projectedMicro).toBe(toMicro(1.3 + 7.5))
  })
})

describe('waiting between attempts', () => {
  /** @param {string} message @param {Record<string, string>} [headers] */
  const rateLimited = (message, headers = {}) => new APICallError({ message, url: 'https://example.test', requestBodyValues: {}, statusCode: 429, responseHeaders: headers })

  test('backs off 2, 4 and 8 seconds on ordinary failures', () => {
    expect([1, 2, 3].map((a) => retryDelay(new Error('boom'), a))).toEqual([2000, 4000, 8000])
  })

  test('waits longer when a provider is busy, and as long as it asks, within a minute', () => {
    expect(retryDelay(rateLimited('Quota exceeded. Please retry in 35.611273007s.'), 1)).toBe(37_000)
    expect(retryDelay(rateLimited('Too many requests', { 'retry-after': '20' }), 1)).toBe(21_000)
    expect(retryDelay(rateLimited('Please retry in 600s.'), 1)).toBe(60_000)
    expect([1, 2, 3].map((a) => retryDelay(rateLimited('Slow down'), a))).toEqual([15_000, 30_000, 60_000])
    const busy = new APICallError({ message: 'This model is currently experiencing high demand.', url: 'https://example.test', requestBodyValues: {}, statusCode: 503 })
    expect([1, 2, 3].map((a) => retryDelay(busy, a))).toEqual([15_000, 30_000, 60_000])
  })
})
