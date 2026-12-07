/** @vitest-environment node */
import { expect, it } from 'vitest'
import {
  getDispatchTarget,
  insertDispatchTarget,
  MIGRATIONS,
  runMigrations,
  type DispatchTargetRow
} from '../db'
import { openRawDb, userVersion, LATEST_SCHEMA_VERSION } from '../../../test/helpers/migration-db'

it('v45 preserves existing rows; fixed target names round-trip, unknown never reads as an empty set', () => {
  const db = openRawDb()
  try {
    runMigrations(
      db,
      MIGRATIONS.filter((m) => m.version < 45)
    )
    db.exec(
      `INSERT INTO dispatch_target (id,engine,harness_ref,parent_session_id,parent_engine,cwd,model,launch_mode,state,created_at,last_active_at) VALUES ('s-000001','pi','pi-1','parent','claude','/work','m','plan','idle',1,2)`
    )
    const before = getDispatchTarget('s-000001', db)
    runMigrations(db)
    // Replay the actual step, not merely the user_version guard around runMigrations.
    MIGRATIONS.find((m) => m.version === 45)!.up(db)
    expect(userVersion(db)).toBe(LATEST_SCHEMA_VERSION)
    expect(getDispatchTarget('s-000001', db)).toEqual(before)
    const row: DispatchTargetRow = {
      ...before!,
      id: 's-000002',
      engine: 'antigravity',
      harnessRef: 'agy-1',
      agyMcpNames: ['a-b', 'foo.bar']
    }
    expect(insertDispatchTarget(row, db)).toBe(true)
    expect(getDispatchTarget(row.id, db)).toEqual(row)
    for (const corrupt of [null, '{"foo":1}', '[7]', '["a/b"]', 'not json']) {
      db.prepare('UPDATE dispatch_target SET agy_mcp_names=? WHERE id=?').run(corrupt, row.id)
      expect(getDispatchTarget(row.id, db)?.agyMcpNames).toBeUndefined()
    }
    db.prepare("UPDATE dispatch_target SET agy_mcp_names='[]' WHERE id=?").run(row.id)
    expect(getDispatchTarget(row.id, db)?.agyMcpNames).toEqual([])
  } finally {
    db.close()
  }
})
