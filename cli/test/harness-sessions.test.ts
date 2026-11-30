import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let home: string
const access = 'fixture-access-must-stay-private'
const refresh = 'fixture-refresh-must-stay-private'
const past = Date.UTC(2020, 0, 1)
const future = Date.UTC(2099, 0, 1)

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'hoist-cli-sessions-'))
  await mkdir(join(home, '.claude'))
  await mkdir(join(home, '.codex'))
})

afterEach(async () => { await rm(home, { recursive: true, force: true }) })

async function run(...args: string[]) {
  const binary = process.env.HOIST_TEST_CLI_BINARY
  const cmd = binary ? [binary] : [process.execPath, join(import.meta.dir, '../src/index.ts')]
  const child = Bun.spawn([...cmd, 'harness', 'sessions', ...args], {
    // An isolated PATH keeps macOS security away from the real Keychain.
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: home, CLAUDE_CODE_OAUTH_TOKEN: '' },
    stdout: 'pipe', stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  expect(code).toBe(0)
  expect(stderr).toBe('')
  expect(stdout).not.toContain(access)
  expect(stdout).not.toContain(refresh)
  if (binary) console.log(['$ hoist harness sessions', ...args].join(' ') + '\n' + stdout.trim())
  return stdout
}

async function writeClaude(expiry?: number, refreshExpiry?: number) {
  await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt: expiry, refreshTokenExpiresAt: refreshExpiry },
  }))
}

test('active Claude and expiring Codex sessions show account and expiry in both formats', async () => {
  await writeClaude(future, future + 86400000)
  await writeFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'dev@example.test' } }))
  const exp = Math.floor(Date.now() / 1000) + 1800
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url')
  await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
    tokens: { id_token: `header.${payload}.${access}`, refresh_token: refresh, account_id: 'fixture-account' },
  }))

  const [claude, codex] = JSON.parse(await run('--json'))
  expect(claude).toMatchObject({
    harnessId: 'claude-code', signedIn: true, status: 'active', account: 'dev@example.test',
    expiresAt: new Date(future).toISOString(), refreshTokenExpiresAt: new Date(future + 86400000).toISOString(),
  })
  expect(codex).toMatchObject({
    harnessId: 'codex', signedIn: true, status: 'expiring', account: 'fixture-account',
    expiresAt: new Date(exp * 1000).toISOString(),
  })
  const human = await run()
  for (const value of ['claude-code', 'codex', 'signed in', claude.status, codex.status, claude.account,
    codex.account, claude.expiresAt, codex.expiresAt, claude.refreshTokenExpiresAt]) {
    expect(human).toContain(value)
  }
})

test.each([
  ['expired', past, undefined],
  ['reauth_required', future, past],
  ['unknown', undefined, undefined],
] as const)('Claude session reports %s', async (status, expiry, refreshExpiry) => {
  await writeClaude(expiry, refreshExpiry)
  const [claude] = JSON.parse(await run('--json'))
  expect(claude).toMatchObject({ harnessId: 'claude-code', signedIn: true, status })
})

test.each(['missing', 'malformed'])('%s credential files report both harnesses signed out', async (scenario) => {
  if (scenario === 'malformed') {
    await writeFile(join(home, '.claude', '.credentials.json'), '{' + access)
    await writeFile(join(home, '.codex', 'auth.json'), '{' + refresh)
  }
  const sessions = JSON.parse(await run('--json'))
  expect(sessions).toMatchObject([
    { harnessId: 'claude-code', signedIn: false, status: 'signed_out' },
    { harnessId: 'codex', signedIn: false, status: 'signed_out' },
  ])
})
