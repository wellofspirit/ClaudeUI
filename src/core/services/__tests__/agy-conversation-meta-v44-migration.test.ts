/** @vitest-environment node */
import { expect, it } from 'vitest'
import { MIGRATIONS, runMigrations, getAgyConversationMeta, unionAgyMcpNames } from '../db'
import { openRawDb, userVersion, LATEST_SCHEMA_VERSION } from '../../../test/helpers/migration-db'

it('v44 adds conversation metadata to v43 without changing routing rows or inventing old usage', () => {
  const db = openRawDb()
  try {
    runMigrations(
      db,
      MIGRATIONS.filter((m) => m.version <= 43)
    )
    expect(userVersion(db)).toBe(43)
    db.exec(
      "INSERT INTO session_meta (session_id, engine_id, effort, updated_at) VALUES ('old','antigravity','low',1)"
    )
    const routing = db.prepare('SELECT * FROM session_meta').all()
    runMigrations(db)
    expect(userVersion(db)).toBe(LATEST_SCHEMA_VERSION)
    expect(db.prepare('SELECT * FROM session_meta').all()).toEqual(routing)
    expect(getAgyConversationMeta('old', db)).toBeUndefined()
    unionAgyMcpNames('c', ['server'], db)
    // A sharing build already created/populated the table: additive, never drop/recreate it.
    db.pragma('user_version = 43')
    runMigrations(db)
    expect(getAgyConversationMeta('c', db)).toEqual({
      mcpNames: ['server'],
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0 }
    })
  } finally {
    db.close()
  }
})
