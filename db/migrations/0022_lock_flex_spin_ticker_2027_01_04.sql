-- Flex's spin-off again (see 0021). After 0021 set the new shares' ticker to
-- AXM, the market data feed began naming them AXMVV, their when-issued ticker
-- (traded from 28 Dec until regular trading starts). The nightly refetch took
-- that as a revision and replaced AXM. On 4 Jan the symbol becomes AXM (Nasdaq
-- alert ECA2026-947), so prices for that day are under AXM.
--
-- A ticker corrected by hand is now locked: the refetch leaves it alone.
-- No change-log row: the Traders' change log (row 23) already says AXM.
ALTER TABLE corporate_actions ADD COLUMN spin_ticker_locked INTEGER NOT NULL DEFAULT 0;

UPDATE corporate_actions SET spin_ticker = 'AXM', spin_ticker_locked = 1, spin_shares_micro = 1000000, price_factor_micro = NULL, spin_open_micro = NULL
WHERE kind = 'spin_off' AND ex_date = '2027-01-04'
  AND instrument_id = (SELECT id FROM instruments WHERE ticker = 'FLEX')
  AND NOT EXISTS (SELECT 1 FROM cash_ledger l WHERE l.corporate_action_id = corporate_actions.id);
