import { createPrivateKey, sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

/** Local ADC only. Does not run gcloud, launch a browser or contact metadata. */
export function gcpAdcPath(home = homedir(), platform = process.platform): string {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return process.env.GOOGLE_APPLICATION_CREDENTIALS
  const configRoot = platform === 'win32'
    ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : join(home, '.config')
  const gcloudDir = process.env.CLOUDSDK_CONFIG || join(configRoot, 'gcloud')
  return join(gcloudDir, 'application_default_credentials.json')
}

function requiredString(data: Record<string, unknown>, field: string): string {
  const value = data[field]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`ADC file requires a non-empty ${field} field.`)
  }
  return value
}

export async function resolveGcpAccessToken(opts: {
  signal: AbortSignal
  /** Token endpoint override for local fixture tests only. */
  tokenEndpoint?: string
}): Promise<string> {
  const path = gcpAdcPath()
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    throw new Error(`Cannot read ADC file ${path} (${code ?? 'read error'}). Set GOOGLE_APPLICATION_CREDENTIALS or run \`gcloud auth application-default login\` (CLOUDSDK_CONFIG selects the gcloud directory).`)
  }
  let data: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    data = parsed as Record<string, unknown>
  } catch {
    // JSON parse errors may include credential contents.
    throw new Error(`ADC file ${path} must contain a JSON object.`)
  }

  const endpoint = opts.tokenEndpoint ?? TOKEN_ENDPOINT
  let body: URLSearchParams
  if (data.type === 'authorized_user') {
    body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: requiredString(data, 'client_id'),
      client_secret: requiredString(data, 'client_secret'),
      refresh_token: requiredString(data, 'refresh_token'),
    })
  } else if (data.type === 'service_account') {
    const email = requiredString(data, 'client_email')
    const privateKey = requiredString(data, 'private_key')
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      iss: email, scope: CLOUD_SCOPE, aud: endpoint, iat: now, exp: now + 3600,
    })).toString('base64url')
    const input = `${header}.${payload}`
    let signature: string
    try {
      const key = createPrivateKey(privateKey)
      if (key.asymmetricKeyType !== 'rsa') throw new Error()
      signature = sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')
    } catch {
      throw new Error('ADC service_account private_key must be a valid RSA private key.')
    }
    body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${input}.${signature}`,
    })
  } else {
    throw new Error('Unsupported ADC credential type. Only authorized_user and service_account files are supported; external_account, impersonation and metadata credentials are not supported.')
  }

  // Never follow a redirect carrying a refresh token or signed assertion.
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: opts.signal,
    redirect: 'error',
  })
  if (!res.ok) {
    // OAuth error descriptions can echo credentials. Report only the HTTP status.
    throw new Error(`ADC token exchange failed (HTTP ${res.status}). Check the ADC credentials or run \`gcloud auth application-default login\` again.`)
  }
  let token: unknown
  try {
    const parsed: unknown = await res.json()
    token = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).access_token : undefined
  } catch {
    throw new Error('ADC token exchange returned an invalid JSON response.')
  }
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token)) {
    throw new Error('ADC token exchange did not return a valid access_token.')
  }
  return token
}
