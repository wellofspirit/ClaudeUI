/**
 * A fake `scripts/build.mjs build:stage -v` for the rebuild specs: a CommonJS
 * script node runs (write it to a temp file). It prints what build.mjs prints
 * and, by `FAKE_BUILD_MODE`:
 *   ok        writes out/build-info.json in the tree and a marked app
 *             (`FAKE_MARKER`) into CLAUDEUI_BUILD_OUT for `FAKE_PLATFORM`;
 *   unmarked  the same app without a marker;
 *   fail      prints a failed stage and exits 3;
 *   hang      writes its pid to ./pid and waits (stubborn: ignores SIGTERM too).
 * With FAKE_INSTALL=1 the run starts with the `bun install` stage, whose nested
 * postinstall prints its own `[i/3]` and `✗ native deps failed` lines (the
 * real thing does, bun streams them); `installfail` fails there (exit 1) and
 * `installhang` hangs there. The built app carries `claude-cli/version.json`
 * holding FAKE_CLI_VERSION (none in mode `nocli`).
 * `FAKE_SAY`, when set, is printed as the last output line: the rebuilder reports
 * a chunk's last line only, so a line mid-chunk may never be anyone's `lastLine`,
 * but the report after the build ends always carries the last one.
 */
export const FAKE_BUILD = String.raw`
const fs = require('fs')
const path = require('path')
const out = process.env.CLAUDEUI_BUILD_OUT
const mode = process.env.FAKE_BUILD_MODE
const say = (s) => process.stdout.write(s + '\n')
const install = process.env.FAKE_INSTALL === '1'
const o = install ? 1 : 0
const N = 4 + o
if (install) {
  say('[1/' + N + '] bun install')
  say('[1/3] electron install')
  say('[2/3] native deps')
  say('  ✗ native deps failed (exit 1)')
  say('[3/3] ensure-cli ‖ ensure-opencode ‖ ensure-pi')
  if (mode === 'installhang') {
    fs.writeFileSync(path.join(process.cwd(), 'pid'), String(process.pid))
    setInterval(() => {}, 1000)
    return
  }
  if (mode === 'installfail') {
    say('  ✗ ensure-cli failed (exit 1)')
    say('  ✗ bun install failed (exit 1)')
    process.exit(1)
  }
}
say('[' + (1 + o) + '/' + N + '] typecheck:node ‖ typecheck:web ‖ electron-vite build')
say('  ✓ typecheck:node (0.1s)')
if (mode === 'hang' || mode === 'stubborn') {
  if (mode === 'stubborn') process.on('SIGTERM', () => say('ignoring SIGTERM'))
  say('[' + (2 + o) + '/' + N + '] stamp build-info')
  fs.writeFileSync(path.join(process.cwd(), 'pid'), String(process.pid))
  setInterval(() => {}, 1000)
  return
}
if (mode === 'fail') {
  say('[' + (2 + o) + '/' + N + '] stamp build-info')
  process.stderr.write('could not write ' + out + '\n')
  say('  ✗ stamp build-info failed (exit 3)')
  process.exit(3)
}
say('[' + (2 + o) + '/' + N + '] stamp build-info')
fs.mkdirSync('out', { recursive: true })
fs.writeFileSync(path.join('out', 'build-info.json'), JSON.stringify({
  schema: 1, kind: 'local', version: process.env.FAKE_VERSION, builtAt: '2026-11-25T00:00:00.000Z',
  git: { describe: null, baseTag: null, ahead: null, commit: 'feedface00112233', dirty: false, branch: 'x' }
}))
say('[' + (3 + o) + '/' + N + '] electron-builder --dir')
const darwin = process.env.FAKE_PLATFORM === 'darwin'
const app = darwin ? path.join(out, 'mac-arm64', 'ClaudeUI.app') : path.join(out, 'win-unpacked')
const res = darwin ? path.join(app, 'Contents', 'Resources') : path.join(app, 'resources')
fs.mkdirSync(res, { recursive: true })
if (darwin) {
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'ClaudeUI'), 'exe')
} else fs.writeFileSync(path.join(app, 'ClaudeUI.exe'), 'exe')
if (mode !== 'unmarked') fs.writeFileSync(path.join(res, 'claudeui-install.json'), process.env.FAKE_MARKER)
if (mode !== 'nocli') {
  fs.mkdirSync(path.join(res, 'claude-cli'), { recursive: true })
  fs.writeFileSync(path.join(res, 'claude-cli', 'version.json'), JSON.stringify({ version: process.env.FAKE_CLI_VERSION }))
  // Mode 'nobin': version.json without the binary (a half-written ensure-cli).
  if (mode !== 'nobin') fs.writeFileSync(path.join(res, 'claude-cli', darwin ? 'bun-claude' : 'bun-claude.exe'), 'bin')
}
say('[' + (4 + o) + '/' + N + '] stamp install-marker')
say('build:stage ✓ (' + N + ' stages, 0.1s)')
if (process.env.FAKE_SAY) say(process.env.FAKE_SAY)
`
