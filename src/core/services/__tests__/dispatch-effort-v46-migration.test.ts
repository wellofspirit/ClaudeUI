/** @vitest-environment node */
import { expect, it } from 'vitest'
import { getDispatchTarget, insertDispatchTarget, MIGRATIONS, runMigrations } from '../db'
import { openRawDb, userVersion, LATEST_SCHEMA_VERSION } from '../../../test/helpers/migration-db'

it('v46 adds the asked-for effort (ADR-116) and keeps existing rows as they were', () => {
  const db = openRawDb()
  try {
    runMigrations(
      db,
      MIGRATIONS.filter((m) => m.version < 46)
    )
    db.exec(
      `INSERT INTO dispatch_target (id,engine,harness_ref,parent_session_id,parent_engine,cwd,model,launch_mode,state,created_at,last_active_at) VALUES ('s-000001','pi','pi-1','parent','claude','/work','m','plan','idle',1,2)`
    )
    const before = getDispatchTarget('s-000001', db)
    runMigrations(db)
    // Replay the step itself: it must be a no-op on a table that already has the column.
    MIGRATIONS.find((m) => m.version === 46)!.up(db)
    expect(userVersion(db)).toBe(LATEST_SCHEMA_VERSION)
    // An existing target asked for no effort: it keeps following the starting default.
    expect(getDispatchTarget('s-000001', db)).toEqual(before)
    expect(before).not.toHaveProperty('effort')
    expect(
      insertDispatchTarget({ ...before!, id: 's-000002', harnessRef: 'pi-2', effort: 'xhigh' }, db)
    ).toBe(true)
    expect(getDispatchTarget('s-000002', db)?.effort).toBe('xhigh')
  } finally {
    db.close()
  }
})
