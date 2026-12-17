// Trade Master routes: start, pause and rehearse the experiment, watch the
// scheduler, change settings and the line-up, and see costs. Every route
// here, reads included, needs the Trade Master's session.
import { marketDate, nextTradingDay, openInstant, previousTradingDay } from '../core/calendar.js'
import { stillUndecided } from '../core/missedDecisions.js'
import { fromMicro, toMicro } from '../core/money.js'
import { rulesFor } from '../core/portfolio.js'
import { createTrader, retireTrader } from '../core/traders.js'
import { budget } from '../agents/budget.js'
import { costOf, ensureModel, KEY_NAMES } from '../agents/models.js'
import { SEARCH_FEE_MICRO } from '../agents/search.js'
import { checkNewTrack, checkTitle, describeTrack, trackBySlug, tracks } from '../core/tracks.js'
import { checkEndDate, createTrack, defaultRules, dryRun, firstDecisionDate, firstEveningFor, lastDayFor, renameTrack, PAPER_PHASE_DAYS, pauseExperiment, resumeExperiment, seedLineUp, setStartingCash, settings, startExperiment } from '../jobs/experiment.js'
import { openingBellDue, rerunStep, STEPS } from '../jobs/schedule.js'
import { isTradeMaster } from './auth.js'
import { error, json, readJson } from './http.js'
import { dayNumber, plannedDays, latestDate } from './reads.js'

/** @typedef {import('bun:sqlite').Database} Database */
/** @typedef {import('../jobs/schedule.js').StepContext} StepContext */

/** PRD usage assumptions per run, for projecting a model's monthly cost. */
const TOKENS_PER_RUN = { input: 20_000, cached: 0, output: 4_000 }
const RUNS_PER_MONTH = { daily: 21, weekly: 4.35 }
/** Input tokens one web search adds to a run (its results, read again in later rounds). */
const TOKENS_PER_SEARCH = 8_000

/**
 * @param {StepContext} ctx the scheduler's context (database, clock, market data, models)
 */
export function adminRoutes(ctx) {
  const { db } = ctx
  /** @type {{ running: boolean, startedAt: string | null, finishedAt: string | null, result: unknown, error: string | null }} */
  const rehearsal = { running: false, startedAt: null, finishedAt: null, result: null, error: null }

  /**
   * Wrap a handler: Trade Master only, and a thrown Error becomes a plain 400.
   * @param {(req: Request & { params?: Record<string, string> }) => Response | Promise<Response>} handler
   */
  const guarded = (handler) => async (/** @type {Request & { params?: Record<string, string> }} */ req) => {
    if (!isTradeMaster(db, req)) return error(401, 'Log in as the Trade Master to do this.')
    try {
      return await handler(req)
    } catch (e) {
      return error(400, e instanceof Error ? e.message : String(e))
    }
  }
  /** @param {Request} req */
  const body = async (req) => {
    const b = await readJson(req)
    if (!b) throw new Error('Send the details as JSON.')
    return b
  }

  return {
    '/api/admin/status': {
      GET: guarded(() => {
        const s = settings(db)
        const recent = db.query('SELECT step, trading_date, status, attempt, finished_at, error FROM step_runs ORDER BY trading_date DESC, id DESC LIMIT 12').all()
        const failed = db.query("SELECT step, trading_date, error FROM step_runs WHERE status = 'failed' ORDER BY trading_date DESC").all()
        return json({
          state: s.experiment_state,
          startDate: s.start_date,
          firstDecisionDate: s.experiment_state === 'setup' ? firstDecisionDate(db, ctx.now()) : null,
          budget: budgetJson(budget(db, ctx.now())),
          failedSteps: failed,
          // A Traders step succeeds when only some Traders failed, so those are listed apart until they decide again.
          couldNotDecide: stillUndecided(db),
          recentSteps: recent,
          missingKeys: Object.values(KEY_NAMES).filter((k) => !process.env[k]),
          day: dayNumber(db, latestDate(db) ?? marketDate(ctx.now())),
          totalDays: plannedDays(db),
          ...endChoices(db, s, ctx.now()),
          nextOpen: nextOpen(db, ctx.now()),
        })
      }),
    },

    '/api/admin/experiment/start': {
      POST: guarded(async (req) => {
        const b = await readJson(req)
        const date = typeof b?.date === 'string' ? b.date : undefined
        return json(startExperiment(db, { now: ctx.now(), date }))
      }),
    },
    '/api/admin/experiment/pause': { POST: guarded(() => (pauseExperiment(db, ctx.now()), json({ state: 'paused' }))) },
    '/api/admin/experiment/resume': { POST: guarded(() => (resumeExperiment(db, ctx.now()), json({ state: 'running' }))) },

    '/api/admin/steps': {
      GET: guarded((req) => {
        const before = new URL(req.url).searchParams.get('before') ?? '9999-12-31'
        const rows = db.query('SELECT step, trading_date, status, attempt, started_at, finished_at, error FROM step_runs WHERE trading_date < ? ORDER BY trading_date DESC, id DESC LIMIT 60').all(before)
        return json({ steps: rows, order: STEPS.map((s) => s.name) })
      }),
    },
    '/api/admin/steps/rerun': {
      POST: guarded(async (req) => {
        const b = await body(req)
        rerunStep(db, String(b.step ?? ''), String(b.date ?? ''))
        return json({ ok: true })
      }),
    },

    '/api/admin/dry-run': {
      GET: guarded(() => json(rehearsal)),
      POST: guarded(() => {
        if (rehearsal.running) return error(409, 'A dry run is already going. It takes a few minutes.')
        Object.assign(rehearsal, { running: true, startedAt: ctx.now().toISOString(), finishedAt: null, result: null, error: null })
        dryRun(ctx)
          .then((result) => Object.assign(rehearsal, { result }))
          .catch((e) => Object.assign(rehearsal, { error: e instanceof Error ? e.message : String(e) }))
          .finally(() => Object.assign(rehearsal, { running: false, finishedAt: ctx.now().toISOString() }))
        return json(rehearsal, 202)
      }),
    },

    '/api/admin/packs': {
      GET: guarded((req) => {
        const url = new URL(req.url)
        const kind = url.searchParams.get('kind') === 'weekly' ? 'weekly' : 'daily'
        const dates = db.query('SELECT trading_date FROM briefing_packs WHERE kind = ? ORDER BY trading_date DESC').values(kind).map(([d]) => String(d))
        const date = url.searchParams.get('date') ?? dates[0] ?? null
        const pack = /** @type {{ content: string, created_at: string } | null} */ (date ? db.query('SELECT content, created_at FROM briefing_packs WHERE kind = ? AND trading_date = ?').get(kind, date) : null)
        if (date && !pack) return error(404, `There is no ${kind} briefing pack for ${date}.`)
        // The pack itself stays exactly as built; company names ride alongside for the screen.
        const names = Object.fromEntries(db.query('SELECT ticker, name FROM instruments').values().map(([t, n]) => [String(t), String(n)]))
        return json({ kind, date, dates, createdAt: pack?.created_at ?? null, pack: pack ? JSON.parse(pack.content) : null, names })
      }),
    },

    '/api/admin/costs': {
      GET: guarded(() => {
        const b = budget(db, ctx.now())
        const byTrader = db.query(`SELECT COALESCE(t.name, 'Market Columnist') AS name, m.provider, m.model_version, COUNT(*) AS calls,
                                     SUM(r.tokens_in) AS tokens_in, SUM(r.tokens_out) AS tokens_out, SUM(r.searches) AS searches, SUM(r.cost_micro) AS cost_micro
                                   FROM runs r JOIN models m ON m.id = r.model_id LEFT JOIN traders t ON t.id = r.trader_id
                                   WHERE substr(r.started_at, 1, 7) = ? GROUP BY r.trader_id, m.id ORDER BY cost_micro DESC`).all(b.month)
        const byProvider = db.query(`SELECT m.provider, SUM(r.cost_micro) AS cost_micro FROM runs r JOIN models m ON m.id = r.model_id
                                     WHERE substr(r.started_at, 1, 7) = ? GROUP BY m.provider ORDER BY cost_micro DESC`).all(b.month)
        return json({ budget: budgetJson(b), byTrader, byProvider })
      }),
    },

    '/api/admin/settings': {
      GET: guarded(() => {
        const s = settings(db)
        const rules = defaultRules(db)
        return json({
          state: s.experiment_state,
          galleryEnabled: s.gallery_enabled === 1,
          budgetCeilingUsd: fromMicro(s.budget_ceiling_micro),
          startingCashUsd: fromMicro(s.starting_cash_micro),
          positionCapPct: rules.position_cap_pct,
          perTradeCostUsd: fromMicro(rules.per_trade_cost_micro),
          menu: db.query('SELECT ticker, name, asset_class, on_menu FROM instruments ORDER BY ticker').all(),
        })
      }),
      PATCH: guarded(async (req) => {
        const b = await body(req)
        const now = ctx.now()
        const at = now.toISOString()
        // Check every field before changing anything, then change them all together,
        // so a refused change leaves everything as it was.
        const gallery = 'galleryEnabled' in b ? (b.galleryEnabled === true ? 1 : 0) : null
        const ceilingMicro = 'budgetCeilingUsd' in b ? toMicro(positive(b.budgetCeilingUsd, 'The budget ceiling', 10_000)) : null
        const cashMicro = 'startingCashUsd' in b ? toMicro(positive(b.startingCashUsd, 'Starting cash', 1_000_000)) : null
        /** @type {Record<string, number>} */
        const guardrails = {}
        const end = 'endDate' in b ? checkEndDate(db, b.endDate, now) : null
        if ('positionCapPct' in b) {
          const pct = Number(b.positionCapPct)
          if (!(pct > 0)) throw new Error('The position cap must be more than zero.')
          if (!(pct <= 100)) throw new Error('The position cap is a percentage of the portfolio, so at most 100.')
          guardrails.position_cap_pct = pct
        }
        if ('perTradeCostUsd' in b) {
          const usd = Number(b.perTradeCostUsd)
          if (!(usd >= 0 && usd <= 1_000)) throw new Error('The per-trade cost must be between $0 and $1,000.')
          guardrails.per_trade_cost_micro = toMicro(usd)
        }
        db.transaction(() => {
          if (gallery !== null) db.run('UPDATE settings SET gallery_enabled = ?, updated_at = ? WHERE id = 1', [gallery, at])
          if (ceilingMicro !== null) db.run('UPDATE settings SET budget_ceiling_micro = ?, updated_at = ? WHERE id = 1', [ceilingMicro, at])
          if (cashMicro !== null) setStartingCash(db, cashMicro, now)
          if (Object.keys(guardrails).length) setGuardrails(db, guardrails, now)
          end?.apply()
        })()
        return json({ ok: true })
      }),
    },

    '/api/admin/menu': {
      PATCH: guarded(async (req) => {
        const b = await body(req)
        const r = db.run('UPDATE instruments SET on_menu = ?, removed_on = ? WHERE ticker = ?', [b.onMenu === true ? 1 : 0, b.onMenu === true ? null : marketDate(ctx.now()), String(b.ticker ?? '').toUpperCase()])
        if (!r.changes) throw new Error(`${b.ticker} is not a ticker in the stock list.`)
        return json({ ok: true })
      }),
    },

    '/api/admin/tracks': {
      GET: guarded(() => {
        const count = db.prepare("SELECT COUNT(*) AS n FROM traders WHERE track_id = ? AND kind = 'ai' AND status <> 'retired'")
        return json({
          tracks: tracks(db).map((k) => ({
            id: k.id, slug: k.slug, title: k.title, cadence: k.cadence, briefingPack: k.briefing_pack, webSearch: k.web_search,
            searchesPerRun: k.searches_per_run, startedOn: k.started_on, summary: describeTrack(k), traders: /** @type {{ n: number }} */ (count.get(k.id)).n,
          })),
        })
      }),
      POST: guarded(async (req) => json(createTrack(db, await body(req), ctx.now()), 201)),
    },
    '/api/admin/tracks/estimate': {
      POST: guarded(async (req) => json(trackProjection(db, ctx.now(), checkNewTrack({ ...(await body(req)), title: 'estimate' })))),
    },
    '/api/admin/tracks/:id': {
      PATCH: guarded(async (req) => {
        const b = await body(req)
        renameTrack(db, Number(req.params?.id), checkTitle(b.title))
        return json({ ok: true })
      }),
    },

    '/api/admin/traders': {
      GET: guarded(() => {
        if (settings(db).experiment_state === 'setup') seedLineUp(db, ctx.now())
        return json({
          traders: db.query(`SELECT t.id, t.name, t.kind, t.cadence, t.colour_slot, t.status, t.started_on, t.retired_on, m.provider, m.model_version, m.effort,
                               k.slug AS track, k.title AS track_title,
                               (SELECT COUNT(*) FROM positions p WHERE p.trader_id = t.id AND p.quantity_micro > 0) AS positions
                             FROM traders t LEFT JOIN models m ON m.id = t.model_id LEFT JOIN tracks k ON k.id = t.track_id ORDER BY t.kind = 'benchmark', t.kind = 'control', t.id`).all(),
        })
      }),
      POST: guarded(async (req) => {
        const t = newTraderFrom(await body(req), (slug) => trackBySlug(db, slug))
        const now = ctx.now()
        const s = settings(db)
        if (s.experiment_state === 'ended') throw new Error('The experiment has ended.')
        const used = db.query("SELECT colour_slot FROM traders WHERE kind = 'ai' AND status <> 'retired'").values().map(([c]) => Number(c))
        const slot = Array.from({ length: 12 }, (_, i) => i + 1).find((n) => !used.includes(n))
        if (!slot) throw new Error('All 12 Trader colours are in use. Retire a Trader first.')
        const modelId = ensureModel(db, t.model, now)
        const startedOn = s.experiment_state === 'setup' ? null : firstEveningFor(db, t.cadence, now)
        const id = createTrader(db, { name: t.name, modelId, cadence: t.cadence, trackId: t.trackId, colourSlot: slot, startedOn, asOf: startedOn ?? marketDate(now), cashMicro: s.starting_cash_micro, rules: defaultRules(db), now })
        return json({ id, startedOn, projection: projection(db, now, t.model, t.cadence) }, 201)
      }),
    },
    '/api/admin/traders/estimate': {
      POST: guarded(async (req) => {
        const t = newTraderFrom({ name: 'estimate', ...(await body(req)) }, (slug) => trackBySlug(db, slug))
        return json(projection(db, ctx.now(), t.model, t.cadence))
      }),
    },
    '/api/admin/traders/:id/retire': {
      POST: guarded((req) => {
        const id = Number(req.params?.id)
        const t = /** @type {{ status: string, kind: string, started_on: string | null } | null} */ (db.query('SELECT status, kind, started_on FROM traders WHERE id = ?').get(id))
        if (!t || (t.kind !== 'ai' && t.kind !== 'control')) throw new Error('There is no Trader with that id.')
        if (t.status !== 'active') throw new Error('That Trader is already retired or retiring.')
        const now = ctx.now()
        if (!t.started_on) {
          db.run("UPDATE traders SET status = 'retired', retired_on = ? WHERE id = ?", [marketDate(now), id])
          return json({ status: 'retired' })
        }
        // Everything sells at the next open the Opening Bell hasn't rung yet.
        const today = marketDate(now)
        const bell = openingBellDue(db, today)
        const nextOpen = bell && bell > now ? today : nextTradingDay(db, today)
        const decisionDay = nextOpen ? previousTradingDay(db, nextOpen) : null
        if (!decisionDay) throw new Error('The market calendar has no next trading day loaded.')
        retireTrader(db, id, { date: decisionDay, now })
        return json({ status: 'retiring' })
      }),
    },
  }
}

/** @param {import('../agents/budget.js').Budget} b */
const budgetJson = (b) => ({ month: b.month, level: b.level, spentUsd: fromMicro(b.spentMicro), projectedUsd: fromMicro(b.projectedMicro), ceilingUsd: fromMicro(b.ceilingMicro) })

/**
 * A dollar amount above zero and at most `max` (so never infinite).
 * @param {unknown} value
 * @param {string} what
 * @param {number} max dollars
 */
function positive(value, what, max) {
  const n = Number(value)
  if (!(n > 0)) throw new Error(`${what} must be more than zero.`)
  if (!(n <= max)) throw new Error(`${what} can be at most $${max.toLocaleString('en-US')}.`)
  return n
}

/**
 * Check a new Trader's details from the request. It joins a Track (and takes
 * its cadence); an older client may still send only a cadence, meaning the
 * daily or weekly Track.
 * @param {Record<string, unknown>} b
 * @param {(slug: string) => import('../core/tracks.js').Track | null} trackFor
 */
function newTraderFrom(b, trackFor) {
  const name = String(b.name ?? '').trim()
  if (!name) throw new Error('Give the Trader a name.')
  if (name.length > 60) throw new Error('The Trader name can be at most 60 characters.')
  const provider = String(b.provider ?? '')
  if (!(provider in KEY_NAMES)) throw new Error(`The provider must be one of: ${Object.keys(KEY_NAMES).join(', ')}.`)
  const track = trackFor(String(b.track ?? b.cadence ?? ''))
  if (!track) throw new Error('Choose the track the Trader joins.')
  const cadence = track.cadence
  const modelVersion = String(b.modelVersion ?? '').trim()
  if (!modelVersion) throw new Error('Give the exact model version.')
  if (modelVersion.length > 100) throw new Error('The model version can be at most 100 characters.')
  const effort = ['low', 'medium', 'high', 'default'].includes(String(b.effort)) ? String(b.effort) : 'medium'
  const cached = Number(b.cachedUsdPerM ?? 0)
  if (!(cached >= 0 && cached <= 1_000)) throw new Error('The cached input price must be between $0 and $1,000.')
  return {
    name,
    cadence,
    trackId: track.id,
    model: { provider, model_version: modelVersion, effort, input: positive(b.inputUsdPerM, 'The input price', 1_000), cached, output: positive(b.outputUsdPerM, 'The output price', 1_000) },
  }
}

/**
 * What adding a Trader on this model would do to the month's projected spend.
 * @param {Database} db
 * @param {Date} now
 * @param {{ input: number, cached: number, output: number }} m prices in dollars per million tokens
 * @param {'daily' | 'weekly'} cadence
 */
function projection(db, now, m, cadence) {
  const row = { id: 0, provider: '', model_version: '', effort: '', input_micro_per_mtok: toMicro(m.input), cached_input_micro_per_mtok: toMicro(m.cached), output_micro_per_mtok: toMicro(m.output) }
  const monthlyMicro = Math.round(costOf(row, TOKENS_PER_RUN) * RUNS_PER_MONTH[cadence])
  const b = budget(db, now)
  const projectedMicro = b.projectedMicro + monthlyMicro
  return {
    addedUsd: fromMicro(monthlyMicro),
    projectedUsd: fromMicro(projectedMicro),
    ceilingUsd: fromMicro(b.ceilingMicro),
    warning: projectedMicro >= b.ceilingMicro ? `Adding this Trader would take the projected monthly spend to $${fromMicro(projectedMicro).toFixed(2)}, past the $${fromMicro(b.ceilingMicro).toFixed(2)} ceiling.` : null,
  }
}

/**
 * What adding a Track would do to the month's projected spend: one Trader per
 * model in the line-up, each searching as much as the Track allows.
 * @param {Database} db
 * @param {Date} now
 * @param {ReturnType<typeof checkNewTrack>} t
 */
function trackProjection(db, now, t) {
  const models = /** @type {import('../agents/models.js').ModelRow[]} */ (
    db.query(`SELECT * FROM models WHERE id IN (SELECT DISTINCT model_id FROM traders WHERE kind = 'ai' AND status = 'active')`).all())
  const searches = t.webSearch === 'off' ? 0 : t.searchesPerRun
  const perRun = models.reduce((sum, m) => {
    const fee = t.webSearch === 'shared' ? SEARCH_FEE_MICRO.deepseek : /** @type {Record<string, number>} */ (SEARCH_FEE_MICRO)[m.provider] ?? 0
    return sum + costOf(m, { ...TOKENS_PER_RUN, input: TOKENS_PER_RUN.input + searches * TOKENS_PER_SEARCH }) + searches * fee
  }, 0)
  const monthlyMicro = Math.round(perRun * RUNS_PER_MONTH[t.cadence])
  const b = budget(db, now)
  const projectedMicro = b.projectedMicro + monthlyMicro
  return {
    traders: models.length,
    addedUsd: fromMicro(monthlyMicro),
    projectedUsd: fromMicro(projectedMicro),
    ceilingUsd: fromMicro(b.ceilingMicro),
    warning: projectedMicro >= b.ceilingMicro ? `Adding this track would take the projected monthly spend to $${fromMicro(projectedMicro).toFixed(2)}, past the $${fromMicro(b.ceilingMicro).toFixed(2)} ceiling.` : null,
  }
}

/**
 * New guardrails for every active AI Trader, from its next decision, and for
 * every Trader added from now on.
 * @param {Database} db
 * @param {Record<string, number>} changes
 * @param {Date} now
 */
function setGuardrails(db, changes, now) {
  const from = settings(db).experiment_state === 'setup' ? marketDate(now) : /** @type {string} */ (firstDecisionDate(db, now))
  const traders = db.query("SELECT id FROM traders WHERE kind = 'ai' AND status = 'active'").values().map(([id]) => Number(id))
  const upsert = db.prepare('INSERT INTO rule_sets (trader_id, rules, effective_from) VALUES (?, ?, ?) ON CONFLICT (trader_id, effective_from) DO UPDATE SET rules = excluded.rules')
  db.transaction(() => {
    for (const id of traders) upsert.run(id, JSON.stringify({ ...rulesFor(db, id, from), ...changes }), from)
    db.run('UPDATE settings SET default_rules = ?, updated_at = ? WHERE id = 1', [JSON.stringify({ ...defaultRules(db), ...changes }), now.toISOString()])
  })()
}

/**
 * The next official open after an instant (today's, if it hasn't happened yet).
 * @param {import('bun:sqlite').Database} db
 * @param {Date} now
 */
function nextOpen(db, now) {
  const today = marketDate(now)
  const open = openInstant(db, today)
  if (open && open > now) return open.toISOString()
  const next = nextTradingDay(db, today)
  return next ? openInstant(db, next)?.toISOString() ?? null : null
}

/**
 * The last trading day and what the Trade Master can move it to: before the
 * start, the planned last day; once started, the trading days from day one
 * (a day's number is its place in the list) for the Change dialog to check
 * and count with.
 * @param {import('bun:sqlite').Database} db
 * @param {import('../jobs/experiment.js').Settings} s
 * @param {Date} now
 */
function endChoices(db, s, now) {
  const today = marketDate(now)
  if (s.experiment_state === 'setup') {
    const first = firstDecisionDate(db, now)
    return { today, endDate: first ? lastDayFor(db, first) : null, endDay: PAPER_PHASE_DAYS, paperPhaseDays: PAPER_PHASE_DAYS, tradingDays: [] }
  }
  const dayOne = s.start_date ? nextTradingDay(db, s.start_date) : null
  const tradingDays = dayOne ? db.query("SELECT date FROM trading_days WHERE calendar = 'XNYS' AND date >= ? ORDER BY date LIMIT 400").values(dayOne).map(([d]) => String(d)) : []
  return { today, endDate: s.end_date, endDay: s.end_date ? dayNumber(db, s.end_date) : null, paperPhaseDays: PAPER_PHASE_DAYS, tradingDays }
}
