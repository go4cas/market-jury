import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { openDb, migrate } from '../db/index.js'

describe('migrations', () => {
  test('apply on an empty database and record themselves', () => {
    const db = openDb(':memory:')
    const applied = migrate(db)
    expect(applied).toContain('0001_initial.sql')
    const recorded = db.query('SELECT name FROM schema_migrations').values().flat()
    expect(recorded).toEqual(applied)
  })

  test('running again applies nothing', () => {
    const db = openDb(':memory:')
    migrate(db)
    expect(migrate(db)).toEqual([])
  })

  test('create every table in the data model', () => {
    const db = openDb(':memory:')
    migrate(db)
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").values().flat()
    for (const table of [
      'instruments', 'trading_days', 'daily_bars', 'news_items', 'news_tickers', 'corporate_actions',
      'briefing_packs', 'models', 'traders', 'rule_sets', 'runs', 'decisions', 'orders', 'fills',
      'positions', 'cash_ledger', 'snapshots', 'metrics', 'badges', 'columnist_posts', 'step_runs',
      'settings', 'trade_master', 'sessions',
    ]) {
      expect(tables).toContain(table)
    }
  })

  test('start with one settings row: setup state, $1,000 cash, $25 ceiling, Gallery off', () => {
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query('SELECT experiment_state, starting_cash_micro, budget_ceiling_micro, gallery_enabled FROM settings').all()).toEqual([
      { experiment_state: 'setup', starting_cash_micro: 1_000_000_000, budget_ceiling_micro: 25_000_000, gallery_enabled: 0 },
    ])
  })

  test('enforce foreign keys', () => {
    const db = openDb(':memory:')
    migrate(db)
    expect(() => db.run("INSERT INTO rule_sets (trader_id, rules, effective_from) VALUES (999, '{}', '2026-10-01')")).toThrow()
  })

  test('an AI Trader must have a model; The Index need not', () => {
    const db = openDb(':memory:')
    migrate(db)
    expect(() => db.run("INSERT INTO traders (name, kind, cadence) VALUES ('Claude daily', 'ai', 'daily')")).toThrow()
    db.run("INSERT INTO traders (name, kind, cadence) VALUES ('The Index', 'benchmark', 'daily')")
  })

  test('the 19 Oct weekend batch takes PSKY and WBD off the menu and logs its changes, only for an experiment already running', () => {
    const batch = readFileSync(new URL('../db/migrations/0009_weekend_batch_2026_10_19.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    // A fresh install (no start date) gets nothing from it.
    expect(db.query('SELECT COUNT(*) AS n FROM platform_changes').get()).toEqual({ n: 0 })
    // The live experiment, started 5 Oct with PSKY on the menu: replay the batch against it.
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run("INSERT INTO instruments (ticker, name, added_on) VALUES ('PSKY', 'Paramount Skydance', '2026-10-01'), ('AAPL', 'Apple', '2026-10-01')")
    db.run(batch)
    expect(db.query('SELECT ticker, on_menu, removed_on FROM instruments ORDER BY ticker').all()).toEqual([
      { ticker: 'AAPL', on_menu: 1, removed_on: null },
      { ticker: 'PSKY', on_menu: 0, removed_on: '2026-10-19' },
    ])
    expect(db.query("SELECT COUNT(*) AS n FROM platform_changes WHERE effective_on = '2026-10-19'").get()).toEqual({ n: 5 })
  })

  test('the 26 Oct weekend batch logs its changes only for an experiment already running', () => {
    const batch = readFileSync(new URL('../db/migrations/0011_weekend_batch_2026_10_26.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query("SELECT COUNT(*) AS n FROM platform_changes WHERE effective_on = '2026-10-26'").get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run(batch)
    expect(db.query("SELECT area, pr_number FROM platform_changes WHERE effective_on = '2026-10-26'").all()).toEqual([{ area: 'Briefing pack', pr_number: 44 }, { area: 'Briefing pack', pr_number: 44 }, { area: 'Prompt', pr_number: 44 }])
  })

  test('the 2 Nov weekend batch logs its headline change only for an experiment already running', () => {
    const batch = readFileSync(new URL('../db/migrations/0012_weekend_batch_2026_11_02.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query("SELECT COUNT(*) AS n FROM platform_changes WHERE pr_number = 50").get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run(batch)
    expect(db.query("SELECT effective_on, area FROM platform_changes WHERE pr_number = 50").all()).toEqual([{ effective_on: '2026-11-02', area: 'Briefing pack' }])
  })

  test('the narrower placeholder check logs its change only for an experiment already running', () => {
    const batch = readFileSync(new URL('../db/migrations/0015_placeholder_check_2026_11_23.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query('SELECT COUNT(*) AS n FROM platform_changes WHERE pr_number = 53').get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run(batch)
    expect(db.query('SELECT effective_on, area FROM platform_changes WHERE pr_number = 53').all()).toEqual([{ effective_on: '2026-11-23', area: 'Rules' }])
  })

  test('the 9 Nov weekend batch takes KVUE off the menu and logs its changes, only for an experiment already running', () => {
    const batch = readFileSync(new URL('../db/migrations/0013_weekend_batch_2026_11_09.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query("SELECT COUNT(*) AS n FROM platform_changes WHERE effective_on = '2026-11-09'").get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run("INSERT INTO instruments (ticker, name, added_on) VALUES ('KVUE', 'Kenvue', '2026-10-01'), ('AAPL', 'Apple', '2026-10-01')")
    db.run(batch)
    expect(db.query('SELECT ticker, on_menu, removed_on FROM instruments ORDER BY ticker').all()).toEqual([
      { ticker: 'AAPL', on_menu: 1, removed_on: null },
      { ticker: 'KVUE', on_menu: 0, removed_on: '2026-11-09' },
    ])
    expect(db.query("SELECT area FROM platform_changes WHERE effective_on = '2026-11-09'").all()).toEqual([{ area: 'Tracks' }, { area: 'Briefing pack' }])
  })

  test('the 16 Nov weekend batch logs its changes only for an experiment already running', () => {
    const batch = readFileSync(new URL('../db/migrations/0014_weekend_batch_2026_11_16.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query("SELECT COUNT(*) AS n FROM platform_changes WHERE effective_on = '2026-11-16'").get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run(batch)
    expect(db.query("SELECT area, pr_number FROM platform_changes WHERE effective_on = '2026-11-16'").all()).toEqual([{ area: 'Prompt', pr_number: 52 }, { area: 'Tracks', pr_number: 52 }])
  })

  test('the 7 Dec weekend batch takes AES and TECH off the menu and logs its changes, only for an experiment already running', () => {
    const batch = readFileSync(new URL('../db/migrations/0016_weekend_batch_2026_12_07.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query("SELECT COUNT(*) AS n FROM platform_changes WHERE effective_on = '2026-12-07'").get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run("INSERT INTO instruments (ticker, name, added_on) VALUES ('AES', 'AES Corporation', '2026-10-01'), ('TECH', 'Bio-Techne', '2026-10-01'), ('AAPL', 'Apple', '2026-10-01')")
    db.run(batch)
    expect(db.query('SELECT ticker, on_menu, removed_on FROM instruments ORDER BY ticker').all()).toEqual([
      { ticker: 'AAPL', on_menu: 1, removed_on: null },
      { ticker: 'AES', on_menu: 0, removed_on: '2026-12-07' },
      { ticker: 'TECH', on_menu: 0, removed_on: '2026-12-07' },
    ])
    expect(db.query("SELECT area FROM platform_changes WHERE effective_on = '2026-12-07'").all()).toEqual([{ area: 'Briefing pack' }, { area: 'Prompt' }])
  })
  test('the daily recap moves from Haiku to Sonnet, only on a server still on Haiku, and logs it for an experiment already running', () => {
    const change = readFileSync(new URL('../db/migrations/0017_columnist_daily_sonnet_2026_12_14.sql', import.meta.url), 'utf8')
    const db = openDb(':memory:')
    migrate(db)
    const daily = () => db.query('SELECT m.model_version, m.effort FROM settings s JOIN models m ON m.id = s.columnist_daily_model_id WHERE s.id = 1').get()
    db.run(change)
    expect(daily()).toBeNull()
    expect(db.query('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
    expect(db.query('SELECT COUNT(*) AS n FROM platform_changes WHERE pr_number = 57').get()).toEqual({ n: 0 })
    db.run("INSERT INTO models (provider, model_version, effort, input_micro_per_mtok, cached_input_micro_per_mtok, output_micro_per_mtok, created_at) VALUES ('anthropic', 'claude-haiku-4-5', 'default', 1000000, 100000, 5000000, '2026-10-01T00:00:00Z')")
    db.run("UPDATE settings SET start_date = '2026-10-05', columnist_daily_model_id = (SELECT id FROM models WHERE model_version = 'claude-haiku-4-5') WHERE id = 1")
    db.run(change)
    expect(daily()).toEqual({ model_version: 'claude-sonnet-5-5', effort: 'medium' })
    expect(db.query('SELECT effective_on, area FROM platform_changes WHERE pr_number = 57').all()).toEqual([{ effective_on: '2026-12-14', area: 'Columnist' }])
  })

  test('the 21 Dec weekend batch lets corporate actions record spin-offs, records Corteva\'s, and logs it for an experiment already running', () => {
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query('SELECT COUNT(*) AS n FROM platform_changes WHERE pr_number = 59').get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run("INSERT INTO instruments (ticker, name, added_on) VALUES ('CTVA', 'Corteva', '2026-09-30'), ('SNDK', 'Sandisk', '2026-09-30')")
    db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, split_from, split_to) SELECT id, 'split', '2026-11-20', 8, 1 FROM instruments WHERE ticker = 'SNDK'")
    const splitRow = "SELECT id, instrument_id, ex_date, split_from, split_to FROM corporate_actions WHERE kind = 'split'"
    const split = db.query(splitRow).get()
    db.run("DELETE FROM schema_migrations WHERE name = '0019_spin_offs_2026_12_21.sql'")
    expect(migrate(db)).toEqual(['0019_spin_offs_2026_12_21.sql'])
    expect(db.query(splitRow).get()).toEqual(split)
    expect(db.query("SELECT i.ticker, c.ex_date, c.spin_ticker, c.spin_shares_micro, c.price_factor_micro FROM corporate_actions c JOIN instruments i ON i.id = c.instrument_id WHERE c.kind = 'spin_off'").all())
      .toEqual([{ ticker: 'CTVA', ex_date: '2026-10-01', spin_ticker: 'VYLR', spin_shares_micro: 1_000_000, price_factor_micro: null }])
    expect(db.query('SELECT effective_on, area FROM platform_changes WHERE pr_number = 59').all()).toEqual([{ effective_on: '2026-12-21', area: 'Briefing pack' }])
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
  })

  test('the spin-off cash rule adds the opening-price column and logs it for an experiment already running', () => {
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query("SELECT COUNT(*) AS n FROM pragma_table_info('corporate_actions') WHERE name = 'spin_open_micro'").get()).toEqual({ n: 1 })
    expect(db.query('SELECT COUNT(*) AS n FROM platform_changes WHERE pr_number = 60').get()).toEqual({ n: 0 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run(readFileSync(new URL('../db/migrations/0020_spin_off_cash_2026_12_21.sql', import.meta.url), 'utf8').replace(/^ALTER TABLE.*$/m, ''))
    expect(db.query('SELECT effective_on, area FROM platform_changes WHERE pr_number = 60').all()).toEqual([{ effective_on: '2026-12-21', area: 'Rules' }])
  })

  test('the 28 Dec weekend batch corrects Flex\'s spin-off to Axiom (AXM), adds spin-off holds, and logs it for an experiment already running', () => {
    const db = openDb(':memory:')
    migrate(db)
    expect(db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'spin_off_holds'").get()).toEqual({ n: 1 })
    db.run("UPDATE settings SET start_date = '2026-10-05' WHERE id = 1")
    db.run("INSERT INTO instruments (ticker, name, added_on) VALUES ('FLEX', 'Flex Ltd.', '2026-09-30'), ('XYZ', 'Example', '2026-09-30')")
    db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, pay_date, spin_ticker, spin_shares_micro) SELECT id, 'spin_off', '2027-01-04', '2027-01-04', 'FLEX', 1000000 FROM instruments WHERE ticker = 'FLEX'")
    db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, spin_ticker, spin_shares_micro, spin_open_micro) SELECT id, 'spin_off', '2027-02-01', 'XYZ', 1000000, 5 FROM instruments WHERE ticker = 'XYZ'")
    db.run("DROP TABLE spin_off_holds")
    db.run("DELETE FROM schema_migrations WHERE name = '0021_flex_spin_off_2026_12_28.sql'")
    expect(migrate(db)).toEqual(['0021_flex_spin_off_2026_12_28.sql'])
    expect(db.query("SELECT i.ticker, c.spin_ticker, c.spin_shares_micro, c.price_factor_micro, c.spin_open_micro FROM corporate_actions c JOIN instruments i ON i.id = c.instrument_id WHERE c.kind = 'spin_off' ORDER BY i.ticker").all()).toEqual([
      { ticker: 'FLEX', spin_ticker: 'AXM', spin_shares_micro: 1_000_000, price_factor_micro: null, spin_open_micro: null },
      { ticker: 'XYZ', spin_ticker: null, spin_shares_micro: 1_000_000, price_factor_micro: null, spin_open_micro: null },
    ])
    expect(db.query('SELECT effective_on, area FROM platform_changes WHERE pr_number = 61').all()).toEqual([{ effective_on: '2026-12-28', area: 'Rules' }])
  })

  test('the 4 Jan fix locks Flex\'s spin-off ticker to AXM, which the feed had replaced with the when-issued AXMVV', () => {
    const db = openDb(':memory:')
    migrate(db)
    db.run("INSERT INTO instruments (ticker, name, added_on) VALUES ('FLEX', 'Flex Ltd.', '2026-09-30')")
    db.run("INSERT INTO corporate_actions (instrument_id, kind, ex_date, pay_date, spin_ticker, spin_shares_micro) SELECT id, 'spin_off', '2027-01-04', '2027-01-04', 'AXMVV', 1000000 FROM instruments WHERE ticker = 'FLEX'")
    db.run("DELETE FROM schema_migrations WHERE name = '0022_lock_flex_spin_ticker_2027_01_04.sql'")
    db.run('ALTER TABLE corporate_actions DROP COLUMN spin_ticker_locked')
    expect(migrate(db)).toEqual(['0022_lock_flex_spin_ticker_2027_01_04.sql'])
    expect(db.query("SELECT spin_ticker, spin_ticker_locked, spin_shares_micro, price_factor_micro FROM corporate_actions WHERE kind = 'spin_off'").get())
      .toEqual({ spin_ticker: 'AXM', spin_ticker_locked: 1, spin_shares_micro: 1_000_000, price_factor_micro: null })
  })
})
