#!/usr/bin/env node
/**
 * Unit tests for the harness OAuth session surface (src/main/auth/sessions.ts).
 * Fixture files only. No live credentials and no network calls.
 */
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sessionsJs = join(root, 'dist/main/auth/sessions.js')
const jwtJs = join(root, 'dist/main/auth/jwt.js')

if (!existsSync(sessionsJs)) {
  console.error('dist/main/auth/sessions.js missing - run npm run build:main first')
  process.exit(1)
}

const require = createRequire(import.meta.url)
const {
  parseClaudeCredentialsSession,
  parseCodexAuthSession,
  readClaudeCodeSession,
  readCodexSession,
} = require(sessionsJs)
const { EXPIRY_WARNING_MS, sessionStatusFor } = require(join(root, 'dist/shared/authSession.js'))
const { decodeJwtPayload, jwtExpiryMs } = require(jwtJs)

let failed = 0
function assert(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed++
    console.error(`  ✗ ${msg}`)
  }
}

function b64url(value) {
  return Buffer.from(JSON.stringify(value))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function jwt(payload) {
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.signature`
}

const fixtureRoot = mkdtempSync(join(tmpdir(), 'hoist-sessions-'))
process.on('exit', () => rmSync(fixtureRoot, { recursive: true, force: true }))

const NOW = 1_800_000_000_000
const HOUR = 60 * 60 * 1000

// JWT reading.
{
  const token = jwt({ exp: NOW / 1000, email: 'dev@example.com' })
  assert(jwtExpiryMs(decodeJwtPayload(token)) === NOW, 'jwtExpiryMs returns the exp claim in milliseconds')
  assert(decodeJwtPayload(token)?.email === 'dev@example.com', 'decodeJwtPayload reads the payload')
  assert(jwtExpiryMs(decodeJwtPayload('not-a-jwt')) === undefined, 'a malformed token has no expiry')
  assert(jwtExpiryMs(undefined) === undefined, 'a missing token has no expiry')
  const noExp = jwt({ sub: 'abc' })
  assert(jwtExpiryMs(decodeJwtPayload(noExp)) === undefined, 'a token without exp has no expiry')
}

// Status derivation.
{
  assert(sessionStatusFor(undefined, undefined, NOW) === 'unknown', 'no expiry reads as unknown')
  assert(sessionStatusFor(NOW - 1, undefined, NOW) === 'expired', 'a past expiry reads as expired')
  assert(sessionStatusFor(NOW + 1000, undefined, NOW) === 'expiring', 'an expiry inside the warning window reads as expiring')
  assert(sessionStatusFor(NOW + EXPIRY_WARNING_MS + 1, undefined, NOW) === 'active', 'an expiry beyond the warning window reads as active')
  assert(sessionStatusFor(NOW + HOUR, NOW - 1, NOW) === 'reauth_required', 'a dead refresh token reads as reauth_required')
  assert(sessionStatusFor(NOW + EXPIRY_WARNING_MS + HOUR, NOW + HOUR, NOW) === 'active', 'a live refresh token keeps the session active')
}

// Codex session parsing.
{
  const empty = parseCodexAuthSession({}, NOW)
  assert(empty.signedIn === false && empty.status === 'signed_out', 'a Codex file without tokens reads as signed out')
  assert(empty.harnessId === 'codex' && empty.source === 'auth.json', 'the Codex session names its harness and source')

  const malformed = parseCodexAuthSession({ tokens: { access_token: 'garbage' } }, NOW)
  assert(malformed.signedIn === true && malformed.status === 'unknown', 'a malformed Codex token reads as signed in with unknown expiry')

  const expired = parseCodexAuthSession({ tokens: { id_token: jwt({ exp: (NOW - HOUR) / 1000 }) } }, NOW)
  assert(expired.status === 'expired', 'a Codex token past its exp reads as expired')

  const expiring = parseCodexAuthSession({ tokens: { id_token: jwt({ exp: (NOW + 10 * 60 * 1000) / 1000 }) } }, NOW)
  assert(expiring.status === 'expiring', 'a Codex token inside the warning window reads as expiring')

  const active = parseCodexAuthSession({
    tokens: {
      id_token: jwt({
        exp: (NOW + 5 * HOUR) / 1000,
        email: 'dev@example.com',
        'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
      }),
      account_id: 'acct-123',
    },
  }, NOW)
  assert(active.status === 'active', 'a fresh Codex token reads as active')
  assert(active.account === 'acct-123', 'the Codex account id is surfaced')
  assert(active.plan === 'plus', 'the Codex plan is read from the token claims')
  assert(active.expiresAt === new Date(NOW + 5 * HOUR).toISOString(), 'the Codex expiry is reported as an ISO timestamp')

  const accessOnly = parseCodexAuthSession({ tokens: { access_token: jwt({ exp: (NOW + 2 * HOUR) / 1000 }) } }, NOW)
  assert(accessOnly.status === 'active', 'the access token is used when there is no id token')
}

// Claude Code session parsing.
{
  const signedOut = parseClaudeCredentialsSession({}, 'file', NOW)
  assert(signedOut.signedIn === false && signedOut.status === 'signed_out', 'a Claude credentials file without a token reads as signed out')

  const expired = parseClaudeCredentialsSession({ claudeAiOauth: { accessToken: 'a', expiresAt: NOW - 1 } }, 'file', NOW)
  assert(expired.status === 'expired', 'a past Claude expiry reads as expired')

  const expiring = parseClaudeCredentialsSession({ claudeAiOauth: { accessToken: 'a', expiresAt: NOW + 5 * 60 * 1000 } }, 'file', NOW)
  assert(expiring.status === 'expiring', 'a Claude expiry inside the warning window reads as expiring')

  const reauth = parseClaudeCredentialsSession({
    claudeAiOauth: { accessToken: 'a', expiresAt: NOW + HOUR, refreshTokenExpiresAt: NOW - 1 },
  }, 'keychain', NOW)
  assert(reauth.status === 'reauth_required', 'a dead Claude refresh token reads as reauth_required')
  assert(reauth.source === 'keychain', 'the Claude source is carried through')
  assert(reauth.refreshTokenExpiresAt === new Date(NOW - 1).toISOString(), 'the Claude refresh expiry is reported')

  const active = parseClaudeCredentialsSession({
    claudeAiOauth: { accessToken: 'a', expiresAt: NOW + 5 * HOUR, subscriptionType: 'max' },
  }, 'file', NOW)
  assert(active.status === 'active', 'a fresh Claude token reads as active')
  assert(active.plan === 'max', 'the Claude subscription type is surfaced as the plan')

  const noExpiry = parseClaudeCredentialsSession({ claudeAiOauth: { accessToken: 'a' } }, 'file', NOW)
  assert(noExpiry.status === 'unknown', 'a Claude session without expiry reads as unknown')
}

// Reading from disk.
{
  const home = mkdtempSync(join(fixtureRoot, 'home-'))
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(
    join(home, '.codex', 'auth.json'),
    JSON.stringify({ tokens: { id_token: jwt({ exp: (NOW + 3 * HOUR) / 1000 }), account_id: 'acct-file' } }),
  )
  const codex = await readCodexSession({ homeDir: home, now: NOW })
  assert(codex.status === 'active' && codex.account === 'acct-file', 'the Codex session is read from ~/.codex/auth.json')
}
{
  const home = mkdtempSync(join(fixtureRoot, 'home-'))
  const codex = await readCodexSession({ homeDir: home, now: NOW })
  assert(codex.status === 'signed_out', 'a missing Codex auth file reads as signed out')
}
{
  const home = mkdtempSync(join(fixtureRoot, 'home-'))
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(join(home, '.codex', 'auth.json'), 'not json at all')
  const codex = await readCodexSession({ homeDir: home, now: NOW })
  assert(codex.status === 'signed_out', 'a malformed Codex auth file reads as signed out')
}
{
  const home = mkdtempSync(join(fixtureRoot, 'home-'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(
    join(home, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'a', expiresAt: NOW + 90 * 60 * 1000 } }),
  )
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'dev@example.test' } }))
  const claude = await readClaudeCodeSession({ homeDir: home, now: NOW, skipKeychain: true, skipEnv: true })
  assert(claude.account === 'dev@example.test', 'Claude account metadata is read from the fixture profile')
  assert(claude.status === 'active' && claude.source === 'file', 'the Claude session is read from ~/.claude/.credentials.json')
}
{
  const home = mkdtempSync(join(fixtureRoot, 'home-'))
  const claude = await readClaudeCodeSession({ homeDir: home, now: NOW, skipKeychain: true, skipEnv: true })
  assert(claude.status === 'signed_out', 'a missing Claude credentials file reads as signed out')
}

{
  const codex = parseCodexAuthSession({ tokens: { id_token: 42 } }, NOW)
  assert(codex.status === 'signed_out', 'a non-string Codex token reads as signed out')
  const access = jwt({ exp: (NOW + HOUR) / 1000 })
  const invalidExpiry = jwt({ exp: 1e100 })
  const fallback = parseCodexAuthSession({ tokens: { id_token: invalidExpiry, access_token: access } }, NOW)
  assert(fallback.status === 'expiring', 'Codex falls back to the access token if the ID expiry is unusable')
  assert(!JSON.stringify(fallback).includes(access), 'the session response excludes the access token')
}
{
  const home = mkdtempSync(join(fixtureRoot, 'home-'))
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude', '.credentials.json'), '{')
  const session = await readClaudeCodeSession({ homeDir: home, now: NOW, skipKeychain: true, skipEnv: true })
  assert(session.status === 'signed_out', 'a malformed Claude credentials file reads as signed out')
}

if (failed > 0) {
  console.error(`\n${failed} auth-session assertion(s) failed`)
  process.exit(1)
}
console.log('\nall auth-session cases passed')
