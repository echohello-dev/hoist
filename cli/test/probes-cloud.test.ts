import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { probeAzure, probeBedrock, probeProvider, probeVertex, signBedrockRequest, vertexModelsUrl } from '../src/lib/probes'
import { findProvider } from '../src/lib/providers'
import { secretIdForProviderConfig } from '../src/lib/vault'

let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
  res.writeHead(200)
  res.end('{}')
}
const requests: { method?: string; url?: string; headers: IncomingMessage['headers'] }[] = []
const server = createServer((req, res) => {
  requests.push({ method: req.method, url: req.url, headers: req.headers })
  handler(req, res)
})
let endpoint = ''
const lastRequest = () => requests[requests.length - 1]
const fakeCreds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
const awsEnvKeys = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE']
const savedAwsEnv = new Map(awsEnvKeys.map((key) => [key, process.env[key]]))
let fixtureDir = ''

beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), 'hoist-cli-aws-'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  endpoint = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

beforeEach(async () => {
  for (const key of awsEnvKeys) delete process.env[key]
  process.env.AWS_SHARED_CREDENTIALS_FILE = join(fixtureDir, 'credentials')
  process.env.AWS_CONFIG_FILE = join(fixtureDir, 'config')
  await writeFile(process.env.AWS_SHARED_CREDENTIALS_FILE, '')
  await writeFile(process.env.AWS_CONFIG_FILE, '')
  handler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"modelSummaries":[]}')
  }
})

afterAll(async () => {
  server.close()
  for (const [key, value] of savedAwsEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(fixtureDir, { recursive: true, force: true })
})

describe('cli cloud probes (mocked HTTP, no live keys)', () => {
  test('vault sibling config secret ids match the app convention', () => {
    expect(secretIdForProviderConfig('vertex', 'project')).toBe('provider:vertex:project')
    expect(secretIdForProviderConfig('vertex', 'region')).toBe('provider:vertex:region')
  })

  test('aws no credentials returns invalid with AWS error', async () => {
    const r = await probeBedrock({ endpoint })
    expect(r.valid).toBe(false)
    expect(r.status).toBe('invalid')
    expect(r.detail).toContain('AWS error:')
  })

  test('aws mocked 200 returns ok and sends a SigV4 signed request', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"modelSummaries":[]}')
    }
    const before = requests.length
    const r = await probeBedrock({ credentials: fakeCreds, region: 'us-east-1', endpoint })
    expect(r.valid).toBe(true)
    expect(r.status).toBe('ok')
    expect(requests.length).toBe(before + 1)
    const req = lastRequest()
    expect(req.url).toBe('/foundation-models')
    expect(req.headers['x-amz-date']).toBeTruthy()
    const auth = String(req.headers.authorization ?? '')
    expect(auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/')).toBe(true)
    expect(auth).toContain('/us-east-1/bedrock/aws4_request')
    expect(/Signature=[0-9a-f]{64}/.test(auth)).toBe(true)
  })

  test('aws default shared profile signs a request using the shared config region', async () => {
    await writeFile(process.env.AWS_SHARED_CREDENTIALS_FILE!, '\uFEFF# Fixture only\r\n[default]\r\n aws_access_key_id = FILEEXAMPLE\r\naws_secret_access_key = fake/secret+value=\r\n; comment\r\n[other]\r\naws_access_key_id=OTHER\r\naws_secret_access_key=other-secret\r\n')
    await writeFile(process.env.AWS_CONFIG_FILE!, '[default]\nregion = eu-west-1\n')
    const r = await probeProvider(findProvider('bedrock')!, '', undefined, { endpoint })
    expect(r.status).toBe('ok')
    expect(lastRequest().headers.authorization).toContain('Credential=FILEEXAMPLE/')
    expect(lastRequest().headers.authorization).toContain('/eu-west-1/bedrock/aws4_request')
    expect(lastRequest().headers['x-amz-security-token']).toBeUndefined()
  })

  test('aws named shared profile includes its session token and matching config region', async () => {
    process.env.AWS_PROFILE = 'team-dev'
    await writeFile(process.env.AWS_SHARED_CREDENTIALS_FILE!, '[default]\naws_access_key_id=DEFAULT\naws_secret_access_key=default-secret\n[team-dev]\naws_access_key_id=TEAMEXAMPLE\naws_secret_access_key=team-secret\naws_session_token=fixture/token==\n')
    await writeFile(process.env.AWS_CONFIG_FILE!, '[default]\nregion=us-west-2\n[profile team-dev]\nregion=ap-southeast-2\n')
    expect((await probeBedrock({ endpoint })).status).toBe('ok')
    expect(lastRequest().headers.authorization).toContain('Credential=TEAMEXAMPLE/')
    expect(lastRequest().headers.authorization).toContain('/ap-southeast-2/bedrock/aws4_request')
    expect(lastRequest().headers['x-amz-security-token']).toBe('fixture/token==')
  })

  test('aws environment credentials and region win over shared files', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'ENVEXAMPLE'
    process.env.AWS_SECRET_ACCESS_KEY = 'env-secret'
    process.env.AWS_SESSION_TOKEN = 'env-token'
    process.env.AWS_REGION = 'eu-west-2'
    process.env.AWS_DEFAULT_REGION = 'eu-west-3'
    // Directories fail if read, proving the environment bypasses both files.
    process.env.AWS_SHARED_CREDENTIALS_FILE = fixtureDir
    process.env.AWS_CONFIG_FILE = fixtureDir
    expect((await probeBedrock({ endpoint })).status).toBe('ok')
    expect(lastRequest().headers.authorization).toContain('Credential=ENVEXAMPLE/')
    expect(lastRequest().headers.authorization).toContain('/eu-west-2/bedrock/aws4_request')
    expect(lastRequest().headers['x-amz-security-token']).toBe('env-token')
  })

  test('aws explicit credentials and region win over the environment', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'ENVEXAMPLE'
    process.env.AWS_SECRET_ACCESS_KEY = 'env-secret'
    process.env.AWS_SESSION_TOKEN = 'env-token'
    process.env.AWS_REGION = 'eu-west-2'
    expect((await probeBedrock({ credentials: fakeCreds, region: 'ap-south-1', endpoint })).status).toBe('ok')
    expect(lastRequest().headers.authorization).toContain('Credential=AKIDEXAMPLE/')
    expect(lastRequest().headers.authorization).toContain('/ap-south-1/bedrock/aws4_request')
    expect(lastRequest().headers['x-amz-security-token']).toBeUndefined()
  })

  test('aws default region environment wins over config', async () => {
    process.env.AWS_DEFAULT_REGION = 'ca-central-1'
    await writeFile(process.env.AWS_CONFIG_FILE!, '[default]\nregion=eu-west-1\n')
    await probeBedrock({ credentials: fakeCreds, endpoint })
    expect(lastRequest().headers.authorization).toContain('/ca-central-1/bedrock/aws4_request')
  })

  test('aws named profile does not inherit credentials or region from default', async () => {
    process.env.AWS_PROFILE = 'absent'
    await writeFile(process.env.AWS_SHARED_CREDENTIALS_FILE!, '[default]\naws_access_key_id=DEFAULT\naws_secret_access_key=default-secret\n')
    await writeFile(process.env.AWS_CONFIG_FILE!, '[default]\nregion=eu-west-1\n')
    const before = requests.length
    expect((await probeBedrock({ endpoint })).status).toBe('invalid')
    expect(requests.length).toBe(before)
    await probeBedrock({ credentials: fakeCreds, endpoint })
    expect(lastRequest().headers.authorization).toContain('/us-east-1/bedrock/aws4_request')
  })

  test('aws partial environment falls back to a complete file profile without mixing tokens', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'INCOMPLETE'
    process.env.AWS_SESSION_TOKEN = 'wrong-token'
    await writeFile(process.env.AWS_SHARED_CREDENTIALS_FILE!, '[default]\naws_access_key_id=FILEEXAMPLE\naws_secret_access_key=file-secret\n')
    expect((await probeBedrock({ endpoint })).status).toBe('ok')
    expect(lastRequest().headers.authorization).toContain('Credential=FILEEXAMPLE/')
    expect(lastRequest().headers['x-amz-security-token']).toBeUndefined()
  })

  test('aws missing files give no credentials and region falls back to us-east-1', async () => {
    await rm(process.env.AWS_SHARED_CREDENTIALS_FILE!)
    await rm(process.env.AWS_CONFIG_FILE!)
    expect((await probeBedrock({ endpoint })).detail).toContain('NoCredentialProviders')
    await probeBedrock({ credentials: fakeCreds, endpoint })
    expect(lastRequest().headers.authorization).toContain('/us-east-1/bedrock/aws4_request')
  })

  test('aws default file paths resolve under an isolated home', async () => {
    await mkdir(join(fixtureDir, '.aws'), { recursive: true })
    await writeFile(join(fixtureDir, '.aws', 'credentials'), '[default]\naws_access_key_id=HOMEEXAMPLE\naws_secret_access_key=home-secret\n')
    await writeFile(join(fixtureDir, '.aws', 'config'), '[default]\nregion=eu-north-1\n')
    const env = { ...process.env, HOME: fixtureDir, USERPROFILE: fixtureDir }
    delete env.AWS_SHARED_CREDENTIALS_FILE
    delete env.AWS_CONFIG_FILE
    const moduleUrl = new URL('../src/lib/aws-credentials.ts', import.meta.url).href
    const child = Bun.spawn([process.execPath, '-e', `import { resolveAwsCredentials, resolveAwsRegion } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify({ credentials: await resolveAwsCredentials(), region: await resolveAwsRegion() }))`], {
      env, stdout: 'pipe', stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect(stderr).toBe('')
    expect(code).toBe(0)
    expect(JSON.parse(stdout)).toEqual({ credentials: { accessKeyId: 'HOMEEXAMPLE', secretAccessKey: 'home-secret' }, region: 'eu-north-1' })
  })

  test('aws incomplete file credentials do not send HTTP or expose the secret', async () => {
    await writeFile(process.env.AWS_SHARED_CREDENTIALS_FILE!, '[default]\naws_secret_access_key=never-print-this\n')
    const before = requests.length
    const r = await probeBedrock({ endpoint })
    expect(r.status).toBe('invalid')
    expect(r.detail).not.toContain('never-print-this')
    expect(requests.length).toBe(before)
  })

  test('aws unreadable credentials and config return configuration errors without HTTP', async () => {
    const directory = join(fixtureDir, 'directory')
    await mkdir(directory, { recursive: true })
    const before = requests.length
    process.env.AWS_SHARED_CREDENTIALS_FILE = directory
    const credentialsError = await probeBedrock({ endpoint })
    expect(credentialsError.status).toBe('error')
    expect(credentialsError.detail).toContain('Cannot read AWS profile file')
    process.env.AWS_CONFIG_FILE = directory
    const configError = await probeBedrock({ credentials: fakeCreds, endpoint })
    expect(configError.status).toBe('error')
    expect(requests.length).toBe(before)
  })

  test('aws mocked 403 surfaces the AWS error code', async () => {
    handler = (_req, res) => {
      res.writeHead(403, { 'content-type': 'application/xml' })
      res.end('<Error><Code>AccessDeniedException</Code><Message>not entitled</Message></Error>')
    }
    const r = await probeBedrock({ credentials: fakeCreds, region: 'us-east-1', endpoint })
    expect(r.valid).toBe(false)
    expect(r.status).toBe('invalid')
    expect(r.detail).toContain('AWS error: AccessDeniedException')
  })

  test('aws SigV4 signature is deterministic for a fixed clock', () => {
    const now = new Date('2026-01-02T03:04:05Z')
    const a = signBedrockRequest({ endpoint: 'https://bedrock.us-east-1.amazonaws.com', region: 'us-east-1', credentials: fakeCreds, now })
    const b = signBedrockRequest({ endpoint: 'https://bedrock.us-east-1.amazonaws.com', region: 'us-east-1', credentials: fakeCreds, now })
    expect(a.headers.Authorization).toBe(b.headers.Authorization)
  })

  test('gcp missing project and region returns error without HTTP', async () => {
    const before = requests.length
    const r = await probeVertex({ apiKey: 'ya29.fake-token' })
    expect(r.valid).toBe(false)
    expect(r.status).toBe('error')
    expect(r.detail).toContain('project and region')
    expect(requests.length).toBe(before)
  })

  test('gcp mocked 200 returns ok with project and region in the path', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"models":[]}')
    }
    const r = await probeVertex({ apiKey: 'ya29.fake-token', project: 'my-project', region: 'us-central1', endpoint })
    expect(r.valid).toBe(true)
    expect(lastRequest().url).toBe('/v1/projects/my-project/locations/us-central1/publishers/google/models')
    expect(lastRequest().headers.authorization).toBe('Bearer ya29.fake-token')
    expect(vertexModelsUrl('p', 'global')).toBe(
      'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models',
    )
  })

  test('azure missing endpoint returns error, mocked 200 validates', async () => {
    const noEndpoint = await probeAzure({ apiKey: 'fake-key' })
    expect(noEndpoint.valid).toBe(false)
    expect(noEndpoint.detail).toContain('endpoint')
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"data":[]}')
    }
    const r = await probeAzure({ apiKey: 'fake-key', baseUrl: endpoint })
    expect(r.valid).toBe(true)
    expect(lastRequest().url).toBe('/openai/deployments?api-version=2024-02-01')
    expect(lastRequest().headers['api-key']).toBe('fake-key')
  })

  test('probeProvider dispatches cloud kinds instead of No probe implemented', async () => {
    const bedrock = findProvider('bedrock')
    const vertex = findProvider('vertex')
    const azure = findProvider('azure-openai')
    expect(bedrock).toBeTruthy()
    expect(vertex).toBeTruthy()
    expect(azure).toBeTruthy()
    const b = await probeProvider(bedrock!, '', undefined, { endpoint })
    expect(b.detail).toContain('AWS error:')
    const v = await probeProvider(vertex!, 'ya29.fake-token')
    expect(v.detail).toContain('project and region')
    const a = await probeProvider(azure!, 'fake-key')
    expect(a.detail).toContain('endpoint')
    const withConfig = await probeProvider(vertex!, 'ya29.fake-token', undefined, {
      project: 'my-project',
      region: 'us-central1',
      endpoint,
    })
    expect(withConfig.valid).toBe(true)
  })
})
