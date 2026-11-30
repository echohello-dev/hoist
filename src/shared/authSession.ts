export type SessionHarness = 'claude-code' | 'codex'

export const EXPIRY_WARNING_MS = 60 * 60 * 1000

/** Sign-in state of one harness, derived from its OAuth token expiry. */
export type AuthSessionStatus =
  | 'signed_out'
  | 'active'
  | 'expiring'
  | 'expired'
  | 'reauth_required'
  | 'unknown'

/** Sign-in state for a harness, read from its own auth file or Keychain. */
export interface AuthSession {
  harnessId: SessionHarness
  signedIn: boolean
  status: AuthSessionStatus
  /** Account or plan id carried by the session, when the file exposes one. */
  account?: string
  plan?: string
  /** ISO timestamp when the access token expires. */
  expiresAt?: string
  /** ISO timestamp when the refresh token expires. */
  refreshTokenExpiresAt?: string
  /** Where the session state came from, for example `keychain` or `auth.json`. */
  source: string
  checkedAt: string
}

export function sessionStatusFor(
  expiresAtMs?: number,
  refreshExpiresAtMs?: number,
  now = Date.now(),
): AuthSessionStatus {
  if (refreshExpiresAtMs !== undefined && refreshExpiresAtMs <= now) return 'reauth_required'
  if (expiresAtMs === undefined) return 'unknown'
  if (expiresAtMs <= now) return 'expired'
  return expiresAtMs - now <= EXPIRY_WARNING_MS ? 'expiring' : 'active'
}
