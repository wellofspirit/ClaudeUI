/**
 * `agy conversations clean` output, byte for byte from the S6 probe captures (agy 1.5.22, an
 * isolated data folder), plus synthetic variants for what the probes could not show. The ids are
 * the probes' own throwaway conversations. Not a spec: shared by the runner and delete specs.
 */

/** Root `d70772f8…` with its one subagent `a8075414…` (caps 137/138/144). */
export const ROOT = 'd70772f8-5e7b-4425-9280-6b25f15e1585'
export const CHILD = 'a8075414-9925-4b31-b037-d493c6a8dbbd'
/** A `session/new`-only seed conversation, no subagent (caps 133/135/146). */
export const SEED = 'a02c8cd4-878e-4e2c-ad5f-f600ab4bbf77'
/** The made-up id P-D6 asked for (cap 142). */
export const UNKNOWN = '11111111-1111-4111-8111-111111111111'

const text = (lines: string[]): string => lines.join('\n') + '\n'

/** Cap 138, "P-D2 dry-run <root>". */
export const DRY_RUN_ROOT_WITH_CHILD = text([
  'Matched 1 main conversation(s) and 1 subagent(s) to delete (1.2 MB on disk):',
  '  ID                                       SIZE      MODIFIED    ROLE      TITLE',
  '  d70772f8-5e7b-4425-9280-6b25f15e1585     608.0 KB  2026-12-03  main      Delegating Task To Subagent (1.2 MB with subagents)',
  '  └─ a8075414-9925-4b31-b037-d493c6a8dbbd  672.0 KB  2026-12-03  subagent  (untitled)',
  '',
  'Dry run only; no changes made.'
])

/** Cap 144, "P-D3 clean --yes <root>". */
export const DELETED_ROOT_WITH_CHILD = text([
  'Matched 1 main conversation(s) and 1 subagent(s) to delete (1.2 MB on disk):',
  '  ID                                       SIZE      MODIFIED    ROLE      TITLE',
  '  d70772f8-5e7b-4425-9280-6b25f15e1585     608.0 KB  2026-12-03  main      Delegating Task To Subagent (1.2 MB with subagents)',
  '  └─ a8075414-9925-4b31-b037-d493c6a8dbbd  672.0 KB  2026-12-03  subagent  (untitled)',
  'Deleted 2 conversation(s), reclaimed 1.2 MB.'
])

/** Cap 135, "P-D1c HOME dry-run (seed id)". */
export const DRY_RUN_SEED = text([
  'Matched 1 conversation(s) to delete (416.0 KB on disk):',
  '  ID                                    SIZE      MODIFIED    ROLE  TITLE',
  '  a02c8cd4-878e-4e2c-ad5f-f600ab4bbf77  416.0 KB  2026-12-03  main  (untitled)',
  '',
  'Dry run only; no changes made.'
])

/** Cap 146, "clean --yes <seed>" (the same shape in caps 141, 155, 161). */
export const DELETED_SEED = text([
  'Matched 1 conversation(s) to delete (416.0 KB on disk):',
  '  ID                                    SIZE      MODIFIED    ROLE  TITLE',
  '  a02c8cd4-878e-4e2c-ad5f-f600ab4bbf77  416.0 KB  2026-12-03  main  (untitled)',
  'Deleted 1 conversation(s), reclaimed 416.0 KB.'
])

/** Cap 142, P-D6a: stderr for an unknown full uuid with `--yes` (exit 1, stdout empty). */
export const notFoundStderr = (id: string): string => `Error: conversation "${id}" not found\n`

/** Cap 142, P-D6b: an existing id without `--yes`, stdin `/dev/null` (exit 1). */
export const NO_YES_STDOUT = text([
  'Matched 1 conversation(s) to delete (416.0 KB on disk):',
  '  ID                                    SIZE      MODIFIED    ROLE  TITLE',
  '  a02c8cd4-878e-4e2c-ad5f-f600ab4bbf77  416.0 KB  2026-12-03  main  (untitled)'
])
export const NO_YES_STDERR =
  'Error: refusing to delete in non-interactive mode without --yes (or pass --dry-run to preview)\n'

/** Cap 138, P-D5: an ambiguous prefix (exit 1). */
export const AMBIGUOUS_STDERR = 'Error: "a" matches 2 conversations; use a longer prefix\n'

// ── Synthetic (shapes the probes could not produce) ──────────────────────────────────────────

const COLUMNS = '  ID                                       SIZE      MODIFIED    ROLE      TITLE'
const mainRow = (id: string, title = 'Some Title (1.2 MB with subagents)'): string =>
  `  ${id}     608.0 KB  2026-12-03  main      ${title}`
const childRow = (id: string, prefix = '  └─ '): string =>
  `${prefix}${id}  672.0 KB  2026-12-03  subagent  (untitled)`

/**
 * A root's table with `children` (one level, `├─` for all but the last as a tree prints them),
 * as a dry run or a delete. `header` overrides agy's subagent count; `title` the root's title.
 */
export function rootTable(
  root: string,
  children: readonly string[],
  opts: {
    mode?: 'dry-run' | 'yes'
    header?: number
    deleted?: number
    title?: string
    extraRows?: readonly string[]
  } = {}
): string {
  const n = opts.header ?? children.length
  const header =
    n === 0 && children.length === 0
      ? 'Matched 1 conversation(s) to delete (1.2 MB on disk):'
      : `Matched 1 main conversation(s) and ${n} subagent(s) to delete (1.2 MB on disk):`
  const rows = children.map((c, i) => childRow(c, i === children.length - 1 ? '  └─ ' : '  ├─ '))
  const footer =
    opts.mode === 'yes'
      ? [`Deleted ${opts.deleted ?? 1 + children.length} conversation(s), reclaimed 1.2 MB.`]
      : ['', 'Dry run only; no changes made.']
  return text([
    header,
    COLUMNS,
    mainRow(root, opts.title),
    ...rows,
    ...(opts.extraRows ?? []),
    ...footer
  ])
}

export { childRow, mainRow }
