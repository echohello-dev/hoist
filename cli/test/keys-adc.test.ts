import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'bun:test'

let fixtureDir = ''
let env: NodeJS.ProcessEnv
beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), 'hoist-cli-keys-adc-'))
  const configDir = join(fixtureDir, 'config')
  await mkdir(join(configDir, 'secrets'), { recursive: true })
  const vault = {
    'provider:vertex:project': { value: 'fixture-project' },
    'provider:vertex:region': { value: 'global' },
  }
  await writeFile(join(configDir, 'secrets', 'vault.json'), JSON.stringify(vault))
  // Keep macOS probes away from the real keychain, supplying only fixture config.
  await writeFile(join(fixtureDir, 'security'), `#!/bin/sh
case "$*" in
  *provider:vertex:project*) printf '%s\\n' fixture-project ;;
  *provider:vertex:region*) printf '%s\\n' global ;;
  *) exit 44 ;;
esac
`, { mode: 0o700 })
  env = {
    ...process.env,
    PATH: `${fixtureDir}${delimiter}${process.env.PATH}`,
    HOIST_CONFIG_DIR: configDir,
    GOOGLE_APPLICATION_CREDENTIALS: join(fixtureDir, 'adc.json'),
    CLOUDSDK_CONFIG: join(fixtureDir, 'gcloud'),
  }
})

afterAll(async () => { await rm(fixtureDir, { recursive: true, force: true }) })

async function runProbe() {
  const binary = process.env.HOIST_TEST_CLI_BINARY
  const command = binary ? [binary] : [process.execPath, join(dirname(import.meta.path), '../src/index.ts')]
  const child = Bun.spawn([...command, 'keys', 'probe', 'vertex'], { env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  if (binary) console.log(`$ hoist keys probe vertex\n${stdout.trim()}\nexit ${code}`)
  expect(stderr).toBe('')
  expect(code).toBe(1)
  expect(stdout).not.toContain('No key stored')
  return stdout
}

test('keys probe vertex without a stored token reaches the ADC missing-file error', async () => {
  expect(await runProbe()).toContain(`Cannot read ADC file ${env.GOOGLE_APPLICATION_CREDENTIALS}`)
})

test('keys probe vertex reports unsupported ADC types without exposing credential contents', async () => {
  await writeFile(env.GOOGLE_APPLICATION_CREDENTIALS!, JSON.stringify({ type: 'external_account', token: 'never-print-this' }))
  const stdout = await runProbe()
  expect(stdout).toContain('Unsupported ADC credential type')
  expect(stdout).not.toContain('never-print-this')
})
