import { generateKeyPairSync, verify } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { gcpAdcPath } from '../src/lib/gcp-credentials'
import { probeProvider, probeVertex } from '../src/lib/probes'
import { findProvider } from '../src/lib/providers'

const envKeys = ['GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_CONFIG', 'APPDATA']
const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]))
let fixtureDir = ''
let endpoint = ''
let handler: (req: IncomingMessage, res: ServerResponse, body: string) => void
const requests: { url?: string; headers: IncomingMessage['headers']; body: string; method?: string }[] = []
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks).toString()
  requests.push({ url: req.url, headers: req.headers, body, method: req.method })
  handler(req, res, body)
})
const userAdc = { type: 'authorized_user', client_id: 'fixture-client', client_secret: 'fixture-secret', refresh_token: 'fixture-refresh' }
const probe = () => probeProvider(findProvider('vertex')!, '', undefined, {
  project: 'fixture-project', region: 'global', endpoint, tokenEndpoint: `${endpoint}/token`,
})
const writeAdc = (data: unknown) => writeFile(process.env.GOOGLE_APPLICATION_CREDENTIALS!, JSON.stringify(data))

beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), 'hoist-cli-gcp-'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('No fixture server address')
  endpoint = `http://127.0.0.1:${addr.port}`
})

beforeEach(async () => {
  for (const key of envKeys) delete process.env[key]
  process.env.GOOGLE_APPLICATION_CREDENTIALS = join(fixtureDir, 'adc.json')
  process.env.CLOUDSDK_CONFIG = join(fixtureDir, 'gcloud')
  await rm(process.env.GOOGLE_APPLICATION_CREDENTIALS, { force: true })
  requests.length = 0
  handler = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(req.url === '/token' ? '{"access_token":"fixture-access-token"}' : '{"models":[]}')
  }
})

afterAll(async () => {
  server.closeAllConnections()
  server.close()
  await rm(fixtureDir, { recursive: true, force: true })
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('CLI Vertex local ADC (fixture files and HTTP only)', () => {
  test('ADC path precedence includes environment, gcloud directory and platform defaults', () => {
    expect(gcpAdcPath('/fixture-home', 'linux')).toBe(join(fixtureDir, 'adc.json'))
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS
    expect(gcpAdcPath('/fixture-home', 'linux')).toBe(join(fixtureDir, 'gcloud', 'application_default_credentials.json'))
    delete process.env.CLOUDSDK_CONFIG
    expect(gcpAdcPath('/fixture-home', 'darwin')).toBe(join('/fixture-home', '.config', 'gcloud', 'application_default_credentials.json'))
    process.env.APPDATA = '/fixture-roaming'
    expect(gcpAdcPath('/fixture-home', 'win32')).toBe(join('/fixture-roaming', 'gcloud', 'application_default_credentials.json'))
    delete process.env.APPDATA
    expect(gcpAdcPath('/fixture-home', 'win32')).toBe(join('/fixture-home', 'AppData', 'Roaming', 'gcloud', 'application_default_credentials.json'))
  })

  test('authorized_user exchanges refresh credentials then reaches Vertex through the dispatcher', async () => {
    await writeAdc(userAdc)
    expect((await probe()).status).toBe('ok')
    expect(requests.length).toBe(2)
    expect(requests[0].url).toBe('/token')
    expect(requests[0].method).toBe('POST')
    expect(requests[0].headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(Object.fromEntries(new URLSearchParams(requests[0].body))).toEqual({
      grant_type: 'refresh_token', client_id: 'fixture-client', client_secret: 'fixture-secret', refresh_token: 'fixture-refresh',
    })
    expect(requests[1].url).toBe('/v1/projects/fixture-project/locations/global/publishers/google/models')
    expect(requests[1].headers.authorization).toBe('Bearer fixture-access-token')
    expect(requests[1].body).toBe('')
  })

  test('CLOUDSDK_CONFIG ADC file is read when no explicit file is selected', async () => {
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS
    await mkdir(process.env.CLOUDSDK_CONFIG!, { recursive: true })
    await writeFile(gcpAdcPath(), JSON.stringify(userAdc))
    expect((await probe()).status).toBe('ok')
    expect(requests.length).toBe(2)
  })

  test('service_account signs an RSA JWT with the correct audience, scope and lifetime', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    await writeAdc({
      type: 'service_account', client_email: 'fixture@example.invalid',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    })
    const before = Math.floor(Date.now() / 1000)
    expect((await probe()).status).toBe('ok')
    const form = new URLSearchParams(requests[0].body)
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const [header, payload, signature] = form.get('assertion')!.split('.')
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    expect(claims.iss).toBe('fixture@example.invalid')
    expect(claims.aud).toBe(`${endpoint}/token`)
    expect(claims.scope).toBe('https://www.googleapis.com/auth/cloud-platform')
    expect(claims.iat).toBeGreaterThanOrEqual(before)
    expect(claims.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
    expect(claims.exp - claims.iat).toBe(3600)
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
    expect(requests[1].headers.authorization).toBe('Bearer fixture-access-token')
  })

  test('explicit access token bypasses an unreadable ADC file and token exchange', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = fixtureDir
    expect((await probeVertex({ apiKey: 'explicit-token', project: 'p', region: 'global', endpoint })).status).toBe('ok')
    expect(requests.length).toBe(1)
    expect(requests[0].headers.authorization).toBe('Bearer explicit-token')
  })

  test('project and region are checked before reading ADC or sending HTTP', async () => {
    expect((await probeVertex({ apiKey: '', endpoint })).detail).toContain('project and region')
    expect(requests.length).toBe(0)
  })

  test('missing explicit ADC file reports its path without falling back', async () => {
    await mkdir(process.env.CLOUDSDK_CONFIG!, { recursive: true })
    await writeFile(join(process.env.CLOUDSDK_CONFIG!, 'application_default_credentials.json'), JSON.stringify(userAdc))
    const result = await probe()
    expect(result.status).toBe('error')
    expect(result.detail).toContain(process.env.GOOGLE_APPLICATION_CREDENTIALS!)
    expect(result.detail).toContain('GOOGLE_APPLICATION_CREDENTIALS')
    expect(requests.length).toBe(0)
  })

  test('unreadable, malformed and non-object ADC files fail without disclosing contents', async () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = fixtureDir
    expect((await probe()).detail).toContain('Cannot read ADC file')
    process.env.GOOGLE_APPLICATION_CREDENTIALS = join(fixtureDir, 'adc.json')
    for (const contents of ['{"refresh_token":"never-print-this",', 'null', '[]', '"never-print-this"']) {
      await writeFile(process.env.GOOGLE_APPLICATION_CREDENTIALS, contents)
      const result = await probe()
      expect(result.status).toBe('error')
      expect(result.detail).not.toContain('never-print-this')
      expect(result.detail).toContain('JSON object')
    }
    expect(requests.length).toBe(0)
  })

  test('incomplete or unsupported credentials never send HTTP or expose their values', async () => {
    for (const data of [
      { ...userAdc, refresh_token: '' }, { ...userAdc, client_id: 42 }, { ...userAdc, client_secret: null },
      { type: 'external_account', token: 'never-print-this' }, { type: 'impersonated_service_account' },
      { type: 'never-print-this' }, { type: 'service_account', private_key: 'never-print-this' },
      { type: 'service_account', client_email: 'fixture@example.invalid', private_key: 'never-print-this' },
    ]) {
      await writeAdc(data)
      const result = await probe()
      expect(result.status).toBe('error')
      expect(result.detail).not.toContain('never-print-this')
    }
    expect(requests.length).toBe(0)
  })

  test('token exchange failures and malformed responses are errors with no Vertex call or secret echo', async () => {
    await writeAdc(userAdc)
    for (const [status, body] of [
      [400, '{"error_description":"fixture-refresh fixture-secret"}'],
      [200, 'fixture-refresh fixture-secret'], [200, 'null'], [200, '{}'],
      [200, '{"access_token":""}'], [200, '{"access_token":"bad token"}'],
    ] as const) {
      requests.length = 0
      handler = (_req, res) => { res.writeHead(status); res.end(body) }
      const result = await probe()
      expect(result.status).toBe('error')
      expect(result.detail).not.toContain('fixture-refresh')
      expect(result.detail).not.toContain('fixture-secret')
      expect(requests.length).toBe(1)
    }
  })

  test('token exchange redirects are not followed', async () => {
    await writeAdc(userAdc)
    handler = (_req, res) => { res.writeHead(307, { location: `${endpoint}/redirect` }); res.end() }
    expect((await probe()).status).toBe('error')
    expect(requests.length).toBe(1)
  })

  test('the probe deadline includes the ADC token exchange', async () => {
    await writeAdc(userAdc)
    handler = () => { /* Leave the fixture response pending until the probe aborts. */ }
    const result = await probe()
    expect(result.status).toBe('error')
    expect(result.detail).toContain('Timed out after 5000ms')
    expect(requests.length).toBe(1)
    server.closeAllConnections()
  }, 7000)
})
