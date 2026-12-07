#!/usr/bin/env node
/**
 * Unit tests for src/main/probes/{aws,gcp,azure}.ts (via dist build).
 * All HTTP is mocked with a local fixture server. No live provider keys.
 */
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { createHash, verify, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
for (const rel of ['dist/main/probes/aws.js', 'dist/main/probes/gcp.js', 'dist/main/probes/azure.js', 'dist/main/probes/index.js']) {
  if (!existsSync(join(root, rel))) {
    console.error(`${rel} missing - run npm run build:main first`)
    process.exit(1)
  }
}

const require = createRequire(import.meta.url)
const { probeBedrock, signBedrockRequest, parseAwsError, parseAwsIni, resolveAwsCredentials, resolveAwsRegion } = require(join(root, 'dist/main/probes/aws.js'))
const { probeVertex, vertexModelsUrl, resolveGoogleAdc, googleApplicationCredentialsPath, googleAdcCandidatePaths, serviceAccountAssertion } = require(join(root, 'dist/main/probes/gcp.js'))
const { probeAzure } = require(join(root, 'dist/main/probes/azure.js'))
const { runProbe } = require(join(root, 'dist/main/probes/index.js'))

let failed = 0
function assert(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed++
    console.error(`  ✗ ${msg}`)
  }
}

// Deterministic fixture server: handler swapped per case, requests recorded.
let handler = (_req, res) => { res.writeHead(200); res.end('{}') }
const requests = []
const server = createServer((req, res) => {
  if (req.method === 'POST') {
    // Token exchanges post a form body, so record it for assertions.
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      handler(req, res)
    })
    return
  }
  requests.push({ method: req.method, url: req.url, headers: req.headers })
  handler(req, res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const endpoint = `http://127.0.0.1:${server.address().port}`
const lastRequest = () => requests[requests.length - 1]
const requestsTo = (path) => requests.filter((q) => q.url === path)

// Keep the AWS env chain empty unless a case sets it explicitly.
const savedEnv = { ...process.env }
const AWS_ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_SSO',
  'AWS_ENDPOINT_URL_SSO_OIDC',
  'AWS_ENDPOINT_URL_STS',
  'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS',
]
for (const key of AWS_ENV_KEYS) {
  delete process.env[key]
}

const fakeCreds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }

// Fixture AWS files. Nothing here is a real credential.
const awsFixtureDir = mkdtempSync(join(tmpdir(), 'hoist-aws-'))
const awsCredentialsFile = join(awsFixtureDir, 'credentials')
const awsConfigFile = join(awsFixtureDir, 'config')
writeFileSync(
  awsCredentialsFile,
  [
    '# hoist test fixture',
    '[default]',
    'aws_access_key_id = AKIDDEFAULT',
    'aws_secret_access_key = default-secret',
    '',
    '[profile prod]',
    'aws_access_key_id = AKIDPROD',
    'aws_secret_access_key = prod-secret',
    'aws_session_token = prod-session-token',
    '',
  ].join('\n'),
)
writeFileSync(
  awsConfigFile,
  ['[default]', 'region = ap-southeast-2', '', '[profile prod]', 'region = eu-west-1', ''].join('\n'),
)
const missingAwsFile = join(awsFixtureDir, 'no-such-credentials')

// Keep the Google application default credentials out of the way.
const googleEnvKeys = ['GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_CONFIG']
for (const key of googleEnvKeys) {
  delete process.env[key]
}
const googleFixtureDir = mkdtempSync(join(tmpdir(), 'hoist-gcp-'))
const missingGoogleFile = join(googleFixtureDir, 'no-such-credentials.json')
process.env.GOOGLE_APPLICATION_CREDENTIALS = missingGoogleFile

// AWS: unconfigured credential chain.
{
  process.env.AWS_SHARED_CREDENTIALS_FILE = missingAwsFile
  process.env.AWS_CONFIG_FILE = missingAwsFile
  const r = await probeBedrock({ endpoint })
  assert(r.valid === false && r.status === 'invalid', 'aws no credentials returns invalid')
  assert(r.detail.includes('AWS error:'), 'aws no credentials detail carries AWS error')
}

// AWS: signed request validates against a mocked 200.
{
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"modelSummaries":[]}') }
  const before = requests.length
  const r = await probeBedrock({ credentials: fakeCreds, region: 'us-east-1', endpoint })
  assert(r.valid === true && r.status === 'ok', 'aws mocked 200 returns ok')
  assert(requests.length === before + 1, 'aws probe hit the fixture server once')
  const req = lastRequest()
  assert(req.url === '/foundation-models', 'aws request path is /foundation-models')
  assert(req.headers['x-amz-date'], 'aws request carries x-amz-date')
  const auth = req.headers.authorization ?? ''
  assert(auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/'), 'aws Authorization uses SigV4 credential scope')
  assert(auth.includes('/us-east-1/bedrock/aws4_request'), 'aws credential scope names region and bedrock service')
  assert(/Signature=[0-9a-f]{64}/.test(auth), 'aws Authorization carries a hex signature')
}

// AWS: mocked 403 XML error surfaces the AWS error code.
{
  handler = (_req, res) => {
    res.writeHead(403, { 'content-type': 'application/xml' })
    res.end('<Error><Code>AccessDeniedException</Code><Message>not entitled</Message></Error>')
  }
  const r = await probeBedrock({ credentials: fakeCreds, region: 'us-east-1', endpoint })
  assert(r.valid === false && r.status === 'invalid', 'aws mocked 403 returns invalid')
  assert(r.detail.includes('AWS error: AccessDeniedException'), 'aws detail surfaces the AWS error code')
  assert(r.detail.includes('not entitled'), 'aws detail surfaces the AWS error message')
}

// AWS: signing is deterministic for a fixed clock and secret-sensitive.
{
  const now = new Date('2026-01-02T03:04:05Z')
  const a = signBedrockRequest({ endpoint: 'https://bedrock.us-east-1.amazonaws.com', region: 'us-east-1', credentials: fakeCreds, now })
  const b = signBedrockRequest({ endpoint: 'https://bedrock.us-east-1.amazonaws.com', region: 'us-east-1', credentials: fakeCreds, now })
  assert(a.headers.Authorization === b.headers.Authorization, 'aws SigV4 signature is deterministic for a fixed clock')
  const c = signBedrockRequest({ endpoint: 'https://bedrock.us-east-1.amazonaws.com', region: 'us-east-1', credentials: { ...fakeCreds, secretAccessKey: 'other-secret' }, now })
  assert(c.headers.Authorization !== a.headers.Authorization, 'aws SigV4 signature changes with the secret')
  const parsed = parseAwsError('<Error><Code>ValidationException</Code><Message>bad</Message></Error>')
  assert(parsed.code === 'ValidationException' && parsed.message === 'bad', 'parseAwsError reads XML code and message')
}

// AWS: the ini parser reads sections, ignores comments and lower-cases keys.
{
  const sections = parseAwsIni(['; a comment', '[default]', 'aws_access_key_id = AKID1', 'region=us-west-2', '', '# comment', '[profile prod]', 'aws_session_token = tok'].join('\n'))
  assert(sections.default?.aws_access_key_id === 'AKID1', 'parseAwsIni reads a section value')
  assert(sections.default?.region === 'us-west-2', 'parseAwsIni handles a value without spaces around =')
  assert(sections['profile prod']?.aws_session_token === 'tok', 'parseAwsIni keeps a bracketed profile section')
  assert(Object.keys(sections).length === 2, 'parseAwsIni skips comments and blank lines')
}

// AWS: the shared credentials file supplies credentials when the env chain is empty.
{
  process.env.AWS_SHARED_CREDENTIALS_FILE = awsCredentialsFile
  process.env.AWS_CONFIG_FILE = awsConfigFile
  delete process.env.AWS_PROFILE
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"modelSummaries":[]}') }
  const r = await probeBedrock({ endpoint })
  assert(r.valid === true && r.status === 'ok', 'aws shared credentials file returns ok')
  assert(r.detail.includes('shared credentials file, profile "default"'), 'aws detail names the credential source and profile')
  const auth = lastRequest().headers.authorization ?? ''
  assert(auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIDDEFAULT/'), 'aws signs with the shared credentials file access key')
  assert(auth.includes('/ap-southeast-2/bedrock/aws4_request'), 'aws region falls back to the shared config file')
  assert(lastRequest().headers['x-amz-security-token'] === undefined, 'aws default profile sends no session token')
}

// AWS: AWS_PROFILE selects the named profile, including its session token.
{
  process.env.AWS_PROFILE = 'prod'
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"modelSummaries":[]}') }
  const r = await probeBedrock({ endpoint })
  assert(r.valid === true && r.status === 'ok', 'aws AWS_PROFILE returns ok')
  assert(r.detail.includes('profile "prod"'), 'aws detail names the selected profile')
  const auth = lastRequest().headers.authorization ?? ''
  assert(auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIDPROD/'), 'aws signs with the selected profile access key')
  assert(auth.includes('/eu-west-1/bedrock/aws4_request'), 'aws region follows the selected profile in the config file')
  assert(lastRequest().headers['x-amz-security-token'] === 'prod-session-token', 'aws sends the profile session token')
  delete process.env.AWS_PROFILE
}

// AWS: environment credentials take priority over the shared credentials file.
{
  process.env.AWS_ACCESS_KEY_ID = 'AKIDENV'
  process.env.AWS_SECRET_ACCESS_KEY = 'env-secret'
  const resolved = await resolveAwsCredentials()
  assert(resolved?.credentials.accessKeyId === 'AKIDENV', 'aws env chain wins over the shared credentials file')
  assert(resolved?.source === 'env', 'aws resolution reports the env source')
  delete process.env.AWS_ACCESS_KEY_ID
  delete process.env.AWS_SECRET_ACCESS_KEY
}

// AWS: region resolution order and the missing-file fallback.
{
  process.env.AWS_REGION = 'us-east-2'
  assert(resolveAwsRegion() === 'us-east-2', 'aws AWS_REGION wins over the shared config file')
  delete process.env.AWS_REGION
  process.env.AWS_DEFAULT_REGION = 'us-west-1'
  assert(resolveAwsRegion() === 'us-west-1', 'aws AWS_DEFAULT_REGION wins over the shared config file')
  delete process.env.AWS_DEFAULT_REGION
  assert(resolveAwsRegion() === 'ap-southeast-2', 'aws region falls back to the shared config file')
  process.env.AWS_CONFIG_FILE = missingAwsFile
  assert(resolveAwsRegion() === 'us-east-1', 'aws region falls back to us-east-1 with no config file')
  process.env.AWS_CONFIG_FILE = awsConfigFile
  process.env.AWS_SHARED_CREDENTIALS_FILE = missingAwsFile
  assert(await resolveAwsCredentials() === null, 'aws resolution returns null with no credentials anywhere')
  process.env.AWS_SHARED_CREDENTIALS_FILE = awsCredentialsFile
}

// AWS: exercise the SDK's real SSO profile and token loading against the local server.
{
  const startUrl = 'https://fixture.awsapps.com/start'
  const ssoSettings = `sso_start_url = ${startUrl}\nsso_region = us-east-1`
  const profileSettings = 'region = ap-southeast-2\nsso_account_id = 123456789012\nsso_role_name = BedrockReadOnly'
  const roleArn = 'arn:aws:iam::123456789012:role/BedrockProbe'
  const roleSettings = `region = ap-southeast-2\nrole_arn = ${roleArn}\nrole_session_name = hoist-fixture`
  const ssoConfigFile = join(awsFixtureDir, 'sso-config')
  writeFileSync(ssoConfigFile, `[default]
${profileSettings}
${ssoSettings}

[profile fixture]
${profileSettings}
sso_session = fixture-session

[sso-session fixture-session]
${ssoSettings}

[profile signed-out]
${profileSettings}
sso_session = missing-session

[sso-session missing-session]
${ssoSettings}

[profile role-static]
${roleSettings}
source_profile = default

[profile role-sso]
${roleSettings}
source_profile = fixture
`)
  const cacheDir = join(awsFixtureDir, '.aws', 'sso', 'cache')
  mkdirSync(cacheDir, { recursive: true })
  const accessToken = 'fixture-sso-access-token'
  for (const cacheId of [startUrl, 'fixture-session']) {
    const cacheKey = createHash('sha1').update(cacheId).digest('hex')
    writeFileSync(join(cacheDir, `${cacheKey}.json`), JSON.stringify({
      accessToken,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }))
  }

  process.env.HOME = awsFixtureDir
  process.env.USERPROFILE = awsFixtureDir
  process.env.AWS_CONFIG_FILE = ssoConfigFile
  process.env.AWS_ENDPOINT_URL = endpoint
  let rejectSso = false
  let rejectRole = false
  const rejectedRoleDetail = 'fixture-private-sts-detail'
  handler = (req, res) => {
    if (req.method === 'POST' && req.url === '/') {
      res.setHeader('content-type', 'text/xml')
      if (rejectRole) {
        res.writeHead(403)
        res.end(`<ErrorResponse><Error><Code>AccessDenied</Code><Message>${rejectedRoleDetail}</Message></Error></ErrorResponse>`)
        return
      }
      res.end(`<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
        <AssumeRoleResult><Credentials>
          <AccessKeyId>ROLEFIXTURE</AccessKeyId>
          <SecretAccessKey>fixture-role-secret</SecretAccessKey>
          <SessionToken>fixture-role-session</SessionToken>
          <Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration>
        </Credentials></AssumeRoleResult>
      </AssumeRoleResponse>`)
      return
    }
    res.setHeader('content-type', 'application/json')
    if (new URL(req.url, endpoint).pathname === '/federation/credentials') {
      if (rejectSso) {
        res.writeHead(401)
        res.end(JSON.stringify({ message: `Rejected ${accessToken}` }))
        return
      }
      res.end(JSON.stringify({ roleCredentials: {
        accessKeyId: 'SSOFIXTURE',
        secretAccessKey: 'fixture-secret-key',
        sessionToken: 'fixture-bedrock-session',
        expiration: Date.now() + 3_600_000,
      } }))
      return
    }
    res.end('{"modelSummaries":[]}')
  }

  process.env.AWS_PROFILE = 'default'
  const beforeStatic = requests.length
  const fromFile = await probeBedrock({ endpoint })
  assert(fromFile.status === 'ok' && requests.length === beforeStatic + 1 &&
    lastRequest().headers.authorization?.includes('Credential=AKIDDEFAULT/'), 'aws shared-file credentials bypass a configured SSO profile')

  for (const [profile, sourceKey, label] of [
    ['role-static', 'AKIDDEFAULT', 'a static source profile'],
    ['role-sso', 'SSOFIXTURE', 'an IAM Identity Center source profile'],
  ]) {
    process.env.AWS_PROFILE = profile
    const before = requests.length
    const result = await probeBedrock({ endpoint })
    const probeRequests = requests.slice(before)
    if (profile === 'role-sso') {
      const sso = probeRequests.shift()
      assert(sso?.url.startsWith('/federation/credentials?') &&
        sso.headers['x-amz-sso_bearer_token'] === accessToken, 'aws exchanges the cached SSO token before assuming the role')
    }
    const [sts, bedrock] = probeRequests
    const form = new URLSearchParams(sts?.body)
    assert(probeRequests.length === 2 && sts?.url === '/' && form.get('Action') === 'AssumeRole' &&
      form.get('RoleArn') === roleArn && sts.headers.authorization?.includes(`Credential=${sourceKey}/`), `aws signs AssumeRole with credentials from ${label}`)
    assert(result.valid && result.status === 'ok' && result.detail.includes(`assumed AWS role, profile "${profile}"`) &&
      bedrock?.url === '/foundation-models' && /Credential=ROLEFIXTURE\/\d{8}\/ap-southeast-2\/bedrock\/aws4_request/.test(bedrock.headers.authorization ?? '') &&
      bedrock.headers['x-amz-security-token'] === 'fixture-role-session', `aws validates Bedrock with assumed role credentials from ${label}`)
  }

  process.env.AWS_PROFILE = 'role-static'
  rejectRole = true
  const beforeDeniedRole = requests.length
  const deniedRole = await probeBedrock({ endpoint })
  assert(!deniedRole.valid && deniedRole.status === 'invalid' && deniedRole.detail.includes('sts:AssumeRole permission') &&
    !deniedRole.detail.includes(rejectedRoleDetail) && requests.length === beforeDeniedRole + 1 && lastRequest().url === '/',
  'aws rejected AssumeRole hides the response and skips Bedrock')

  process.env.AWS_SHARED_CREDENTIALS_FILE = missingAwsFile
  for (const [profile, label] of [['fixture', 'named SSO session'], ['default', 'legacy SSO profile']]) {
    process.env.AWS_PROFILE = profile
    const before = requests.length
    const result = await probeBedrock({ endpoint })
    const [sso, bedrock] = requests.slice(before)
    assert(result.valid && result.status === 'ok' && result.detail.includes(`AWS IAM Identity Center, profile "${profile}"`), `aws validates Bedrock with a ${label}`)
    const ssoUrl = new URL(sso?.url ?? '/', endpoint)
    assert(requests.length === before + 2 && ssoUrl.pathname === '/federation/credentials' &&
      ssoUrl.searchParams.get('account_id') === '123456789012' && ssoUrl.searchParams.get('role_name') === 'BedrockReadOnly' &&
      sso.headers['x-amz-sso_bearer_token'] === accessToken, `aws exchanges the cached token from a ${label}`)
    assert(bedrock?.url === '/foundation-models' && /Credential=SSOFIXTURE\/\d{8}\/ap-southeast-2\/bedrock\/aws4_request/.test(bedrock.headers.authorization ?? '') &&
      bedrock.headers['x-amz-security-token'] === 'fixture-bedrock-session' && !bedrock.headers['x-amz-sso_bearer_token'], `aws signs Bedrock with temporary credentials from a ${label}`)
  }

  const signInHint = 'run `aws sso login` for that profile'
  process.env.AWS_PROFILE = 'signed-out'
  const beforeMissing = requests.length
  const missing = await runProbe({ providerId: 'bedrock', apiKey: '' })
  assert(!missing.valid && missing.status === 'invalid' && missing.detail.includes(signInHint) &&
    requests.length === beforeMissing, 'aws missing SSO session prompts for sign-in without HTTP')

  process.env.AWS_PROFILE = 'fixture'
  rejectSso = true
  const beforeRejected = requests.length
  const rejected = await probeBedrock({ endpoint })
  assert(!rejected.valid && rejected.status === 'invalid' && rejected.detail.includes(signInHint) &&
    !rejected.detail.includes(accessToken) && requests.length === beforeRejected + 1 &&
    new URL(lastRequest().url, endpoint).pathname === '/federation/credentials', 'aws rejected SSO exchange hides the response and skips Bedrock')

  rejectSso = false
  writeFileSync(ssoConfigFile, readFileSync(ssoConfigFile, 'utf8').replaceAll('BedrockReadOnly', 'BedrockUpdatedRole'))
  const beforeRetry = requests.length
  const retry = await probeBedrock({ endpoint })
  assert(retry.status === 'ok' && requests.length === beforeRetry + 2 &&
    new URL(requests[beforeRetry].url, endpoint).searchParams.get('role_name') === 'BedrockUpdatedRole', 'aws retries with edits to the SSO profile')

  for (const key of ['HOME', 'USERPROFILE']) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  delete process.env.AWS_ENDPOINT_URL
  delete process.env.AWS_PROFILE
  process.env.AWS_CONFIG_FILE = awsConfigFile
  process.env.AWS_SHARED_CREDENTIALS_FILE = awsCredentialsFile
}

// GCP: project and region are required before any HTTP call.
{
  const before = requests.length
  const r = await probeVertex({ apiKey: 'ya29.fake-token' })
  assert(r.valid === false && r.status === 'error', 'gcp missing project and region returns error')
  assert(r.detail.includes('project and region'), 'gcp missing config detail names project and region')
  assert(requests.length === before, 'gcp missing config makes no HTTP request')
  const noToken = await probeVertex({ apiKey: '', project: 'my-project', region: 'us-central1', endpoint })
  assert(noToken.valid === false && noToken.status === 'error', 'gcp missing token and missing ADC returns error')
}

// GCP: mocked 200 validates, mocked 403 surfaces the Google error.
{
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"models":[]}') }
  const r = await probeVertex({ apiKey: 'ya29.fake-token', project: 'my-project', region: 'us-central1', endpoint })
  assert(r.valid === true && r.status === 'ok', 'gcp mocked 200 returns ok')
  const req = lastRequest()
  assert(req.url === '/v1/projects/my-project/locations/us-central1/publishers/google/models', 'gcp request path carries project and region')
  assert(req.headers.authorization === 'Bearer ya29.fake-token', 'gcp request sends the Bearer token')

  handler = (_req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end('{"error":{"status":"PERMISSION_DENIED","message":"Permission denied"}}')
  }
  const denied = await probeVertex({ apiKey: 'ya29.fake-token', project: 'my-project', region: 'us-central1', endpoint })
  assert(denied.valid === false && denied.status === 'invalid', 'gcp mocked 403 returns invalid')
  assert(denied.detail.includes('PERMISSION_DENIED'), 'gcp detail surfaces the Google error status')
  assert(
    vertexModelsUrl('p', 'global') === 'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models',
    'gcp global region uses the global aiplatform host',
  )
}

// GCP: the application default credentials path honours the env override and the gcloud config directory.
{
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS
  delete process.env.CLOUDSDK_CONFIG
  assert(
    googleApplicationCredentialsPath('/home/hoist') === join('/home/hoist', '.config', 'gcloud', 'application_default_credentials.json'),
    'gcp ADC path defaults to the gcloud config directory',
  )
  process.env.CLOUDSDK_CONFIG = join(googleFixtureDir, 'gcloud')
  assert(
    googleApplicationCredentialsPath('/home/hoist') === join(googleFixtureDir, 'gcloud', 'application_default_credentials.json'),
    'gcp ADC path honours CLOUDSDK_CONFIG',
  )
  process.env.GOOGLE_APPLICATION_CREDENTIALS = join(googleFixtureDir, 'explicit.json')
  assert(
    googleApplicationCredentialsPath('/home/hoist') === join(googleFixtureDir, 'explicit.json'),
    'gcp ADC path honours GOOGLE_APPLICATION_CREDENTIALS',
  )
  const candidates = googleAdcCandidatePaths('/home/hoist')
  assert(candidates.includes(join(googleFixtureDir, 'explicit.json')), 'gcp candidate paths include the env override')
  assert(candidates.includes(join(googleFixtureDir, 'gcloud', 'application_default_credentials.json')), 'gcp candidate paths include the gcloud default')
}

// GCP: the ADC reader separates a missing file from an unusable one.
{
  const missing = resolveGoogleAdc(missingGoogleFile)
  assert(missing.status === 'missing', 'gcp ADC reader reports a missing file')

  const badJsonFile = join(googleFixtureDir, 'bad-json.json')
  writeFileSync(badJsonFile, 'not json at all')
  const badJson = resolveGoogleAdc(badJsonFile)
  assert(badJson.status === 'invalid' && badJson.reason.includes('not valid JSON'), 'gcp ADC reader reports invalid JSON')

  const externalFile = join(googleFixtureDir, 'external.json')
  writeFileSync(externalFile, JSON.stringify({ type: 'external_account', audience: '//iam.googleapis.com/x' }))
  const external = resolveGoogleAdc(externalFile)
  assert(external.status === 'invalid' && external.reason.includes('external_account'), 'gcp ADC reader rejects an unsupported credential type')

  const incompleteFile = join(googleFixtureDir, 'incomplete.json')
  writeFileSync(incompleteFile, JSON.stringify({ type: 'authorized_user', client_id: 'only-the-id' }))
  const incomplete = resolveGoogleAdc(incompleteFile)
  assert(incomplete.status === 'invalid' && incomplete.reason.includes('client_secret'), 'gcp ADC reader names the missing authorized_user fields')
}

// GCP: an authorized_user credential is exchanged for an access token.
{
  const authorizedUserFile = join(googleFixtureDir, 'authorized_user.json')
  writeFileSync(
    authorizedUserFile,
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'client-id.apps.googleusercontent.com',
      client_secret: 'client-secret',
      refresh_token: 'refresh-token',
    }),
  )
  process.env.GOOGLE_APPLICATION_CREDENTIALS = authorizedUserFile
  const resolution = resolveGoogleAdc()
  assert(resolution.status === 'ok' && resolution.credential.type === 'authorized_user', 'gcp ADC reader returns an authorized_user credential')
  assert(resolution.credential.clientId === 'client-id.apps.googleusercontent.com', 'gcp ADC reader maps client_id')
  assert(resolution.credential.refreshToken === 'refresh-token', 'gcp ADC reader maps refresh_token')

  handler = (req, res) => {
    if (req.url === '/token') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'ya29.adc-token', expires_in: 3599 }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"models":[]}')
  }
  const r = await probeVertex({ apiKey: '', project: 'my-project', region: 'us-central1', endpoint, tokenEndpoint: `${endpoint}/token` })
  assert(r.valid === true && r.status === 'ok', 'gcp authorized_user ADC validates against the fixture endpoint')
  assert(r.detail.includes('application default credentials'), 'gcp detail names the ADC source')

  const tokenRequest = requestsTo('/token').pop()
  const tokenBody = new URLSearchParams(tokenRequest.body)
  assert(tokenBody.get('grant_type') === 'refresh_token', 'gcp authorized_user exchange uses the refresh_token grant')
  assert(tokenBody.get('client_id') === 'client-id.apps.googleusercontent.com', 'gcp authorized_user exchange sends the client id')
  assert(tokenBody.get('refresh_token') === 'refresh-token', 'gcp authorized_user exchange sends the refresh token')
  const modelsRequest = requests.filter((q) => q.url.includes('/publishers/google/models')).pop()
  assert(modelsRequest.headers.authorization === 'Bearer ya29.adc-token', 'gcp probe sends the ADC access token as the Bearer token')
}

// GCP: a failing token exchange is a clear error and echoes no credential material.
{
  process.env.GOOGLE_APPLICATION_CREDENTIALS = join(googleFixtureDir, 'authorized_user.json')
  handler = (req, res) => {
    if (req.url === '/token') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Bad Request' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"models":[]}')
  }
  const r = await probeVertex({ apiKey: '', project: 'my-project', region: 'us-central1', endpoint, tokenEndpoint: `${endpoint}/token` })
  assert(r.valid === false && r.status === 'error', 'gcp token exchange failure returns error')
  assert(r.detail.includes('invalid_grant'), 'gcp token exchange failure names the OAuth error')
  assert(!r.detail.includes('refresh-token'), 'gcp token exchange failure echoes no credential material')
  assert(!r.detail.includes('client-secret'), 'gcp token exchange failure echoes no client secret')
}

// GCP: a service_account credential signs a JWT assertion and exchanges it for an access token.
{
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const serviceAccountFile = join(googleFixtureDir, 'service_account.json')
  writeFileSync(
    serviceAccountFile,
    JSON.stringify({
      type: 'service_account',
      client_email: 'hoist@my-project.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
  )
  process.env.GOOGLE_APPLICATION_CREDENTIALS = serviceAccountFile
  const resolution = resolveGoogleAdc()
  assert(resolution.status === 'ok' && resolution.credential.type === 'service_account', 'gcp ADC reader returns a service_account credential')

  const now = new Date('2026-05-06T07:08:09Z')
  const assertion = serviceAccountAssertion(resolution.credential, 'https://oauth2.googleapis.com/token', now)
  const [headerPart, claimsPart, signaturePart] = assertion.split('.')
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'))
  const claims = JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8'))
  assert(header.alg === 'RS256' && header.typ === 'JWT', 'gcp service account assertion carries an RS256 JWT header')
  assert(claims.iss === 'hoist@my-project.iam.gserviceaccount.com', 'gcp service account assertion names the service account')
  assert(claims.aud === 'https://oauth2.googleapis.com/token', 'gcp service account assertion targets the token endpoint')
  assert(claims.scope === 'https://www.googleapis.com/auth/cloud-platform', 'gcp service account assertion asks for the cloud-platform scope')
  assert(claims.exp === claims.iat + 3600, 'gcp service account assertion expires one hour after issue')
  assert(
    verify('RSA-SHA256', Buffer.from(`${headerPart}.${claimsPart}`), publicKey, Buffer.from(signaturePart, 'base64url')),
    'gcp service account assertion carries a valid RSA signature',
  )

  const before = requestsTo('/token').length
  handler = (req, res) => {
    if (req.url === '/token') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'ya29.adc-token', expires_in: 3599 }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"models":[]}')
  }
  const r = await probeVertex({ apiKey: '', project: 'my-project', region: 'us-central1', endpoint, tokenEndpoint: `${endpoint}/token`, now })
  assert(r.valid === true && r.status === 'ok', 'gcp service_account ADC validates against the fixture endpoint')
  const tokenRequest = requestsTo('/token').pop()
  const tokenBody = new URLSearchParams(tokenRequest.body)
  assert(tokenBody.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer', 'gcp service account exchange uses the jwt-bearer grant')
  assert((tokenBody.get('assertion') ?? '').split('.').length === 3, 'gcp service account exchange sends a JWT assertion')
  assert(requestsTo('/token').length === before + 1, 'gcp service account exchange makes one token request')
}

// GCP: an explicitly supplied token wins over the ADC file.
{
  const before = requests.length
  const r = await probeVertex({ apiKey: 'ya29.explicit-token', project: 'my-project', region: 'us-central1', endpoint, tokenEndpoint: `${endpoint}/token` })
  assert(r.valid === true && r.status === 'ok', 'gcp explicit token validates')
  assert(r.detail.includes('supplied access token'), 'gcp detail names the supplied token source')
  assert(requests.length === before + 1, 'gcp explicit token makes no token request')
  assert(lastRequest().headers.authorization === 'Bearer ya29.explicit-token', 'gcp explicit token is sent as the Bearer token')
}

// GCP: a missing ADC file is a clear error that names the paths it looked for.
{
  process.env.GOOGLE_APPLICATION_CREDENTIALS = missingGoogleFile
  const r = await probeVertex({ apiKey: '', project: 'my-project', region: 'us-central1', endpoint })
  assert(r.valid === false && r.status === 'error', 'gcp missing ADC returns error')
  assert(r.detail.includes(missingGoogleFile), 'gcp missing ADC detail names the path it looked for')
  assert(r.detail.includes('gcloud auth application-default login'), 'gcp missing ADC detail says how to fix it')
}

// GCP: an unusable ADC file is a clear error, not an invalid credential.
{
  const brokenFile = join(googleFixtureDir, 'broken.json')
  writeFileSync(brokenFile, JSON.stringify({ type: 'authorized_user', client_id: 'only-the-id' }))
  process.env.GOOGLE_APPLICATION_CREDENTIALS = brokenFile
  const r = await probeVertex({ apiKey: '', project: 'my-project', region: 'us-central1', endpoint })
  assert(r.valid === false && r.status === 'error', 'gcp unusable ADC returns error')
  assert(r.detail.includes(brokenFile), 'gcp unusable ADC detail names the file')
  assert(r.detail.includes('client_secret'), 'gcp unusable ADC detail says what is wrong with it')
}

// Azure: endpoint required, mocked 200 validates with the api-key header.
{
  const noEndpoint = await probeAzure({ apiKey: 'fake-key' })
  assert(noEndpoint.valid === false && noEndpoint.status === 'error', 'azure missing endpoint returns error')
  assert(noEndpoint.detail.includes('endpoint'), 'azure missing endpoint detail names the endpoint')

  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}') }
  const r = await probeAzure({ apiKey: 'fake-key', baseUrl: endpoint })
  assert(r.valid === true && r.status === 'ok', 'azure mocked 200 returns ok')
  const req = lastRequest()
  assert(req.url === '/openai/deployments?api-version=2024-02-01', 'azure request path lists deployments')
  assert(req.headers['api-key'] === 'fake-key', 'azure request sends the api-key header')

  handler = (_req, res) => { res.writeHead(401); res.end('{}') }
  const denied = await probeAzure({ apiKey: 'fake-key', baseUrl: endpoint })
  assert(denied.valid === false && denied.status === 'invalid', 'azure mocked 401 returns invalid')
}

// runProbe dispatch: cloud kinds no longer fall through to No probe implemented.
{
  process.env.AWS_SHARED_CREDENTIALS_FILE = missingAwsFile
  const bedrock = await runProbe({ providerId: 'bedrock', apiKey: '' })
  assert(bedrock.detail.includes('AWS error:'), 'runProbe dispatches bedrock to the aws probe')
  const vertex = await runProbe({ providerId: 'vertex', apiKey: 'ya29.fake-token' })
  assert(vertex.detail.includes('project and region'), 'runProbe dispatches vertex to the gcp probe')
  const azure = await runProbe({ providerId: 'azure-openai', apiKey: 'fake-key' })
  assert(azure.detail.includes('endpoint'), 'runProbe dispatches azure-openai to the azure probe')
  const unknown = await runProbe({ providerId: 'no-such-provider', apiKey: 'x' })
  assert(unknown.detail.includes('No probe implemented'), 'runProbe still reports unimplemented providers')
}

Object.assign(process.env, savedEnv)
server.close()
rmSync(awsFixtureDir, { recursive: true, force: true })
rmSync(googleFixtureDir, { recursive: true, force: true })
if (failed > 0) {
  console.error(`\n${failed} cloud probe case(s) failed`)
  process.exit(1)
}
console.log('\nall cloud probe cases passed')
