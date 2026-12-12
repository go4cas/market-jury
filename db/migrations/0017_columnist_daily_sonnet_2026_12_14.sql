-- The daily recap moves from Claude Haiku 4.5 to Claude Sonnet 5.5 (medium
-- effort, the same model row as the weekly recap): weekly reviews kept
-- finding factual slips in Haiku's recaps. Traders never see the recap, so
-- this ships outside a weekend batch. Only a server still on the old default
-- moves; a fresh database gets Sonnet from ensureColumnistModels().
INSERT OR IGNORE INTO models (provider, model_version, effort, input_micro_per_mtok, cached_input_micro_per_mtok, output_micro_per_mtok, created_at)
SELECT 'anthropic', 'claude-sonnet-5-5', 'medium', 2000000, 200000, 10000000, '2026-12-12T00:00:00Z'
WHERE EXISTS (SELECT 1 FROM settings s JOIN models m ON m.id = s.columnist_daily_model_id
              WHERE s.id = 1 AND m.model_version = 'claude-haiku-4-5');

UPDATE settings SET columnist_daily_model_id =
  (SELECT id FROM models WHERE provider = 'anthropic' AND model_version = 'claude-sonnet-5-5' AND effort = 'medium')
WHERE id = 1 AND columnist_daily_model_id IN (SELECT id FROM models WHERE model_version = 'claude-haiku-4-5');

INSERT INTO platform_changes (effective_on, area, summary, pr_number, created_at)
SELECT '2026-12-14', 'Columnist', 'The Market Columnist writes the daily recap with Claude Sonnet 5.5, the model behind the weekly recap, instead of Claude Haiku 4.5, which kept getting facts wrong. Traders never see the recap, so nothing they are given changes.', 57, '2026-12-12T00:00:00Z'
WHERE EXISTS (SELECT 1 FROM settings WHERE id = 1 AND start_date IS NOT NULL AND start_date < '2026-12-14');
