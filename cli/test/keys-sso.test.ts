import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import type { ProbeResult } from '../src/lib/probes'

const startUrl = 'https://fixture.awsapps.com/start'
const accountId = '123456789012'
const roleName = 'BedrockReadOnly'
const accessToken = 'fixture-sso-access-token'
const sessionName = 'fixture-sso-session'
const signInHint = 'run `aws sso login` for that profile'
const roleArn = `arn:aws:iam::${accountId}:role/BedrockProbe`
const rejectedRoleDetail = 'fixture-source-secret'
const requests: { url: string; headers: Headers; body?: URLSearchParams }[] = []
let server: ReturnType<typeof Bun.serve>
let fixtureDir = ''
let env: NodeJS.ProcessEnv
let rejectSession = false
let rejectRole = false

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = request.method === 'POST' ? new URLSearchParams(await request.text()) : undefined
      requests.push({ url: request.url, headers: new Headers(request.headers), body })
      const { pathname } = new URL(request.url)
      if (pathname === '/' && body?.get('Action') === 'AssumeRole') {
        if (rejectRole) {
          return new Response(`<ErrorResponse><Error><Code>AccessDenied</Code><Message>${rejectedRoleDetail}</Message></Error></ErrorResponse>`, {
            status: 403,
            headers: { 'content-type': 'text/xml' },
          })
        }
        return new Response(`<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
          <AssumeRoleResult><Credentials>
            <AccessKeyId>ROLEFIXTURE</AccessKeyId>
            <SecretAccessKey>fixture-role-secret</SecretAccessKey>
            <SessionToken>fixture-role-session</SessionToken>
            <Expiration>${new Date(Date.now() + 3600000).toISOString()}</Expiration>
          </Credentials></AssumeRoleResult>
        </AssumeRoleResponse>`, { headers: { 'content-type': 'text/xml' } })
      }
      if (pathname === '/federation/credentials') {
        if (rejectSession) {
          return Response.json({ message: `Rejected ${accessToken}` }, { status: 401 })
        }
        return Response.json({
          roleCredentials: {
            accessKeyId: 'SSOFIXTURE',
            secretAccessKey: 'fixture-secret-key',
            sessionToken: 'fixture-bedrock-session',
            expiration: Date.now() + 3600000,
          },
        })
      }
      if (pathname === '/foundation-models') return Response.json({ modelSummaries: [] })
      return new Response(null, { status: 404 })
    },
  })
})

beforeEach(async () => {
  requests.length = 0
  rejectSession = false
  rejectRole = false
  fixtureDir = await mkdtemp(join(tmpdir(), 'hoist-cli-sso-'))
  await writeFile(join(fixtureDir, 'security'), '#!/bin/sh\nexit 44\n', { mode: 0o700 })
  env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AWS_'))),
    HOME: fixtureDir,
    USERPROFILE: fixtureDir,
    HOIST_CONFIG_DIR: join(fixtureDir, 'hoist'),
    PATH: `${fixtureDir}${delimiter}${process.env.PATH}`,
    AWS_CONFIG_FILE: join(fixtureDir, 'aws-config'),
    AWS_SHARED_CREDENTIALS_FILE: join(fixtureDir, 'aws-credentials'),
    AWS_ENDPOINT_URL: server.url.origin,
  }
})

afterEach(async () => { await rm(fixtureDir, { recursive: true, force: true }) })
afterAll(() => { server?.stop(true) })

async function configureProfile({ legacy = false, cached = true } = {}) {
  env.AWS_PROFILE = legacy ? 'default' : 'fixture'
  const section = legacy ? 'default' : 'profile fixture'
  const ssoSettings = `sso_region = us-east-1\nsso_start_url = ${startUrl}\n`
  await writeFile(env.AWS_CONFIG_FILE!, `[${section}]
region = ap-southeast-2
sso_account_id = ${accountId}
sso_role_name = ${roleName}
${legacy ? ssoSettings : `sso_session = ${sessionName}\n\n[sso-session ${sessionName}]\n${ssoSettings}`}`)
  if (!cached) return
  const cacheDir = join(fixtureDir, '.aws', 'sso', 'cache')
  await mkdir(cacheDir, { recursive: true })
  const cacheKey = createHash('sha1').update(legacy ? startUrl : sessionName).digest('hex')
  await writeFile(join(cacheDir, `${cacheKey}.json`), JSON.stringify({
    accessToken,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  }))
}

async function runChild(args: string[]) {
  const child = Bun.spawn(args, { env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  expect(stderr).toBe('')
  return { stdout, code }
}

async function runFixtureProbe(): Promise<ProbeResult> {
  const moduleUrl = new URL('../src/lib/probes.ts', import.meta.url).href
  const { stdout, code } = await runChild([process.execPath, '-e', `
    import { probeBedrock } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(await probeBedrock({ endpoint: process.env.AWS_ENDPOINT_URL })));
  `])
  expect(code).toBe(0)
  return JSON.parse(stdout)
}

async function configureRoleProfile(sourceProfile: string) {
  env.AWS_PROFILE = 'bedrock-role'
  await appendFile(env.AWS_CONFIG_FILE!, `\n[profile bedrock-role]
region = ap-southeast-2
role_arn = ${roleArn}
source_profile = ${sourceProfile}
role_session_name = hoist-fixture
`)
}

test('Bedrock signs with an assumed role from a static source profile', async () => {
  await configureRoleProfile('source')
  await writeFile(env.AWS_SHARED_CREDENTIALS_FILE!, '[source]\naws_access_key_id=SOURCEFIXTURE\naws_secret_access_key=fixture-source-secret\n')
  expect((await runFixtureProbe()).status).toBe('ok')
  expect(requests).toHaveLength(2)
  const [sts, bedrock] = requests
  expect(sts.body?.get('RoleArn')).toBe(roleArn)
  expect(sts.body?.get('RoleSessionName')).toBe('hoist-fixture')
  expect(sts.headers.get('authorization')).toMatch(/Credential=SOURCEFIXTURE\/\d{8}\/[^/]+\/sts\/aws4_request/)
  expect(new URL(bedrock.url).pathname).toBe('/foundation-models')
  expect(bedrock.headers.get('authorization')).toMatch(/Credential=ROLEFIXTURE\/\d{8}\/ap-southeast-2\/bedrock\/aws4_request/)
  expect(bedrock.headers.get('x-amz-security-token')).toBe('fixture-role-session')
})

test('Bedrock signs with an assumed role from an IAM Identity Center source profile', async () => {
  await configureProfile()
  await configureRoleProfile('fixture')
  expect((await runFixtureProbe()).status).toBe('ok')
  expect(requests).toHaveLength(3)
  const [sso, sts, bedrock] = requests
  expect(new URL(sso.url).pathname).toBe('/federation/credentials')
  expect(sso.headers.get('x-amz-sso_bearer_token')).toBe(accessToken)
  expect(sts.body?.get('RoleArn')).toBe(roleArn)
  expect(sts.headers.get('authorization')).toContain('Credential=SSOFIXTURE/')
  expect(sts.headers.get('x-amz-security-token')).toBe('fixture-bedrock-session')
  expect(new URL(bedrock.url).pathname).toBe('/foundation-models')
  expect(bedrock.headers.get('authorization')).toContain('Credential=ROLEFIXTURE/')
  expect(bedrock.headers.get('x-amz-security-token')).toBe('fixture-role-session')
})

test.each([
  ['named SSO session', false],
  ['legacy SSO profile', true],
] as const)('Bedrock signs with temporary credentials from a %s', async (_label, legacy) => {
  await configureProfile({ legacy })
  expect((await runFixtureProbe()).status).toBe('ok')
  expect(requests).toHaveLength(2)
  const [sso, bedrock] = requests
  const ssoUrl = new URL(sso.url)
  expect(ssoUrl.pathname).toBe('/federation/credentials')
  expect(ssoUrl.searchParams.get('account_id')).toBe(accountId)
  expect(ssoUrl.searchParams.get('role_name')).toBe(roleName)
  expect(sso.headers.get('x-amz-sso_bearer_token')).toBe(accessToken)
  expect(new URL(bedrock.url).pathname).toBe('/foundation-models')
  expect(bedrock.headers.get('authorization')).toMatch(/Credential=SSOFIXTURE\/\d{8}\/ap-southeast-2\/bedrock\/aws4_request/)
  expect(bedrock.headers.get('x-amz-security-token')).toBe('fixture-bedrock-session')
  expect(bedrock.headers.has('x-amz-sso_bearer_token')).toBe(false)
})

test('static shared credentials take precedence over a configured SSO session', async () => {
  await configureProfile()
  await writeFile(env.AWS_SHARED_CREDENTIALS_FILE!, '[fixture]\naws_access_key_id=STATICFIXTURE\naws_secret_access_key=fixture-secret\n')
  expect((await runFixtureProbe()).status).toBe('ok')
  expect(requests).toHaveLength(1)
  expect(requests[0].headers.get('authorization')).toContain('Credential=STATICFIXTURE/')
})

async function runKeysProbe() {
  const binary = process.env.HOIST_TEST_CLI_BINARY
  const command = binary ? [binary] : [process.execPath, fileURLToPath(new URL('../src/index.ts', import.meta.url))]
  const { stdout, code } = await runChild([...command, 'keys', 'probe', 'bedrock'])
  if (binary) console.log(`$ hoist keys probe bedrock\n${stdout.trim()}\nexit ${code}`)
  expect(code).toBe(1)
  return stdout
}

test('keys probe bedrock prompts for SSO login when the session is missing', async () => {
  await configureProfile({ cached: false })
  const stdout = await runKeysProbe()
  expect(stdout).toContain(signInHint)
  expect(requests).toHaveLength(0)
})

test('a rejected SSO exchange avoids Bedrock and hides the AWS response body', async () => {
  await configureProfile()
  rejectSession = true
  const stdout = await runKeysProbe()
  expect(stdout).toContain(signInHint)
  expect(stdout).not.toContain(accessToken)
  expect(requests).toHaveLength(1)
  expect(new URL(requests[0].url).pathname).toBe('/federation/credentials')
})

test('a rejected AssumeRole request avoids Bedrock and hides the AWS response body', async () => {
  await configureRoleProfile('source')
  await writeFile(env.AWS_SHARED_CREDENTIALS_FILE!, '[source]\naws_access_key_id=SOURCEFIXTURE\naws_secret_access_key=fixture-source-secret\n')
  rejectRole = true
  const stdout = await runKeysProbe()
  expect(stdout).toContain('Could not assume the AWS role')
  expect(stdout).toContain('sts:AssumeRole permission')
  expect(stdout).not.toContain(rejectedRoleDetail)
  expect(requests).toHaveLength(1)
  expect(requests[0].body?.get('RoleArn')).toBe(roleArn)
})
