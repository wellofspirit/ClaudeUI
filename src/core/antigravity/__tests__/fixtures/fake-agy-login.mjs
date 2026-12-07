// A fake `agy acp … --login` for agy-sign-in.test.ts: prints what agy 1.5.22 printed in the S7
// sign-in probe (captures 175–176), then plays the scenario in FAKE_AGY_SCENARIO. It records what it
// was given (argv, the lines it read, a few env keys, cwd) as JSON in FAKE_AGY_RECORD. Never the
// real agy; never a credential.
import { writeFileSync } from 'node:fs'

const scenario = process.env.FAKE_AGY_SCENARIO ?? 'ok'
const recordFile = process.env.FAKE_AGY_RECORD
const received = []

function record(extra = {}) {
  if (!recordFile) return
  writeFileSync(
    recordFile,
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      env: {
        NO_COLOR: process.env.NO_COLOR ?? null,
        ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR ?? null,
        AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null
      },
      received,
      ...extra
    })
  )
}

const URL_GOOD =
  'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=fake.apps.googleusercontent.com&code_challenge=abc&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=xyz'
const URL_BAD = 'https://evil.example/o/oauth2/auth?state=xyz'

record()
if (scenario === 'exit-early') {
  process.stderr.write('Error: could not reach the sign-in service\n')
  process.exit(3)
}
if (scenario === 'exit-0-early') {
  process.stdout.write('Already logged in.\n')
  process.exit(0)
}
// These never exit on their own: only a kill ends them.
if (['no-url', 'bad-host', 'hang-after-code'].includes(scenario)) setInterval(() => {}, 1000)
const prompt =
  'Then paste the authorization code, or the full URL of the page you land on, and press Enter:\n'
if (scenario === 'split-url') {
  // The link arrives in two reads, cut mid-URL (a pipe may deliver it so).
  const cut = 40
  process.stdout.write(
    `Open this link in a browser to log in with Google:\n\n  ${URL_GOOD.slice(0, cut)}`
  )
  setTimeout(() => {
    process.stdout.write(`${URL_GOOD.slice(cut)}\n\n${prompt}`)
  }, 50)
} else if (scenario !== 'no-url') {
  process.stdout.write('Open this link in a browser to log in with Google:\n\n')
  process.stdout.write(`  ${scenario === 'bad-host' ? URL_BAD : URL_GOOD}\n\n`)
  process.stdout.write(prompt)
}

let buffer = ''
let answered = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, at)
    buffer = buffer.slice(at + 1)
    received.push(line)
    record()
    if (answered) continue
    answered = true
    if (scenario === 'ok' || scenario === 'split-url') {
      process.stdout.write('Logged in as someone@example.com.\n')
      setTimeout(() => process.exit(0), 20)
    } else if (scenario === 'reject') {
      // Echoes the code, as a careless CLI might: ClaudeUI must not surface it.
      process.stderr.write(`Error: invalid authorization code "${line}"\n`)
      setTimeout(() => process.exit(2), 20)
    } else if (scenario === 'slow-ok') {
      // Finishing after the code (a keychain prompt, say): keeps running past its stdin's EOF.
      const keep = setInterval(() => {}, 1000)
      setTimeout(
        () => {
          clearInterval(keep)
          process.exit(0)
        },
        Number(process.env.FAKE_AGY_FINISH_MS ?? 300)
      )
    }
    // 'hang-after-code': never answers.
  }
})
process.stdin.on('end', () => {
  record({ eof: true })
  if (scenario === 'hang-after-code' || scenario === 'no-url' || scenario === 'bad-host') return
  if (!answered) {
    process.stderr.write('login cancelled: no authorization code was entered\n')
    process.exit(1)
  }
})
