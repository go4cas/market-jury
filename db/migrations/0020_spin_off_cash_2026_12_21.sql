-- Weekend batch for Mon 21 Dec 2026, second part.
--
-- A Trader holding a company on the day it spins off a new one now gets the
-- new shares' value in cash, at their opening price that morning, instead of
-- nothing (the parent's price drops by what was handed out). The new shares
-- aren't on the stock menu, so cash is the plain way to hand them over; the
-- holding's cost goes down by the cash paid, as a return of what was paid.
-- spin_open_micro is that opening price, fetched by the opening-bell step.
ALTER TABLE corporate_actions ADD COLUMN spin_open_micro INTEGER;

INSERT INTO platform_changes (effective_on, area, summary, pr_number, created_at)
SELECT '2026-12-21', 'Rules', 'If a company a Trader holds spins off a new company, the Trader now gets the new shares'' value in cash at their opening price on the spin-off day. Traders are told this in their instructions, along with how dividends are paid.', 60, '2026-12-19T00:00:00Z'
WHERE EXISTS (SELECT 1 FROM settings WHERE id = 1 AND start_date IS NOT NULL AND start_date < '2026-12-21');
