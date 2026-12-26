-- Weekend batch for Mon 28 Dec 2026 (week-twelve review).
--
-- Flex (FLEX) spins off Axiom Solutions International (AXM, Nasdaq) on Mon
-- 4 Jan 2027: one AXM share per FLEX share, record date 21 Dec 2026 (Nasdaq
-- corporate actions alert ECA2026-947; Flex's 8-K of 11 Dec 2026). Our market
-- data named the new shares "FLEX", the parent's own ticker, which would have
-- paid holders FLEX's own price per share. The Floor Runner now drops a new
-- ticker that equals the parent's and keeps a corrected one, so the bad name
-- can't come back.
UPDATE corporate_actions SET spin_ticker = 'AXM', spin_shares_micro = 1000000, price_factor_micro = NULL, spin_open_micro = NULL
WHERE kind = 'spin_off' AND ex_date = '2027-01-04'
  AND instrument_id = (SELECT id FROM instruments WHERE ticker = 'FLEX')
  AND NOT EXISTS (SELECT 1 FROM cash_ledger l WHERE l.corporate_action_id = corporate_actions.id);

-- Any other spin-off recorded under its parent's own ticker is unknown, not paid.
UPDATE corporate_actions SET spin_ticker = NULL, price_factor_micro = NULL, spin_open_micro = NULL
WHERE kind = 'spin_off'
  AND spin_ticker = (SELECT ticker FROM instruments WHERE id = corporate_actions.instrument_id)
  AND NOT EXISTS (SELECT 1 FROM cash_ledger l WHERE l.corporate_action_id = corporate_actions.id);

-- A spin-off the Opening Bell can't pay on its ex-date (no opening price for
-- the new shares yet, or no real ticker for them) is held: who held the parent
-- that morning and how many shares, paid at a later open once the price is
-- known. Paid once its cash_ledger row exists; rows are kept.
CREATE TABLE spin_off_holds (
  corporate_action_id INTEGER NOT NULL REFERENCES corporate_actions (id),
  trader_id           INTEGER NOT NULL REFERENCES traders (id),
  quantity_micro      INTEGER NOT NULL,  -- parent shares held at the ex-date's open
  held_on             TEXT NOT NULL,     -- the ex-date's trading day (or the open that applied it)
  PRIMARY KEY (corporate_action_id, trader_id)
);

INSERT INTO platform_changes (effective_on, area, summary, pr_number, created_at)
SELECT '2026-12-28', 'Rules', 'Flex''s spin-off of Axiom Solutions (AXM) on 4 Jan, one AXM share per FLEX share, is now recorded correctly; it had been stored under Flex''s own ticker. If a spin-off''s new shares have no opening price on the day, holders are now paid at a later open once there is one, for the shares they held that morning, instead of not at all.', 61, '2026-12-26T00:00:00Z'
WHERE EXISTS (SELECT 1 FROM settings WHERE id = 1 AND start_date IS NOT NULL AND start_date < '2026-12-28');
