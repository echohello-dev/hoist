import { createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ProbeResult } from './types'

const TIMEOUT_MS = 5000
const API_VERSION_PATH = 'publishers/google/models'
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer'

export interface VertexProbeOptions {
  /** OAuth2 access token (for example from ADC via gcloud) sent as Bearer. */
  apiKey: string
  /** GCP project id. Required; the probe errors without it. */
  project?: string
  /** Vertex region, for example us-central1 or global. Required. */
  region?: string
  /** Endpoint override (tests). Defaults to the regional aiplatform host. */
  endpoint?: string
  /** OAuth2 token endpoint override (tests). Defaults to the credential's token_uri. */
  tokenEndpoint?: string
  /** Clock override (tests) so the service account assertion is deterministic. */
  now?: Date
}

/** A Google application default credential Hoist can exchange for an access token. */
export type GoogleAdcCredential =
  | {
      type: 'authorized_user'
      clientId: string
      clientSecret: string
      refreshToken: string
      tokenUri?: string
    }
  | {
      type: 'service_account'
      clientEmail: string
      privateKey: string
      tokenUri?: string
    }

export type GoogleAdcResolution =
  | { status: 'ok'; path: string; credential: GoogleAdcCredential }
  | { status: 'missing'; path: string }
  | { status: 'invalid'; path: string; reason: string }

export function vertexModelsUrl(project: string, region: string, endpoint?: string): string {
  const base =
    endpoint ??
    (region === 'global'
      ? 'https://aiplatform.googleapis.com'
      : `https://${region}-aiplatform.googleapis.com`)
  return `${base.replace(/\/$/, '')}/v1/projects/${project}/locations/${region}/${API_VERSION_PATH}`
}

/** Path of the credentials file gcloud writes in its own config directory. */
export function googleGcloudCredentialsPath(home: string = homedir()): string {
  const configDir = process.env.CLOUDSDK_CONFIG?.trim() || join(home, '.config', 'gcloud')
  return join(configDir, 'application_default_credentials.json')
}

/**
 * Path of the Google application default credentials file: the
 * GOOGLE_APPLICATION_CREDENTIALS override, otherwise the gcloud config
 * directory (CLOUDSDK_CONFIG or ~/.config/gcloud).
 */
export function googleApplicationCredentialsPath(home: string = homedir()): string {
  const override = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  if (override) return override
  return googleGcloudCredentialsPath(home)
}

/** Every path the probe reads, so a miss can name what it looked for. */
export function googleAdcCandidatePaths(home: string = homedir()): string[] {
  const paths = [googleApplicationCredentialsPath(home)]
  const gcloud = googleGcloudCredentialsPath(home)
  if (!paths.includes(gcloud)) paths.push(gcloud)
  return paths
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/**
 * Read the application default credentials file. A missing file is reported
 * separately from an unusable one so the probe can say which happened.
 */
export function resolveGoogleAdc(path: string = googleApplicationCredentialsPath()): GoogleAdcResolution {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing', path }
    return { status: 'invalid', path, reason: `the file could not be read (${code ?? 'read error'})` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { status: 'invalid', path, reason: 'the file is not valid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', path, reason: 'the file is not a JSON object' }
  }

  const data = parsed as Record<string, unknown>
  const type = textField(data.type)
  const tokenUri = textField(data.token_uri)

  if (type === 'authorized_user') {
    const clientId = textField(data.client_id)
    const clientSecret = textField(data.client_secret)
    const refreshToken = textField(data.refresh_token)
    if (!clientId || !clientSecret || !refreshToken) {
      return {
        status: 'invalid',
        path,
        reason: 'the authorized_user credential is missing client_id, client_secret or refresh_token',
      }
    }
    return { status: 'ok', path, credential: { type, clientId, clientSecret, refreshToken, tokenUri } }
  }

  if (type === 'service_account') {
    const clientEmail = textField(data.client_email)
    const privateKey = textField(data.private_key)
    if (!clientEmail || !privateKey) {
      return {
        status: 'invalid',
        path,
        reason: 'the service_account credential is missing client_email or private_key',
      }
    }
    return { status: 'ok', path, credential: { type, clientEmail, privateKey, tokenUri } }
  }

  return {
    status: 'invalid',
    path,
    reason: `the credential type "${type ?? 'unknown'}" is not supported`,
  }
}

/** Sign the RS256 assertion a service account exchanges for an access token. */
export function serviceAccountAssertion(
  credential: Extract<GoogleAdcCredential, { type: 'service_account' }>,
  audience: string,
  now: Date,
): string {
  const issued = Math.floor(now.getTime() / 1000)
  const header = { alg: 'RS256', typ: 'JWT' }
  const claims = {
    iss: credential.clientEmail,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: audience,
    iat: issued,
    exp: issued + 3600,
  }
  const signingInput = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(
    JSON.stringify(claims),
  ).toString('base64url')}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  const signature = signer.sign(credential.privateKey).toString('base64url')
  return `${signingInput}.${signature}`
}

async function requestAccessToken(body: URLSearchParams, tokenEndpoint: string): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: controller.signal,
    })
    const text = await res.text().catch(() => '')
    if (!res.ok) {
      throw new Error(`the token endpoint returned HTTP ${res.status}${describeTokenError(text)}`)
    }
    let parsed: { access_token?: string } | null = null
    try {
      parsed = JSON.parse(text) as { access_token?: string }
    } catch {
      parsed = null
    }
    if (!parsed?.access_token) throw new Error('the token endpoint returned no access token')
    return parsed.access_token
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('abort')) throw new Error(`the token request timed out after ${TIMEOUT_MS}ms`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Describe a token endpoint failure without echoing the response body, which
 * could carry credential material.
 */
function describeTokenError(text: string): string {
  if (!text.trim()) return ''
  try {
    const parsed = JSON.parse(text) as { error?: string; error_description?: string }
    if (parsed.error) {
      return `: ${parsed.error}${parsed.error_description ? ` (${parsed.error_description})` : ''}`
    }
  } catch {
    // fall through to a generic description
  }
  return ': the response could not be read'
}

/** Exchange an application default credential for a short-lived access token. */
export async function googleAdcAccessToken(
  credential: GoogleAdcCredential,
  opts: { tokenEndpoint?: string; now?: Date } = {},
): Promise<string> {
  const tokenUri = opts.tokenEndpoint ?? credential.tokenUri ?? GOOGLE_TOKEN_ENDPOINT
  if (credential.type === 'authorized_user') {
    return requestAccessToken(
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: credential.clientId,
        client_secret: credential.clientSecret,
        refresh_token: credential.refreshToken,
      }),
      tokenUri,
    )
  }
  return requestAccessToken(
    new URLSearchParams({
      grant_type: JWT_BEARER_GRANT,
      assertion: serviceAccountAssertion(credential, tokenUri, opts.now ?? new Date()),
    }),
    tokenUri,
  )
}

function parseGoogleError(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { status?: string; message?: string } }
    if (parsed.error?.message) {
      return parsed.error.status ? `${parsed.error.status}: ${parsed.error.message}` : parsed.error.message
    }
  } catch {
    // fall through to the raw body snippet
  }
  return body.trim() ? body.trim().slice(0, 200) : undefined
}

export async function probeVertex(opts: VertexProbeOptions): Promise<ProbeResult> {
  const checkedAt = new Date().toISOString()

  if (!opts.project || !opts.region) {
    return {
      valid: false,
      status: 'error',
      detail: 'Vertex probe requires a GCP project and region. Save a project id and region for this key first.',
      checkedAt,
    }
  }

  let token = opts.apiKey
  let source = 'supplied access token'
  if (!token) {
    const adc = resolveGoogleAdc()
    if (adc.status === 'invalid') {
      return {
        valid: false,
        status: 'error',
        detail: `Google application default credentials at ${adc.path} are not usable: ${adc.reason}.`,
        checkedAt,
      }
    }
    if (adc.status === 'missing') {
      return {
        valid: false,
        status: 'error',
        detail:
          `No access token supplied and no Google application default credentials found. Looked for ${googleAdcCandidatePaths().join(' and ')}. ` +
          'Run `gcloud auth application-default login`, point GOOGLE_APPLICATION_CREDENTIALS at a credentials file, or save an access token.',
        checkedAt,
      }
    }
    try {
      token = await googleAdcAccessToken(adc.credential, { tokenEndpoint: opts.tokenEndpoint, now: opts.now })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        valid: false,
        status: 'error',
        detail: `Could not get an access token from Google application default credentials: ${message}`,
        checkedAt,
      }
    }
    source = 'application default credentials'
  }

  const url = vertexModelsUrl(opts.project, opts.region, opts.endpoint)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    })
    if (res.ok) {
      return {
        valid: true,
        status: 'ok',
        detail: `Credentials validated against Vertex AI publishers/google/models (${source}).`,
        checkedAt,
      }
    }
    const body = await res.text().catch(() => '')
    const googleDetail = parseGoogleError(body)
    if (res.status === 401 || res.status === 403) {
      return {
        valid: false,
        status: 'invalid',
        detail: googleDetail ? `Vertex error: ${googleDetail}` : `Authentication failed (${res.status}).`,
        checkedAt,
      }
    }
    if (res.status === 429) {
      return { valid: true, status: 'quota_exceeded', detail: 'Vertex rate limited; credential accepted.', checkedAt }
    }
    return {
      valid: false,
      status: 'error',
      detail: googleDetail ? `Vertex error: ${googleDetail}` : `Unexpected HTTP ${res.status}.`,
      checkedAt,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('abort')) {
      return { valid: false, status: 'error', detail: `Timed out after ${TIMEOUT_MS}ms.`, checkedAt }
    }
    return { valid: false, status: 'error', detail: message, checkedAt }
  } finally {
    clearTimeout(timer)
  }
}
