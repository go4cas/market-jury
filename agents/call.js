// One model call, as the PRD asks: every attempt is a stored run with its exact
// prompt, raw response, tokens and cost. A failed call is retried up to 3
// times; an answer that doesn't match the schema gets one repair attempt
// (counted as one of those retries). A refused API key is not retried: it
// won't work on a second try. The answer is parsed, never executed.
import { APICallError, generateText, isStepCount, NoObjectGeneratedError, Output } from 'ai'
import { costOf, reasoningFor } from './models.js'
import { searchesIn } from './search.js'

/** @typedef {import('bun:sqlite').Database} Database */
/** @typedef {import('ai').ModelMessage} ModelMessage */

export const MAX_ATTEMPTS = 4

/** The longest a provider may ask us to wait before the next attempt. */
const MAX_WAIT_MS = 60_000
/** One attempt, lookups included, may take this long before it is stopped and counted as failed. */
export const ATTEMPT_TIMEOUT_MS = 5 * 60_000

/**
 * How long to wait before the next attempt: 2, 4, 8 seconds for most failures.
 * A busy or rate-limited provider (HTTP 429 or 5xx, such as Gemini's "high
 * demand") gets 15, 30, 60 seconds, or longer when it says when to come back
 * (Google: "Please retry in 35.6s"), up to a minute.
 * @param {unknown} e
 * @param {number} attempt the attempt that just failed, from 1
 * @returns {number} milliseconds
 */
export function retryDelay(e, attempt) {
  const backoff = 2 ** attempt * 1000
  if (!APICallError.isInstance(e) || !(e.statusCode === 429 || (e.statusCode ?? 0) >= 500)) return backoff
  const patient = Math.min(MAX_WAIT_MS, 15_000 * 2 ** (attempt - 1))
  const header = Number(e.responseHeaders?.['retry-after'])
  const said = Number(/retry in ([\d.]+)\s*s/i.exec(e.message)?.[1])
  const seconds = Number.isFinite(header) && header > 0 ? header : Number.isFinite(said) && said > 0 ? said : 0
  return Math.max(patient, Math.min(MAX_WAIT_MS, Math.ceil(seconds) * 1000 + 1000))
}

/**
 * Whether the provider refused the API key (expired, revoked or wrong), which
 * no retry can fix. Anthropic and OpenAI answer 401; Google answers 400 or 403
 * with a message about the key.
 * @param {unknown} e
 */
export function keyRefused(e) {
  if (!APICallError.isInstance(e)) return false
  return e.statusCode === 401 || ((e.statusCode === 400 || e.statusCode === 403) && /api[ _-]?key/i.test(e.message))
}

/**
 * What was wrong with an answer that didn't match the schema, one line per
 * problem ("journal: Write your real journal, not a placeholder."), so the
 * repair attempt can fix it. The AI SDK keeps the schema's issues on a cause
 * of its error; without them, its own message is all there is.
 * @param {unknown} e
 * @returns {string}
 */
export function schemaProblems(e) {
  for (let c = /** @type {any} */ (e), depth = 0; c && depth < 5; c = c.cause, depth++) {
    if (Array.isArray(c.issues) && c.issues.length) {
      return c.issues.map((/** @type {{ path?: PropertyKey[], message: string }} */ i) => `- ${i.path?.length ? `${i.path.map(String).join('.')}: ` : ''}${i.message}`).join('\n')
    }
  }
  return `- ${e instanceof Error ? e.message : String(e)}`
}

/**
 * @template T
 * @typedef {object} CallOptions
 * @property {Database} db
 * @property {import('./models.js').ModelRow} model
 * @property {import('ai').LanguageModel} languageModel
 * @property {'trader' | 'columnist'} kind
 * @property {number | null} [traderId]
 * @property {number | null} [packId]
 * @property {boolean} [dryRun]
 * @property {string} system
 * @property {ModelMessage[]} messages
 * @property {import('zod').ZodType<T>} schema
 * @property {Record<string, import('ai').Tool>} [tools]
 * @property {number} [maxSteps] model calls allowed, counting tool rounds and the final answer
 * @property {number} [searchFeeMicro] what one web search costs, on top of the tokens
 * @property {import('./search.js').LimitStep} [limitStep] keeps native web searches within the run's cap
 * @property {() => Date} now
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {typeof generateText} [generate] replaced in tests
 */

/**
 * @template T
 * @param {CallOptions<T>} o
 * @returns {Promise<{ ok: true, output: T, runId: number, costMicro: number } | { ok: false, error: string, runId: number, costMicro: number }>}
 */
export async function callModel(o) {
  const { db, model, kind, traderId = null, packId = null, dryRun = false, now, sleep = (ms) => Bun.sleep(ms), generate = generateText } = o
  let messages = o.messages
  let repaired = false
  let costMicro = 0
  let runId = 0
  let error = ''

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    runId = /** @type {{ id: number }} */ (
      db.query(`INSERT INTO runs (kind, trader_id, model_id, pack_id, dry_run, status, attempt, prompt, started_at)
                VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?) RETURNING id`)
        .get(kind, traderId, model.id, packId, dryRun ? 1 : 0, attempt, JSON.stringify({ system: o.system, messages }), now().toISOString())
    ).id
    // What each finished round cost and did, kept even when a later round fails.
    /** @type {import('ai').LanguageModelUsage[]} */
    const used = []
    /** @type {unknown[]} */
    const steps = []
    let searches = 0
    try {
      const result = await generate({
        model: o.languageModel,
        system: o.system,
        messages,
        output: Output.object({ schema: o.schema }),
        tools: o.tools,
        stopWhen: isStepCount(o.maxSteps ?? 1),
        ...(o.limitStep && { prepareStep: () => /** @type {any} */ (o.limitStep)?.(searches, Object.keys(o.tools ?? {})) }),
        reasoning: reasoningFor(model),
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        onStepFinish: (s) => {
          used.push(s.usage)
          searches += searchesIn(s)
          const grounding = /** @type {any} */ (s.providerMetadata)?.google?.groundingMetadata
          steps.push({
            text: s.text, toolCalls: s.toolCalls.map((c) => ({ tool: c.toolName, input: c.input })), toolResults: s.toolResults.map((r) => ({ tool: r.toolName, output: r.output })), usage: s.usage,
            // What a web search read: the pages it cited, and Gemini's grounding queries.
            ...(s.sources?.length ? { sources: s.sources.map((x) => /** @type {any} */ (x).url ?? /** @type {any} */ (x).title ?? null) } : {}),
            ...(grounding?.webSearchQueries ? { searchQueries: grounding.webSearchQueries } : {}),
          })
        },
      })
      const output = /** @type {T} */ (result.output)
      const toolCalls = result.steps.flatMap((s) => s.toolCalls.map((c) => ({ tool: c.toolName, input: c.input })))
      costMicro += finish(db, runId, model, result.totalUsage, { status: 'succeeded', response: JSON.stringify({ text: result.text, toolCalls, steps }), searches, searchFeeMicro: o.searchFeeMicro, now })
      return { ok: true, output, runId, costMicro }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      if (NoObjectGeneratedError.isInstance(e)) {
        costMicro += finish(db, runId, model, e.usage, { status: 'failed', response: e.text ?? null, error: `The answer didn't match the expected format: ${error}`, searches, searchFeeMicro: o.searchFeeMicro, now })
        if (!repaired) {
          // One repair attempt: show the model its answer and each thing that was wrong with it.
          repaired = true
          messages = [...o.messages,
            { role: 'assistant', content: e.text ?? '' },
            { role: 'user', content: `That answer didn't match the required format. What was wrong:\n${schemaProblems(e)}\nReply again with only the corrected answer in the required format.` }]
          continue
        }
      } else {
        costMicro += finish(db, runId, model, sumUsage(used), { status: 'failed', response: steps.length ? JSON.stringify({ steps }) : null, error, searches, searchFeeMicro: o.searchFeeMicro, now })
      }
      if (keyRefused(e)) break
      if (attempt < MAX_ATTEMPTS) await sleep(retryDelay(e, attempt))
    }
  }
  return { ok: false, error, runId, costMicro }
}

/**
 * @param {Database} db
 * @param {number} runId
 * @param {import('./models.js').ModelRow} model
 * @param {import('ai').LanguageModelUsage | undefined} usage
 * @param {{ status: 'succeeded' | 'failed', response: string | null, error?: string | null, searches?: number, searchFeeMicro?: number, now: () => Date }} r
 * @returns {number} the call's cost, web searches included
 */
function finish(db, runId, model, usage, { status, response, error = null, searches = 0, searchFeeMicro = 0, now }) {
  const tokens = { input: usage?.inputTokens ?? 0, cached: usage?.inputTokenDetails?.cacheReadTokens ?? 0, written: usage?.inputTokenDetails?.cacheWriteTokens ?? 0, output: usage?.outputTokens ?? 0 }
  const cost = costOf(model, tokens) + searches * searchFeeMicro
  db.run(`UPDATE runs SET status = ?, response = ?, error = ?, tokens_in = ?, tokens_cached = ?, tokens_out = ?, searches = ?, cost_micro = ?, finished_at = ? WHERE id = ?`,
    [status, response, error, tokens.input, tokens.cached, tokens.output, searches, cost, now().toISOString(), runId])
  return cost
}

/**
 * The tokens of the rounds that finished before a failure.
 * @param {import('ai').LanguageModelUsage[]} used
 * @returns {import('ai').LanguageModelUsage | undefined}
 */
function sumUsage(used) {
  if (!used.length) return undefined
  const add = (/** @type {(u: import('ai').LanguageModelUsage) => number | undefined} */ f) => used.reduce((n, u) => n + (f(u) ?? 0), 0)
  return /** @type {import('ai').LanguageModelUsage} */ (/** @type {unknown} */ ({
    inputTokens: add((u) => u.inputTokens),
    outputTokens: add((u) => u.outputTokens),
    inputTokenDetails: { cacheReadTokens: add((u) => u.inputTokenDetails?.cacheReadTokens), cacheWriteTokens: add((u) => u.inputTokenDetails?.cacheWriteTokens) },
  }))
}
