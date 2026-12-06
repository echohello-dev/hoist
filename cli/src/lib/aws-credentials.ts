import { fromIni } from '@aws-sdk/credential-provider-ini'
import { fromSSO } from '@aws-sdk/credential-provider-sso'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AwsCredentials } from './probes'

/** Read flat key/value settings in the requested INI section. */
function profileSettings(text: string, section: string): Map<string, string> {
  const settings = new Map<string, string>()
  let selected = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      selected = line === `[${section}]`
      continue
    }
    if (!selected) continue
    const separator = line.indexOf('=')
    if (separator < 1) continue
    settings.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim())
  }
  return settings
}

async function readProfile(path: string, section: string): Promise<Map<string, string>> {
  try {
    return profileSettings(await readFile(path, 'utf8'), section)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return new Map()
    throw new Error(`Cannot read AWS profile file ${path} (${code ?? 'read error'}).`)
  }
}

export async function resolveAwsCredentials(explicit?: AwsCredentials): Promise<AwsCredentials | null> {
  if (explicit) return explicit
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY
  if (accessKeyId && secretAccessKey) {
    return { accessKeyId, secretAccessKey, sessionToken: process.env.AWS_SESSION_TOKEN }
  }
  const profile = process.env.AWS_PROFILE || 'default'
  const filepath = process.env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), '.aws', 'credentials')
  const settings = await readProfile(filepath, profile)
  const fileAccessKeyId = settings.get('aws_access_key_id')
  const fileSecretAccessKey = settings.get('aws_secret_access_key')
  if (fileAccessKeyId && fileSecretAccessKey) {
    return {
      accessKeyId: fileAccessKeyId,
      secretAccessKey: fileSecretAccessKey,
      sessionToken: settings.get('aws_session_token') || undefined,
    }
  }

  const configFilepath = process.env.AWS_CONFIG_FILE || join(homedir(), '.aws', 'config')
  const config = await readProfile(configFilepath, profile === 'default' ? 'default' : `profile ${profile}`)
  const providerOptions = {
    profile,
    filepath,
    configFilepath,
    clientConfig: {
      maxAttempts: 1,
      requestHandler: { connectionTimeout: 5000, requestTimeout: 5000, throwOnRequestTimeout: true },
    },
  }
  const roleProfile = settings.size ? settings : config
  if (roleProfile.get('role_arn') && roleProfile.get('source_profile')) {
    try {
      return await fromIni(providerOptions)()
    } catch {
      throw new Error('Could not assume the AWS role. Check the selected AWS profile, source credentials and sts:AssumeRole permission.')
    }
  }

  if (!config.has('sso_session') && !config.has('sso_start_url')) return null
  try {
    return await fromSSO(providerOptions)()
  } catch {
    throw new Error('Could not resolve AWS IAM Identity Center credentials. Check the selected AWS profile and run `aws sso login` for that profile.')
  }
}

export async function resolveAwsRegion(explicit?: string): Promise<string> {
  const region = explicit || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION
  if (region) return region
  const profile = process.env.AWS_PROFILE || 'default'
  const path = process.env.AWS_CONFIG_FILE || join(homedir(), '.aws', 'config')
  const settings = await readProfile(path, profile === 'default' ? 'default' : `profile ${profile}`)
  return settings.get('region') || 'us-east-1'
}
