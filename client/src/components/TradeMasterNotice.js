import { html } from '@arrow-js/core'
import { useFetch } from '../composables/useFetch.js'
import { sessionState } from '../state/sessionState.js'
import { navigate } from '../utils/nav.js'
import { day } from '../utils/format.js'
import { Banner } from './Banner.js'

const STEP_NAMES = /** @type {Record<string, string>} */ ({
  'opening-bell': 'The Opening Bell',
  'floor-runner': 'The Floor Runner',
  'daily-traders': 'The daily Traders',
  'weekly-traders': 'The weekly Traders',
  'daily-recap': 'The Columnist\'s daily recap',
  'weekly-report': 'The Columnist\'s weekly report',
})

/** @param {string} step */
export const stepName = (step) => STEP_NAMES[step] ?? step

/** The longest model error quoted in a notice; the full text is on the Trader's runs. */
const MAX_REASON = 180

/**
 * What to say about Traders who couldn't decide, one sentence per reason:
 * "GPT daily (since Tue 1 Dec, 4 evenings) and GPT weekly (Fri 4 Dec) couldn't decide, so they held."
 * @param {Array<{ trader: string, since: string, evenings: number, error: string | null }>} list
 * @returns {Array<{ who: string, reason: string, keyRefused: boolean }>}
 */
export function undecidedNotes(list) {
  /** @type {Map<string, string[]>} */
  const byReason = new Map()
  for (const t of list) {
    const reason = t.error ?? 'No reason was recorded.'
    byReason.set(reason, [...(byReason.get(reason) ?? []), `${t.trader} (${t.evenings > 1 ? `since ${day(t.since)}, ${t.evenings} evenings` : day(t.since)})`])
  }
  return [...byReason].map(([reason, names]) => ({
    who: `${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]} couldn't decide, so ${names.length > 1 ? 'they' : 'it'} held.`,
    reason: reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON - 1).trimEnd()}…` : reason,
    keyRefused: /api[ _-]?key/i.test(reason),
  }))
}

// Shown to the Trade Master on every screen: a run that failed, a Trader that
// couldn't decide (until it decides again), or a budget near its limit.
export function TradeMasterNotice() {
  if (!sessionState.tradeMaster) return ''
  const status = useFetch('/api/admin/status')
  return html`${() => {
    const s = status.data()
    if (!s) return ''
    const notes = []
    if (s.failedSteps.length) {
      const f = s.failedSteps[0]
      notes.push(html`${stepName(f.step)} failed for ${day(f.trading_date)}${s.failedSteps.length > 1 ? ` (and ${s.failedSteps.length - 1} more)` : ''}. ${f.error ?? ''} <a href="/admin/settings" class="font-mono text-brand underline" @click="${navigate('/admin/settings')}">Run it again</a>`)
    }
    for (const n of undecidedNotes(s.couldNotDecide ?? [])) {
      notes.push(html`${n.who} The model said: "${n.reason}" ${n.keyRefused ? 'Replace that provider\'s API key on the server; the Trader decides again at its next run.' : 'It tries again at its next run.'}`)
    }
    if (s.budget.level !== 'ok') {
      notes.push(html`${s.budget.level === 'over' ? 'The month\'s projected spend has reached the budget ceiling, so the Traders who search the web, the weekly Traders and the daily recap are paused.' : 'The month\'s projected spend is over 90% of the budget.'} Projected $${s.budget.projectedUsd.toFixed(2)} of $${s.budget.ceilingUsd.toFixed(2)}. <a href="/admin/costs" class="font-mono text-brand underline" @click="${navigate('/admin/costs')}">See costs</a>`)
    }
    return notes.length ? html`<div class="mb-5 flex flex-col gap-2">${notes.map((n) => Banner(n, { testid: 'trade-master-notice' }))}</div>` : ''
  }}`
}
