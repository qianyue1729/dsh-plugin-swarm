/**
 * Shared domain types for `dsh-plugin-swarm` v0.4.0 (used across Host engine, HTTP/SSE API, and Client Dashboard).
 */

export type SwarmBackendKind =
  | 'dsh-in-process'
  | 'antigravity'
  | 'zcode'
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'gemini-cli'
  | 'custom-acp'

export type SwarmMemberRole = 'coordinator' | 'squad_lead' | 'worker' | 'verifier'

export type SwarmMemberState =
  | 'working'
  | 'waiting'
  | 'hibernated'
  | 'awaiting'
  | 'paused_quota'
  | 'stopped'
  | 'killed'
  | 'error'

export type SwarmCapability = 'develop' | 'readOnly'

export type SwarmWorkspaceMode = 'inherit' | 'share'

export type SwarmRoutingTier = 'architect' | 'reasoning' | 'balanced' | 'fast' | 'vision_qa'

export type SwarmRoutingSource = 'local-4b' | 'pareto-fallback' | 'explicit' | 'spillover' | 'escalation' | 'failover'

export type SwarmStatus = 'active' | 'paused' | 'completed' | 'stopped'

export const SWARM_EXEC_CHANNEL = 'exec'
export const SWARM_MAIN_CHANNEL = 'main'

export interface SwarmWorkspaceInfo {
  mode: SwarmWorkspaceMode
  dir: string
  source: string | null
  branch: string | null
  base: string | null
  commits: number
  uncommitted: number
  error: string | null
}

export interface SwarmModelProfile {
  tier: SwarmRoutingTier
  vision: boolean
  codingPlan: boolean
  strengths: string[]
  bestFor: string
}

export interface SwarmQuotaForecast {
  pace: 'safe' | 'elevated' | 'critical' | 'unknown'
  resetInText: string | null
  advice: string | null
}

export interface SwarmQuotaInfo {
  state: 'ok' | 'tight' | 'exhausted' | 'provider' | 'unknown'
  /** 0..100 percent used in primary window (e.g. 5h window) */
  usedPercent?: number | null
  /** 0..100 percent used in secondary window (e.g. weekly window) */
  weeklyUsedPercent?: number | null
  label?: string
  resetAt?: string | null
  weeklyResetAt?: string | null
  forecast?: SwarmQuotaForecast
}

export interface SwarmModelOption {
  /** Canonical target string: `<backend>::<providerId>::<modelId>` */
  target: string
  backend: SwarmBackendKind
  providerId: string
  providerLabel: string
  modelId: string
  modelLabel: string
  efforts: string[]
  readOnlySupported: boolean
  profile: SwarmModelProfile
  quota: SwarmQuotaInfo
}

export interface SwarmRouteSummary {
  tier: SwarmRoutingTier
  source: SwarmRoutingSource
  confidence: number
  latencyMs: number
  reason: string
}

export interface SwarmPendingApproval {
  id: string
  toolName: string
  kind: string
  summary: string
  createdAt: number
}

export interface SwarmTranscriptEvent {
  id: number
  swarmId: string
  memberName: string
  kind: 'thought' | 'tool_call' | 'tool_result' | 'assistant' | 'approval' | 'status' | 'stderr'
  title: string | null
  text: string
  /** Stable stream identifier used to coalesce token-by-token deltas into a single live thought/output block. */
  streamId?: string | null
  /** 1-based member turn index that produced this block. */
  turnIndex?: number | null
  /** Lifecycle status for streaming thought/output/tool blocks. */
  status?: 'streaming' | 'done' | 'error' | null
  /** Elapsed time in ms (e.g. CoT thinking duration or tool execution latency). */
  durationMs?: number | null
  /** Exact model label active when this block was generated (survives mid-swarm model switches). */
  modelLabel?: string | null
  /** Correlation id pairing a `tool_call` with its corresponding `tool_result`. */
  toolCallId?: string | null
  createdAt: number
  updatedAt?: number | null
}

export interface SwarmMember {
  name: string
  role: SwarmMemberRole
  backend: SwarmBackendKind
  providerId: string
  modelId: string
  modelLabel: string
  effort: string | null
  capability: SwarmCapability
  state: SwarmMemberState
  parentName: string | null
  squadId: string | null
  channels: string[]
  workspace: SwarmWorkspaceInfo
  sessionId: string | null
  cursorSeq: number
  pendingWake: boolean
  consecutiveRejects: number
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  estimatedCostUsd: number
  lastActiveAt: number
  createdAt: number
  error: string | null
  quotaError?: string | null
  lastRoute?: SwarmRouteSummary | null
  pendingApproval?: SwarmPendingApproval | null
  /** Current assigned task brief for display in the DSH model inspector. */
  brief?: string | null
  /** Short real-time activity indicator while working (e.g. "深度思考中...", "调用 bash"). */
  liveActivity?: string | null
}

export interface SwarmSquad {
  id: string
  title: string
  goal: string
  channel: string
  leadName: string
  parentSquadId: string | null
  parentChannel: string | null
  parentLeadName: string | null
  depth: number
  workspaceBranch: string | null
  workspaceDir: string | null
  memorySummary: string
  createdAt: number
}

export interface SwarmPost {
  seq: number
  swarmId: string
  channel: string
  author: string
  mentions: string[]
  text: string
  screenshotPath: string | null
  screenshotCaption: string | null
  tags: string[]
  createdAt: number
}

export interface SwarmPlanTask {
  id: string
  title: string
  owner: string
  status: 'pending' | 'in_progress' | 'done' | 'blocked'
  threadId?: string
}

export interface SwarmPlanThread {
  id: string
  title: string
  summary?: string
  status?: 'pending' | 'in_progress' | 'done'
}

export interface SwarmPlan {
  goal: {
    title: string
    line: string
  }
  tasks: SwarmPlanTask[]
  threads: SwarmPlanThread[]
  updatedAt: number
}

export interface SwarmRouterStatus {
  configured: boolean
  endpoints: string[]
  activeEndpoint: string | null
  healthy: boolean
  lastLatencyMs: number | null
  cooldownUntil: number | null
  lastError: string | null
}

export interface SwarmRoutingDecision {
  tier: SwarmRoutingTier
  source: SwarmRoutingSource
  confidence: number
  target: string
  backend: SwarmBackendKind
  providerId: string
  modelId: string
  modelLabel: string
  effort: string | null
  bucket: string
  latencyMs: number
  reason: string
}

export interface SwarmTelemetry {
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens: number
  cacheHitRate: number
  estimatedCostUsd: number
  allFlagshipBaselineUsd: number
  savingsPercent: number
  totalTurns: number
  totalWakes: number
  hibernatedCount: number
  activeSubprocesses: number
  routerCalls: number
  local4bHits: number
  fallbackHits: number
  spilloverEvents: number
  escalations: number
  failovers?: number
  avgRouterLatencyMs: number | null
}

export interface SwarmSnapshot {
  id: string
  title: string
  task: string
  status: SwarmStatus
  workspacePath: string
  rootSessionId: string | null
  plan: SwarmPlan | null
  globalMemory: string
  squads: SwarmSquad[]
  members: SwarmMember[]
  posts: SwarmPost[]
  telemetry: SwarmTelemetry
  routerStatus: SwarmRouterStatus
  createdAt: number
  updatedAt: number
}

export interface SwarmSummary {
  id: string
  title: string
  status: SwarmStatus
  workspacePath: string
  memberCount: number
  activeCount: number
  squadCount: number
  postCount: number
  estimatedCostUsd: number
  createdAt: number
  updatedAt: number
}

export interface CodingPlanPreset {
  id: string
  name: string
  vendor: string
  api: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
  defaultBaseUrl: string
  defaultApiKeyEnv: string
  defaultModels: Array<{
    id: string
    name: string
    tier: SwarmRoutingTier
    vision?: boolean
    contextWindow?: number
    efforts?: string[]
  }>
  description: string
}

export interface ConfiguredProvider {
  id: string
  presetId: string
  displayName: string
  api: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
  baseUrl: string
  apiKeyEnv: string
  hasApiKey: boolean
  models: Array<{
    id: string
    name: string
    tier: SwarmRoutingTier
    vision?: boolean
    efforts?: string[]
  }>
  enabled: boolean
  codingPlan: boolean
  quota: SwarmQuotaInfo
}

export interface PilotDetectionStatus {
  backend: SwarmBackendKind
  displayName: string
  category: 'in-process' | 'acp' | 'cli'
  installed: boolean
  loggedIn: boolean
  binaryPath: string | null
  version: string | null
  installHint: string
  loginHint: string
  readOnlySupported: boolean
  supportsResume: boolean
  quota: SwarmQuotaInfo
  modelsCount: number
}

export interface SwarmRoutingPolicy {
  /** When non-null and non-empty, sector workers & verifiers strictly restrict routing to these backends only. null = free across all ready backends. */
  allowedBackends: SwarmBackendKind[] | null
  /** Optional pinned canonical target (`<backend>::<providerId>::<modelId>`) for the L0 Coordinator. */
  coordinatorTarget?: string | null
  /** Optional pinned canonical target (`<backend>::<providerId>::<modelId>`) for all L1/L2+ MT Squad Leads (`squad_lead`). */
  squadLeadTarget?: string | null
}

export interface CustomAcpConfig {
  enabled: boolean
  displayName: string
  command: string
  args: string[]
  models: string[]
  readOnlySupported?: boolean
}

export interface SwarmCatalogSnapshot {
  pilots: PilotDetectionStatus[]
  providers: ConfiguredProvider[]
  presets: CodingPlanPreset[]
  models: SwarmModelOption[]
  routerStatus: SwarmRouterStatus
  routingPolicy?: SwarmRoutingPolicy
  customAcp?: CustomAcpConfig | null
}

export type SwarmSseEvent =
  | { type: 'ready'; timestamp: number }
  | { type: 'swarm.updated'; swarmId: string; summary: SwarmSummary }
  | { type: 'swarm.post'; swarmId: string; post: SwarmPost }
  | { type: 'swarm.member'; swarmId: string; member: SwarmMember }
  | { type: 'swarm.transcript'; swarmId: string; event: SwarmTranscriptEvent }
  | {
      type: 'swarm.transcript_delta'
      swarmId: string
      memberName: string
      id: number
      streamId: string
      kind: SwarmTranscriptEvent['kind']
      delta: string
      title?: string | null
      status?: 'streaming' | 'done' | 'error' | null
      turnIndex?: number | null
      durationMs?: number | null
      modelLabel?: string | null
      toolCallId?: string | null
      createdAt: number
      updatedAt: number
    }
  | { type: 'catalog.updated'; timestamp: number }
