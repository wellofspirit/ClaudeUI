/**
 * @vitest-environment node
 *
 * Migration v43 — `session_meta.effort`, the reasoning level a session last ran on as ClaudeUI
 * applied it (Antigravity cannot say on a reopen). Additive: a profile at v42 gains the nullable
 * column, every row keeps what it held and reads as before, and a column an earlier run of this
 * version (or a build sharing the file) already added is left alone.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { MIGRATIONS, allSessionMeta, closeDb, runMigrations, type Db } from '../db'
import { LATEST_SCHEMA_VERSION, openRawDb, userVersion } from '../../../test/helpers/migration-db'

beforeEach(() => closeDb())
afterEach(() => closeDb())

function seedAtV42(): Db {
  const db = openRawDb()
  runMigrations(
    db,
    MIGRATIONS.filter((m) => m.version <= 42)
  )
  expect(userVersion(db)).toBe(42)
  const meta = db.prepare(
    'INSERT INTO session_meta (session_id, engine_id, vendor_id, model_id, updated_at) VALUES (?, ?, ?, ?, ?)'
  )
  meta.run('cl1', 'claude', 'anthropic', 'opus', 1)
  meta.run('agy1', 'antigravity', 'google', 'gemini-3-pro', 1)
  return db
}

const columns = (db: Db): string[] =>
  (db.prepare('PRAGMA table_info(session_meta)').all() as Array<{ name: string }>).map(
    (c) => c.name
  )

describe('migration v43 (session_meta.effort)', () => {
  it('adds a nullable effort column to a v42 profile and keeps every row as it read', () => {
    const db = seedAtV42()
    const before = allSessionMeta(db)
    expect(columns(db)).not.toContain('effort')

    runMigrations(db)

    expect(userVersion(db)).toBe(LATEST_SCHEMA_VERSION)
    expect(columns(db)).toContain('effort')
    expect(
      db.prepare('SELECT session_id, effort FROM session_meta ORDER BY session_id').all()
    ).toEqual([
      { session_id: 'agy1', effort: null },
      { session_id: 'cl1', effort: null }
    ])
    expect(allSessionMeta(db)).toEqual(before)
  })

  it('leaves an effort column that already holds a level alone', () => {
    const db = seedAtV42()
    // As if an earlier run of this version (or another build on the file) had added it.
    db.exec('ALTER TABLE session_meta ADD COLUMN effort TEXT')
    db.prepare("UPDATE session_meta SET effort = 'low' WHERE session_id = 'agy1'").run()

    runMigrations(db)

    expect(userVersion(db)).toBe(LATEST_SCHEMA_VERSION)
    expect(allSessionMeta(db).agy1).toEqual({
      engineId: 'antigravity',
      model: { engineId: 'antigravity', vendorId: 'google', modelId: 'gemini-3-pro' },
      effort: 'low'
    })
  })
})
