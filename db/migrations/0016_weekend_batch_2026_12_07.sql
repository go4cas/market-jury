-- Weekend batch for Mon 7 Dec 2026 (week-nine review). Changes to what the
-- Traders see take effect from that trading day.
--
-- AES and TECH were bought out for cash and left the stock market on 2 Dec
-- (AES taken private by GIP and EQT, Bio-Techne bought by Merck KGaA), so
-- Alpaca has no prices for them since. Nobody holds either; a Trader that
-- did could still sell it.
UPDATE instruments SET on_menu = 0, removed_on = '2026-12-07' WHERE ticker IN ('AES', 'TECH') AND on_menu = 1;

INSERT INTO platform_changes (effective_on, area, summary, pr_number, created_at)
SELECT c.effective_on, c.area, c.summary, c.pr_number, '2026-12-05T00:00:00Z'
FROM (
  SELECT '2026-12-07' AS effective_on, 'Briefing pack' AS area, 'AES and TECH leave the stock menu: both were bought out and stopped trading on 2 Dec, so there are no prices for them.' AS summary, 55 AS pr_number
  UNION ALL SELECT '2026-12-07', 'Prompt', 'When an answer doesn''t match the required format, the retry now tells the Trader what was wrong with each field, instead of only that it didn''t match.', 55
) AS c
WHERE EXISTS (SELECT 1 FROM settings WHERE id = 1 AND start_date IS NOT NULL AND start_date < '2026-12-07');
