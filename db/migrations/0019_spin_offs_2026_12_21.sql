-- migrate: foreign_keys off
-- Weekend batch for Mon 21 Dec 2026 (week-eleven review).
--
-- Spin-offs. When a company hands its shareholders shares of a new company
-- (Corteva spun off its seed business as Vylor on 1 Oct, one VYLR share per
-- CTVA share), the parent's price drops by what was handed out. That is not a
-- loss for a holder, but without a record the briefing pack showed CTVA down
-- about 85% over three months. A 'spin_off' row names the new ticker, how many
-- new shares come with each old one (spin_shares_micro, 1:1 = 1000000), and
-- the factor that puts the parent's earlier prices in today's terms
-- (price_factor_micro, 0.14 = 140000). The Floor Runner works the factor out
-- from the two closes around the ex-date; until it has, the pack shows no
-- change across the spin-off rather than a false crash.
--
-- SQLite can't change a CHECK in place, so the table is rebuilt (new table,
-- copy, drop, rename) with foreign keys off; ids are kept, so cash_ledger's
-- links stay right, and migrate() checks them before it commits.
CREATE TABLE corporate_actions_new (
  id                     INTEGER PRIMARY KEY,
  instrument_id          INTEGER NOT NULL REFERENCES instruments (id),
  kind                   TEXT NOT NULL CHECK (kind IN ('split', 'dividend', 'spin_off')),
  ex_date                TEXT NOT NULL,
  pay_date               TEXT,
  split_from             INTEGER,                    -- a 4-for-1 split: from 1, to 4
  split_to               INTEGER,
  cash_per_share_micro   INTEGER,
  spin_ticker            TEXT,                       -- the new company's ticker
  spin_shares_micro      INTEGER,                    -- new shares per old share
  price_factor_micro     INTEGER,                    -- earlier prices x this / 1000000; NULL until known
  UNIQUE (instrument_id, kind, ex_date)
);
INSERT INTO corporate_actions_new (id, instrument_id, kind, ex_date, pay_date, split_from, split_to, cash_per_share_micro)
SELECT id, instrument_id, kind, ex_date, pay_date, split_from, split_to, cash_per_share_micro FROM corporate_actions;
DROP TABLE corporate_actions;
ALTER TABLE corporate_actions_new RENAME TO corporate_actions;

-- Corteva's spin-off happened before the Floor Runner asked for spin-offs.
INSERT INTO corporate_actions (instrument_id, kind, ex_date, pay_date, spin_ticker, spin_shares_micro)
SELECT id, 'spin_off', '2026-10-01', '2026-10-01', 'VYLR', 1000000 FROM instruments WHERE ticker = 'CTVA'
ON CONFLICT (instrument_id, kind, ex_date) DO NOTHING;

INSERT INTO platform_changes (effective_on, area, summary, pr_number, created_at)
SELECT '2026-12-21', 'Briefing pack', 'Price changes now allow for spin-offs, as they already did for stock splits. CTVA (Corteva) looked about 85% down over three months because it handed its shareholders shares of its seed business, Vylor, on 1 Oct; its changes now compare like with like.', 59, '2026-12-19T00:00:00Z'
WHERE EXISTS (SELECT 1 FROM settings WHERE id = 1 AND start_date IS NOT NULL AND start_date < '2026-12-21');
