import type { ToolInstallSpec } from '../shared/types'
import type { AuthSession, SessionHarness } from '../shared/authSession'

export interface HoistAPI {
  platform: NodeJS.Platform
  vault: {
    list: () => Promise<VaultListResponse>
    set: (req: { id: string; value: string; label?: string }) => Promise<VaultSetResponse>
    delete: (id: string) => Promise<VaultDeleteResponse>
    copy: (id: string) => Promise<VaultCopyResponse>
  }
  harness: {
    list: () => Promise<ToolInstallSpec[]>
    discover: () => Promise<Record<string, InstalledToolSummary>>
    install: (req: string | { id: string; version?: string; prefer?: 'npm' | 'brew'; force?: boolean }) => Promise<HarnessInstallResponse>
    uninstall: (req: { id: string; prefer?: 'npm' | 'brew' }) => Promise<{ ok: boolean; message: string }>
    versions: (req: { id: string; current?: string | null; from?: string | null; to?: string | null }) => Promise<HarnessVersionCheck>
    configShow: (harnessId: string) => Promise<HarnessConfigView>
    configSet: (req: { harnessId: string; model?: string | null }) => Promise<HarnessConfigMutationResult>
    configReset: (req: { harnessId: string; clearModel?: boolean }) => Promise<HarnessConfigMutationResult>
  }
  provider: {
    list: () => Promise<ProviderSummary[]>
  }
  gateway: {
    list: () => Promise<GatewaySummary[]>
    apply: (req: GatewayApplyRequest) => Promise<GatewayApplyResponse>
  }
  probe: {
    run: (req: ProbeRequest) => Promise<ProbeResponse>
  }
  usage: {
    run: (req: UsageRequest) => Promise<UsageResponse>
  }
  auth: {
    session: (harnessId: SessionHarness) => Promise<AuthSession>
  }
  clipboard: {
    /** Read the current clipboard text. Renderer is the only caller;
     *  the main process never invokes this opportunistically. */
    read: () => Promise<ClipboardReadResponse>
  }
  library: {
    /** Returns the catalog of harnesses with `discover()`-resolved status fields. */
    list: () => Promise<LibraryEntry[]>
  }
}

export type LibraryKind = 'harness' | 'runtime' | 'package-manager'
export type HomebrewChannel = 'formula' | 'cask' | 'node' | null

export interface LibraryInstall {
  path: string
  realPath: string
  version: string | null
  source: string
  packageManager: string | null
  homebrew: HomebrewChannel
  primary: boolean
}

export interface LibraryEntry {
  id: string
  catalogId: string
  kind: LibraryKind
  name: string
  avatar: string
  desc: string
  status: 'installed' | 'installing' | 'available' | 'failed' | 'deprecated'
  exec: string | null
  version: string | null
  path: string | null
  source: string | null
  packageManager: string | null
  homebrew: HomebrewChannel
  primary: boolean
  installs: LibraryInstall[]
  config: {
    activeModel: string | null
    provider: string | null
    authStatus: string | null
    installDir: string | null
    models: string[]
  }
}

export interface ClipboardReadResponse {
  ok: boolean
  error?: string
  /** Trimmed text if `ok`. Truncated to 4096 chars to keep IPC payloads bounded. */
  text?: string
}

export interface VaultListResponse {
  ok: boolean
  error?: string
  entries: VaultEntry[]
}

export interface VaultEntry {
  id: string
  label?: string
  preview?: string
  updatedAt?: string
}

export interface VaultSetResponse {
  ok: boolean
  error?: string
  preview?: string
}

export interface VaultDeleteResponse {
  ok: boolean
  error?: string
  removed: boolean
}

export interface VaultCopyResponse {
  ok: boolean
  error?: string
  clearedInMs?: number
}

export interface InstalledToolSummary {
  spec: ToolInstallSpec
  version: string | null
  path: string | null
  installMethod: ToolInstallSpec['installMethods'][number] | null
}

export interface HarnessInstallResponse {
  ok: boolean
  error?: string
  tool?: InstalledToolSummary
}

export interface HarnessConfigView {
  ok: boolean
  error?: string
  harnessId: string
  path?: string
  exists: boolean
  /** Excerpt of the current config relevant to hoist's wiring. */
  excerpt?: string
  /** Active model currently written in the harness config file. */
  activeModel?: string | null
  /** Suggested model ids for the configure UI. */
  modelPresets?: string[]
  /** Computed env vars hoist will write. */
  envHint?: Record<string, string>
  notes?: string[]
}

export interface HarnessConfigMutationResult {
  ok: boolean
  error?: string
  path?: string
  note?: string
}

export interface HarnessVersionInfo {
  version: string
  publishedAt?: string
  latest?: boolean
}

export interface HarnessChangelogEntry {
  version: string
  body: string
}

export interface HarnessVersionCheck {
  ok: boolean
  error?: string
  harnessId: string
  packageName: string | null
  current: string | null
  latest: string | null
  outdated: boolean
  versions: HarnessVersionInfo[]
  changelog: HarnessChangelogEntry[]
  compareUrl: string | null
  homepage: string | null
}

export interface ProviderSummary {
  id: string
  label: string
  featured?: boolean
  envKeys: string[]
  baseUrlEnv?: string
  authType?: string
  probeKind?: string
  defaultBaseUrl?: string
  notes?: string
}

export interface GatewaySummary {
  id: string
  label: string
  baseUrl: string
  selfHostedHint?: string
  docUrl?: string
  endpoints: { openai?: string; anthropic?: string }
  auth: { header: string; scheme: string; envVar: string }
  modelIdFormat: string
  nativeProviders: string[]
  notes?: string
  /** Placeholders in `baseUrl` the user must fill in (e.g. "<account_id>"). */
  placeholders: string[]
}

export interface GatewayApplyRequest {
  gatewayId: string | null
  providerId: string
  /** Resolved gateway base URL (placeholders filled). */
  baseUrl: string
  /** Plaintext key — prefer secretId so the renderer never holds the secret. */
  apiKey?: string
  /** Vault secret id (e.g. provider:anthropic:api_key). Resolved in main. */
  secretId?: string
  /** Harness ids to apply to (e.g. ["claude-code","codex","opencode"]). */
  harnessIds: string[]
  /** Display label for the config record. */
  label?: string
}

export interface HarnessWiringResult {
  harnessId: string
  harnessName: string
  ok: boolean
  error?: string
  path?: string
  note?: string
  envHint?: Record<string, string>
}

export interface GatewayApplyResponse {
  ok: boolean
  error?: string
  wiring?: HarnessWiringResult[]
  effectiveBaseUrl?: string
  unresolvedPlaceholders?: string[]
}

export interface ProbeRequest {
  providerId: string
  secretId?: string
  apiKey?: string
  baseUrl?: string
  /** GCP project id for the Vertex probe. Falls back to the vault value in main. */
  project?: string
  /** Cloud region for the Vertex and Bedrock probes. Falls back to the vault value in main. */
  region?: string
}

export interface ProbeResponse {
  ok: boolean
  error?: string
  result?: ProbeResult
}

export interface ProbeResult {
  valid: boolean
  status: 'ok' | 'invalid' | 'expired' | 'quota_exceeded' | 'error'
  detail?: string
  budgetRemaining?: number
  budgetTotal?: number
  expiresAt?: string
  checkedAt: string
}

export type UsageRequest =
  | { source: 'harness'; harnessId: string }
  | { source: 'provider'; providerId: string; secretId?: string }

export interface UsageResponse {
  ok: boolean
  error?: string
  result?: UsageResult
}

export interface UsageWindow {
  label: string
  usedPercent: number
  resetsAt?: string
}

export interface UsageResult {
  available: boolean
  plan?: string
  windows: UsageWindow[]
  credits?: {
    balance?: number
    limit?: number
    unlimited?: boolean
    currency?: string
  }
  detail?: string
  checkedAt: string
}
