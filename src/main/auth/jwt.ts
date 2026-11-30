/** Decode local session metadata for display. Claims are unverified. */
export function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

export function jwtExpiryMs(payload: Record<string, unknown> | null): number | undefined {
  return typeof payload?.exp === 'number' ? validTimestamp(payload.exp * 1000) : undefined
}

export function validTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? value : undefined
}
