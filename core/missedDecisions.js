// Traders who couldn't decide: their model call failed on every attempt (an
// expired API key, a provider outage), so they held that evening. The step
// still succeeds, since the other Traders decided, so these are read from the
// runs themselves: a real run for a pack, its last attempt failed, and no
// decision that day.

/** @typedef {import('bun:sqlite').Database} Database */

/**
 * Every evening in a period on which a Trader couldn't decide, oldest first.
 * @param {Database} db
 * @param {{ from: string, to: string }} period trading dates, inclusive
 * @returns {Array<{ traderId: number, trader: string, date: string, error: string | null }>}
 */
export function missedDecisions(db, { from, to }) {
  return /** @type {any} */ (db.query(`
    SELECT t.id AS traderId, t.name AS trader, p.trading_date AS date, r.error
    FROM runs r JOIN briefing_packs p ON p.id = r.pack_id JOIN traders t ON t.id = r.trader_id
    WHERE r.kind = 'trader' AND r.dry_run = 0 AND p.trading_date BETWEEN ?1 AND ?2
      AND r.id = (SELECT MAX(x.id) FROM runs x WHERE x.trader_id = r.trader_id AND x.pack_id = r.pack_id AND x.dry_run = 0)
      AND r.status = 'failed'
      AND NOT EXISTS (SELECT 1 FROM decisions d JOIN runs y ON y.id = d.run_id WHERE d.trader_id = t.id AND d.trading_date = p.trading_date AND y.dry_run = 0)
    ORDER BY p.trading_date, t.id`).all(from, to))
}

/**
 * Active Traders whose latest evening went undecided, with the evenings missed
 * since they last decided. A Trader drops off once it decides again.
 * @param {Database} db
 * @returns {Array<{ traderId: number, trader: string, since: string, evenings: number, error: string | null }>}
 */
export function stillUndecided(db) {
  const lastDecided = db.prepare(`SELECT MAX(d.trading_date) AS d FROM decisions d JOIN runs r ON r.id = d.run_id WHERE d.trader_id = ? AND r.dry_run = 0`)
  const active = new Set(db.query("SELECT id FROM traders WHERE kind = 'ai' AND status = 'active'").values().map(([id]) => Number(id)))
  /** @type {Map<number, { traderId: number, trader: string, since: string, evenings: number, error: string | null }>} */
  const out = new Map()
  for (const m of missedDecisions(db, { from: '0000-00-00', to: '9999-12-31' })) {
    if (!active.has(m.traderId)) continue
    const last = /** @type {{ d: string | null }} */ (lastDecided.get(m.traderId)).d
    if (last && last >= m.date) continue
    const seen = out.get(m.traderId)
    if (seen) Object.assign(seen, { evenings: seen.evenings + 1, error: m.error })
    else out.set(m.traderId, { traderId: m.traderId, trader: m.trader, since: m.date, evenings: 1, error: m.error })
  }
  return [...out.values()]
}
