import { execFile } from 'child_process'
import { readFile, writeFile } from 'fs/promises'
import { homedir, userInfo } from 'os'
import { join } from 'path'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

/** Keychain service name Claude Code stores its OAuth blob under. */
export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials'

export interface ClaudeOauth {
  accessToken?: string
  refreshToken?: string
  /** Access token expiry in milliseconds since the epoch. */
  expiresAt?: number
  /** Refresh token expiry in milliseconds since the epoch. */
  refreshTokenExpiresAt?: number
  subscriptionType?: string
  scopes?: string[]
}

export type ClaudeCredentialSource =
  | { kind: 'env'; oauth: ClaudeOauth }
  | { kind: 'keychain'; oauth: ClaudeOauth; raw: Record<string, unknown>; account: string }
  | { kind: 'file'; oauth: ClaudeOauth; raw: Record<string, unknown>; path: string }

export interface ClaudeCredentialOptions {
  homeDir?: string
  /** Skip the Keychain lookup. Used off macOS and in tests. */
  skipKeychain?: boolean
  /** Skip the `CLAUDE_CODE_OAUTH_TOKEN` environment variable. */
  skipEnv?: boolean
}

/** Path of the Claude Code credentials file. */
export function claudeCredentialsPath(homeDir: string = homedir()): string {
  return join(homeDir, '.claude', '.credentials.json')
}

async function readKeychainCredentials(): Promise<ClaudeCredentialSource | null> {
  try {
    const { stdout } = await execFileAsync('security', ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE, '-w'])
    const raw = JSON.parse(stdout.trim()) as Record<string, unknown>
    const oauth = raw.claudeAiOauth as ClaudeOauth | undefined
    if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) return null
    let account = userInfo().username
    try {
      const meta = await execFileAsync('security', ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE])
      const m = /"acct"<blob>="([^"]+)"/.exec(meta.stdout + meta.stderr)
      if (m) account = m[1]
    } catch { /* fall back to username */ }
    return { kind: 'keychain', oauth, raw, account }
  } catch {
    return null
  }
}

async function readFileCredentials(homeDir?: string): Promise<ClaudeCredentialSource | null> {
  try {
    const path = claudeCredentialsPath(homeDir)
    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const oauth = raw.claudeAiOauth as ClaudeOauth | undefined
    if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) return null
    return { kind: 'file', oauth, raw, path }
  } catch {
    return null
  }
}

/**
 * Find the Claude Code OAuth session. Order matches the harness itself:
 * the environment token first, then the Keychain, then the credentials file.
 */
export async function resolveClaudeCredentials(
  opts: ClaudeCredentialOptions = {},
): Promise<ClaudeCredentialSource | null> {
  if (!opts.skipEnv) {
    const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
    if (envToken) return { kind: 'env', oauth: { accessToken: envToken } }
  }
  if (process.platform === 'darwin' && !opts.skipKeychain) {
    const keychain = await readKeychainCredentials()
    if (keychain) return keychain
  }
  return readFileCredentials(opts.homeDir)
}

/** Write refreshed OAuth values back to the store they came from. */
export async function writeClaudeCredentials(
  source: ClaudeCredentialSource,
  oauth: ClaudeOauth,
): Promise<void> {
  if (source.kind === 'env') return
  const existing = (source.raw.claudeAiOauth as Record<string, unknown> | undefined) ?? {}
  const raw = { ...source.raw, claudeAiOauth: { ...existing, ...oauth } }
  if (source.kind === 'keychain') {
    await execFileAsync('security', [
      'add-generic-password', '-U', '-s', CLAUDE_KEYCHAIN_SERVICE, '-a', source.account, '-w', JSON.stringify(raw),
    ])
  } else {
    await writeFile(source.path, JSON.stringify(raw), { mode: 0o600 })
  }
}
