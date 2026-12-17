-- migrate: foreign_keys off
-- The Coin Flip: a control Trader that picks at random under the same rules
-- and calls no model, so the AI Traders can be compared with luck. Traders
-- get a third kind, 'control'. SQLite can't change a CHECK in place, so the
-- table is rebuilt (the documented way: new table, copy, drop, rename) with
-- foreign keys off for this migration only; migrate() checks them before it
-- commits. The Coin Flip Traders themselves are added by ensureControls()
-- (jobs/experiment.js), which knows the trading calendar.
CREATE TABLE traders_new (
  id                      INTEGER PRIMARY KEY,
  name                    TEXT NOT NULL UNIQUE,
  kind                    TEXT NOT NULL CHECK (kind IN ('ai', 'benchmark', 'control')),
  model_id                INTEGER REFERENCES models (id),
  cadence                 TEXT NOT NULL CHECK (cadence IN ('daily', 'weekly')),
  colour_slot             INTEGER CHECK (colour_slot BETWEEN 1 AND 12),
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retiring', 'retired')),
  started_on              TEXT,
  retired_on              TEXT,
  origin                  TEXT NOT NULL DEFAULT 'fresh' CHECK (origin IN ('fresh', 'copied')),
  copied_from_trader_id   INTEGER REFERENCES traders (id),
  track_id                INTEGER REFERENCES tracks (id),
  CHECK (kind = 'benchmark' OR model_id IS NOT NULL)
);
INSERT INTO traders_new (id, name, kind, model_id, cadence, colour_slot, status, started_on, retired_on, origin, copied_from_trader_id, track_id)
SELECT id, name, kind, model_id, cadence, colour_slot, status, started_on, retired_on, origin, copied_from_trader_id, track_id FROM traders;
DROP TABLE traders;
ALTER TABLE traders_new RENAME TO traders;
