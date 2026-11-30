import { homedir } from 'node:os'
import { join } from 'node:path'
import { readJsonOrNull } from '../fsutil'
import { codexAuthPath } from '../wiring/codexAuth'
import { sessionStatusFor, type AuthSession } from '../../shared/authSession'
import { decodeJwtPayload, jwtExpiryMs, validTimestamp } from './jwt'
import {
  resolveClaudeCredentials,
  type ClaudeCredentialOptions,
  type ClaudeOauth,
} from './claudeCredentials'

export interface SessionReadOptions {
  homeDir?: string
  /** Reference time in milliseconds since the epoch. */
  now?: number
}

type ClaudeSessionReadOptions = SessionReadOptions & ClaudeCredentialOptions

interface CodexAuthShape {
  tokens?: {
    id_token?: string
    access_token?: string
    account_id?: string
  }
}

function iso(ms: number | undefined): string | undefined {
  return ms !== undefined ? new Date(ms).toISOString() : undefined
}

function planFromPayload(payload: Record<string, unknown> | null): string | undefined {
  if (!payload) return undefined
  const scoped = payload['https://api.openai.com/auth']
  const scopedPlan =
    scoped && typeof scoped === 'object'
      ? (scoped as Record<string, unknown>).chatgpt_plan_type
      : undefined
  const plan = scopedPlan ?? payload.chatgpt_plan_type
  return typeof plan === 'string' && plan ? plan : undefined
}

/**
 * Read the Codex sign-in state from `~/.codex/auth.json`. The expiry comes
 * from the `exp` claim of the stored id token, falling back to the access
 * token. The signature is not verified: the token is only asked for its own
 * expiry and never leaves this machine.
 */
export function parseCodexAuthSession(raw: unknown, now: number = Date.now()): AuthSession {
  const checkedAt = new Date(now).toISOString()
  const shape: CodexAuthShape =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as CodexAuthShape) : {}
  const tokens = shape.tokens ?? {}
  const idPayload = decodeJwtPayload(tokens.id_token)
  const expiresAtMs = jwtExpiryMs(idPayload) ?? jwtExpiryMs(decodeJwtPayload(tokens.access_token))
  const signedIn = Boolean((typeof tokens.id_token === 'string' && tokens.id_token) ||
    (typeof tokens.access_token === 'string' && tokens.access_token))

  if (!signedIn) {
    return {
      harnessId: 'codex',
      signedIn: false,
      status: 'signed_out',
      source: 'auth.json',
      checkedAt,
    }
  }

  const email = typeof idPayload?.email === 'string' ? idPayload.email : undefined
  const account = typeof tokens.account_id === 'string' && tokens.account_id ? tokens.account_id : email
  const plan = planFromPayload(idPayload)
  const status = sessionStatusFor(expiresAtMs, undefined, now)

  return {
    harnessId: 'codex',
    signedIn: true,
    status,
    account,
    plan,
    expiresAt: iso(expiresAtMs),
    source: 'auth.json',
    checkedAt,
  }
}

/** Read the Claude Code sign-in state from a credentials blob. */
export function parseClaudeCredentialsSession(
  raw: unknown,
  source: string,
  now: number = Date.now(),
): AuthSession {
  const checkedAt = new Date(now).toISOString()
  const oauth: ClaudeOauth =
    raw && typeof raw === 'object'
      ? ((raw as { claudeAiOauth?: ClaudeOauth }).claudeAiOauth ?? {})
      : {}

  if (typeof oauth.accessToken !== 'string' || !oauth.accessToken) {
    return {
      harnessId: 'claude-code',
      signedIn: false,
      status: 'signed_out',
      source,
      checkedAt,
    }
  }

  const expiresAtMs = validTimestamp(oauth.expiresAt)
  const refreshExpiresAtMs = validTimestamp(oauth.refreshTokenExpiresAt)
  const status = sessionStatusFor(expiresAtMs, refreshExpiresAtMs, now)

  return {
    harnessId: 'claude-code',
    signedIn: true,
    status,
    plan: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : undefined,
    expiresAt: iso(expiresAtMs),
    refreshTokenExpiresAt: iso(refreshExpiresAtMs),
    source,
    checkedAt,
  }
}

/** Read the Codex session from disk. Missing or malformed files read as signed out. */
export async function readCodexSession(opts: SessionReadOptions = {}): Promise<AuthSession> {
  const now = opts.now ?? Date.now()
  const home = opts.homeDir ?? homedir()
  let raw: unknown = null
  try {
    raw = await readJsonOrNull(codexAuthPath(home))
  } catch {
    raw = null
  }
  return parseCodexAuthSession(raw, now)
}

/** Read the Claude Code session from the Keychain, the env var or the file. */
export async function readClaudeCodeSession(opts: ClaudeSessionReadOptions = {}): Promise<AuthSession> {
  const now = opts.now ?? Date.now()
  const source = await resolveClaudeCredentials(opts)
  if (!source) {
    return parseClaudeCredentialsSession(null, 'none', now)
  }
  const session = parseClaudeCredentialsSession({ claudeAiOauth: source.oauth }, source.kind, now)
  if (source.kind === 'env') return session
  try {
    const config = await readJsonOrNull(join(opts.homeDir ?? homedir(), '.claude.json')) as
      { oauthAccount?: { emailAddress?: unknown } } | null
    const email = config?.oauthAccount?.emailAddress
    if (typeof email === 'string') session.account = email
  } catch { /* Account metadata is optional. */ }
  return session
}
