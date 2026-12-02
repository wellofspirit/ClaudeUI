/**
 * Fake ClaudeUI installs for the relaunch tests: a marker-bearing `.app`
 * layout under a temp root whose "executable" is a copy of `/bin/bash`, so a
 * running fake shows up as a process whose executable is under the install
 * (what the helper looks for). Its launch runs `fake.sh`, which records the
 * launch and, when healthy, writes a health record after a short delay.
 *
 * A fake that a test LAUNCHES must be made with `sign: true`: on macOS the
 * finished bundle then gets a minimal Info.plist and an ad-hoc signature. The
 * copied `/bin/bash` keeps Apple's signature, which expects a sealed bundle
 * (`codesign --verify`: "code has no resources but signature indicates they
 * must be present"). Files a process under a GUI app creates carry
 * `com.apple.provenance` (an agent run from the ClaudeUI desktop app, for one),
 * and Gatekeeper checks such a bundle when its executable runs: the broken
 * signature read as "“ClaudeUI” is damaged and can't be opened", a dialog on the
 * user's screen, and the launch never happened. CI runners create no
 * provenance, so it only showed locally. The Info.plist lets codesign take a
 * staged copy whose folder name does not end in `.app`. Nothing writes into a
 * fake bundle after it is made, so the seal holds. Unsigned is the default:
 * the service tests read a missing `_CodeSignature` as a build never signed.
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { INSTALL_MARKER_PRODUCT } from '../../../../shared/install-marker'

export type FakeMode = 'healthy' | 'silent'

const FAKE_SH = `#!/bin/bash
app=$1
v=$(cat "$app/Contents/Resources/version.txt")
mode=$(cat "$app/Contents/Resources/mode.txt")
echo "$v $$" >> "$FAKE_LAUNCHES"
if [ "$mode" = healthy ]; then
  sleep 1.2
  mkdir -p "$FAKE_STATE/health"
  f="$FAKE_STATE/health/$FAKE_KEY.json"
  printf '{"version":"%s","buildId":"b","pid":%s,"at":%s}' "$v" "$$" "$(( $(date +%s) * 1000 ))" > "$f.tmp"
  mv -f "$f.tmp" "$f"
fi
sleep 20
true
`

export function makeFakeApp(
  dir: string,
  version: string,
  mode: FakeMode,
  /**
   * `markerVersion`: the version the install marker carries (default `version`; null: none).
   * `buildId`: the marker's build id (none by default).
   * `sign`: sign it ad hoc on macOS, for a fake a test launches (see the file header).
   */
  opts: { marker?: boolean; markerVersion?: string | null; buildId?: string; sign?: boolean } = {}
): string {
  const res = path.join(dir, 'Contents', 'Resources')
  fs.mkdirSync(path.join(dir, 'Contents', 'MacOS'), { recursive: true })
  fs.mkdirSync(res, { recursive: true })
  fs.copyFileSync('/bin/bash', path.join(dir, 'Contents', 'MacOS', 'ClaudeUI'))
  fs.chmodSync(path.join(dir, 'Contents', 'MacOS', 'ClaudeUI'), 0o755)
  fs.writeFileSync(path.join(res, 'fake.sh'), FAKE_SH)
  fs.writeFileSync(path.join(res, 'version.txt'), version)
  fs.writeFileSync(path.join(res, 'mode.txt'), mode)
  if (opts.marker !== false)
    fs.writeFileSync(
      path.join(res, 'claudeui-install.json'),
      JSON.stringify({
        schema: 1,
        product: INSTALL_MARKER_PRODUCT,
        kind: 'desktop',
        entries: [],
        ...(opts.markerVersion === null ? {} : { version: opts.markerVersion ?? version }),
        ...(opts.buildId ? { buildId: opts.buildId } : {})
      })
    )
  if (opts.sign && process.platform === 'darwin') {
    fs.writeFileSync(path.join(dir, 'Contents', 'Info.plist'), FAKE_INFO_PLIST)
    execFileSync('codesign', ['--force', '--sign', '-', dir], { stdio: 'pipe' })
    // macOS assesses a newly signed executable on its first run, which can take seconds; the
    // helper's launch-check and health windows here are 1-4 s. Run it once now so the helper's
    // launches start at once (the verdict is cached by code hash, which a rename keeps).
    execFileSync(path.join(dir, 'Contents', 'MacOS', 'ClaudeUI'), ['-c', 'true'], {
      stdio: 'pipe',
      timeout: 30_000,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    })
  }
  return dir
}

const FAKE_INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>ClaudeUI</string>
<key>CFBundleIdentifier</key><string>dev.claudeui.test.fake-install</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`

export const fakeLaunch = [
  '{app}/Contents/MacOS/ClaudeUI',
  '{app}/Contents/Resources/fake.sh',
  '{app}'
]

export const versionOf = (dir: string): string =>
  fs.readFileSync(path.join(dir, 'Contents', 'Resources', 'version.txt'), 'utf8')

/** `version pid` lines, in launch order. */
export function launches(file: string): Array<{ version: string; pid: number }> {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [version, pid] = line.split(' ')
      return { version, pid: Number(pid) }
    })
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function waitFor<T>(
  probe: () => T | null | undefined | false,
  timeoutMs: number,
  what: string
): Promise<T> {
  const until = Date.now() + timeoutMs
  for (;;) {
    const v = probe()
    if (v) return v
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}
