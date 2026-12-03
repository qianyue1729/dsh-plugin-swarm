/**
 * Core Swarm Orchestration Service (`SwarmService`):
 *  - Manages multi-vendor swarms across Track 1 (DSH in-process) + Track 2 (Antigravity, Claude Code, Codex, OpenCode, Gemini CLI)
 *  - Enforces `#exec` / `#squad-*` channel firewall, `#seq` cursors, `@mention` paging & busy `pendingWake` coalescing
 *  - Implements `Hibernate-on-Park` (0-Token wait) + 60s idle OS subprocess eviction (0-RAM `hibernated`) + cold-resume wakeup
 *  - Triggers `[retro-required]` on 2 consecutive `[reject]` reviews and supports `respawn` with tier escalation
 *  - Supports recursive fractal Sub-Squads (`depth <= maxSquadDepth`) with 2-level Git Worktrees & L0/L1 `.swarm-memory/`
 *  - Broadcasts live SSE updates to the DSH Client Dashboard
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  SWARM_EXEC_CHANNEL,
  SWARM_MAIN_CHANNEL,
  type ConfiguredProvider,
  type PilotDetectionStatus,
  type SwarmBackendKind,
  type SwarmCapability,
  type SwarmCatalogSnapshot,
  type SwarmMember,
  type SwarmMemberRole,
  type SwarmModelOption,
  type SwarmPendingApproval,
  type SwarmPlan,
  type SwarmPost,
  type SwarmRouteSummary,
  type SwarmRoutingDecision,
  type SwarmRoutingPolicy,
  type SwarmSnapshot,
  type SwarmSquad,
  type SwarmSseEvent,
  type SwarmSummary,
  type SwarmTranscriptEvent,
  type SwarmWorkspaceMode,
} from '../shared/types.ts'
import type { SwarmExecutionDriver } from './drivers/types.ts'
import { buildCoordinatorPrompt, buildSquadLeadPrompt, buildWakePrompt, buildWorkerPrompt } from './prompts.ts'
import { CODING_PLAN_PRESETS, probeZhipuCodingQuota, SwarmSecretStore, testProviderConnectivity } from './providers.ts'
import { bucketForOption, classifyModel, estimateCostUsd, SwarmRouter } from './router.ts'
import { SwarmStore } from './store.ts'
import { SwarmWorkspaceManager } from './workspace.ts'

export interface SwarmServiceOptions {
  store: SwarmStore
  workspaces: SwarmWorkspaceManager
  router: SwarmRouter
  secrets: SwarmSecretStore
  drivers: readonly SwarmExecutionDriver[]
  maxSquadDepth?: number
  hibernateAfterIdleMs?: number
  mcpBridgeScriptPath?: string
  internalApiUrl?: () => string | null
  internalAuthToken?: string
  /** Hook invoked when `@coordinator` receives unread board updates (bridges into DSH live Agent.followup). */
  onCoordinatorWake?: (input: {
    swarmId: string
    rootSessionId: string
    prompt: string
    unreadCount: number
  }) => void | Promise<void>
  /** When `'ask'`, external ACP write/shell requests pause the member in `awaiting` until Dashboard Approve/Deny. */
  approvalMode?: 'auto' | 'ask'
  /** Optional check reporting whether a DSH host chat session is currently live in memory (required for ctx.subagents spawn). */
  hasLiveHostSession?: (sessionId: string) => boolean
}

const MENTION_RE = /@([a-zA-Z0-9_-]{2,40})/g
const SCREENSHOT_RE = /^Screenshot:\s*(.+?)\s*(?:\|\s*(.+))?$/m
const TAG_RE = /\[(reject|done|retro-required|rfc|blocked|failover)\]/gi
const QUOTA_ERROR_RE = /quota|rate.?limit|429|额度|credit|balance|insufficient|usage.?limit|exhausted|too many requests/i

export function parseMentions(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(MENTION_RE)) {
    if (m[1]) out.add(m[1].toLowerCase())
  }
  return [...out]
}

export function parseTags(text: string): string[] {
  // Strip fenced code blocks and inline backtick code spans so instructional references like "`[done]`" never trigger reflexes
  const stripped = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\r\n]*`/g, ' ')
  const out = new Set<string>()
  for (const m of stripped.matchAll(TAG_RE)) {
    if (m[1]) out.add(m[1].toLowerCase())
  }
  return [...out]
}

export function parseScreenshot(text: string): { path: string | null; caption: string | null } {
  const m = text.match(SCREENSHOT_RE)
  if (!m) return { path: null, caption: null }
  return { path: m[1]?.trim() || null, caption: m[2]?.trim() || null }
}

const TRANSPORT_FAILOVER_RE =
  /oauth2\.googleapis\.com|UNEXPECTED_EOF|SSLEOFError|ECONNREFUSED|ETIMEDOUT|TLS 异常|Antigravity ACP .*超时|Antigravity ACP exited|Internal error.*代理|Cannot read properties of undefined|subagents.*not mounted|Turn execution failed|ZCode CLI exited|^error:\s*\{/i

export class SwarmService {
  readonly store: SwarmStore
  readonly workspaces: SwarmWorkspaceManager
  readonly router: SwarmRouter
  readonly secrets: SwarmSecretStore

  private readonly drivers = new Map<SwarmBackendKind, SwarmExecutionDriver>()
  private readonly listeners = new Set<(ev: SwarmSseEvent) => void>()
  private readonly hibernateTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly runningTurns = new Set<string>()
  private readonly degradedBackends = new Map<SwarmBackendKind, number>()
  private readonly pendingApprovals = new Map<
    string,
    { approval: SwarmPendingApproval; resolve: (decision: 'allow' | 'deny') => void }
  >()
  private readonly activeStreams = new Map<
    string,
    {
      id: number
      swarmId: string
      memberName: string
      streamId: string
      kind: SwarmTranscriptEvent['kind']
      title: string | null
      text: string
      turnIndex: number | null
      status: 'streaming' | 'done' | 'error'
      modelLabel: string | null
      toolCallId: string | null
      createdAt: number
      updatedAt: number
      lastFlushAt: number
      dirty: boolean
    }
  >()
  private readonly liveActivities = new Map<string, string>()
  private disposed = false
  private readonly maxSquadDepth: number
  private readonly hibernateAfterIdleMs: number
  private readonly mcpBridgeScriptPath: string
  private readonly internalApiUrl: () => string | null
  private readonly onCoordinatorWake?: SwarmServiceOptions['onCoordinatorWake']
  private readonly approvalMode: 'auto' | 'ask'
  private readonly hasLiveHostSession?: (sessionId: string) => boolean
  readonly internalAuthToken: string

  private catalogCache: { snapshot: SwarmCatalogSnapshot; expiresAt: number } | null = null

  constructor(options: SwarmServiceOptions) {
    this.store = options.store
    this.workspaces = options.workspaces
    this.router = options.router
    this.secrets = options.secrets
    for (const d of options.drivers) this.drivers.set(d.backend, d)
    this.maxSquadDepth = options.maxSquadDepth ?? 6
    this.hibernateAfterIdleMs = options.hibernateAfterIdleMs ?? 60_000
    this.mcpBridgeScriptPath = options.mcpBridgeScriptPath ?? ''
    this.internalApiUrl = options.internalApiUrl ?? (() => null)
    this.onCoordinatorWake = options.onCoordinatorWake
    this.approvalMode = options.approvalMode ?? 'auto'
    this.hasLiveHostSession = options.hasLiveHostSession
    this.internalAuthToken = options.internalAuthToken ?? randomUUID()
  }

  getDriver(backend: SwarmBackendKind): SwarmExecutionDriver | undefined {
    return this.drivers.get(backend)
  }

  subscribe(listener: (ev: SwarmSseEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(ev: SwarmSseEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private emitSwarmSummary(swarmId: string): void {
    const summary = this.store.listSwarms().find((s) => s.id === swarmId)
    if (summary) this.emit({ type: 'swarm.updated', swarmId, summary })
  }

  activeSubprocessCount(): number {
    let total = 0
    for (const d of this.drivers.values()) total += d.activeSubprocessCount()
    return total
  }

  // ---- Catalog & Provider Management (20s TTL Cache) ----

  invalidateCatalogCache(): void {
    this.catalogCache = null
    this.emit({ type: 'catalog.updated', timestamp: Date.now() })
  }

  getRoutingPolicy(): SwarmRoutingPolicy {
    const stored = this.store.getRoutingPolicy()
    let allowedBackends = stored.allowedBackends && stored.allowedBackends.length > 0 ? stored.allowedBackends : null
    if (!allowedBackends) {
      const envRaw = (process.env.DSH_SWARM_ALLOWED_BACKENDS || '').trim()
      if (envRaw) {
        const parsed = envRaw
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean) as SwarmBackendKind[]
        if (parsed.length > 0) allowedBackends = parsed
      }
    }
    const coordinatorTarget =
      stored.coordinatorTarget || (process.env.DSH_SWARM_COORDINATOR_TARGET || '').trim() || null
    const squadLeadTarget =
      stored.squadLeadTarget || (process.env.DSH_SWARM_SQUAD_LEAD_TARGET || '').trim() || null
    return { allowedBackends, coordinatorTarget, squadLeadTarget }
  }

  setRoutingPolicy(
    input:
      | readonly SwarmBackendKind[]
      | null
      | {
          allowedBackends?: readonly SwarmBackendKind[] | null
          coordinatorTarget?: string | null
          squadLeadTarget?: string | null
        },
  ): SwarmRoutingPolicy {
    const cur = this.store.getRoutingPolicy()
    let next: SwarmRoutingPolicy
    if (input === null || Array.isArray(input)) {
      next = {
        ...cur,
        allowedBackends: input && input.length > 0 ? [...input] : null,
      }
    } else {
      const patch = input as {
        allowedBackends?: readonly SwarmBackendKind[] | null
        coordinatorTarget?: string | null
        squadLeadTarget?: string | null
      }
      next = {
        allowedBackends:
          patch.allowedBackends !== undefined
            ? patch.allowedBackends && patch.allowedBackends.length > 0
              ? [...patch.allowedBackends]
              : null
            : cur.allowedBackends,
        coordinatorTarget:
          patch.coordinatorTarget !== undefined ? patch.coordinatorTarget || null : cur.coordinatorTarget ?? null,
        squadLeadTarget:
          patch.squadLeadTarget !== undefined ? patch.squadLeadTarget || null : cur.squadLeadTarget ?? null,
      }
    }
    const saved = this.store.setRoutingPolicy(next)
    this.invalidateCatalogCache()
    return saved
  }

  markBackendDegraded(backend: SwarmBackendKind, ttlMs = 15 * 60_000): void {
    this.degradedBackends.set(backend, Date.now() + ttlMs)
  }

  isBackendDegraded(backend: SwarmBackendKind): boolean {
    const until = this.degradedBackends.get(backend)
    if (!until) return false
    if (Date.now() >= until) {
      this.degradedBackends.delete(backend)
      return false
    }
    return true
  }

  private configuredProviderKeys(): Set<string> {
    const configuredProviders = this.store.listProviders().filter((p) => p.enabled)
    return new Set(configuredProviders.filter((p) => Boolean(this.secrets.get(p.id, p.apiKeyEnv))).map((p) => p.id))
  }

  private pickHealthyFallbackModel(
    catalog: SwarmCatalogSnapshot,
    exclude: { backend?: SwarmBackendKind; providerId?: string; target?: string },
    role: SwarmMemberRole,
    swarmId?: string,
  ): SwarmModelOption | null {
    const allowedSet =
      catalog.routingPolicy?.allowedBackends && catalog.routingPolicy.allowedBackends.length > 0
        ? new Set(catalog.routingPolicy.allowedBackends)
        : null
    const configuredWithKey = this.configuredProviderKeys()

    const candidates = catalog.models.filter(
      (m) =>
        (!exclude.backend || m.backend !== exclude.backend) &&
        (!exclude.providerId || !(m.backend === 'dsh-in-process' && m.providerId === exclude.providerId)) &&
        (!exclude.target || m.target !== exclude.target) &&
        // Never failover onto a DSH host-only subagent provider that lacks a direct Coding Plan API key
        (m.backend !== 'dsh-in-process' || configuredWithKey.has(m.providerId)) &&
        !this.isBackendDegraded(m.backend) &&
        (!allowedSet || allowedSet.has(m.backend)) &&
        !this.router.isTargetQuotaExhausted(m.target) &&
        m.quota.state !== 'exhausted',
    )
    if (candidates.length === 0) return null

    const tierRank = (tier: string) =>
      tier === 'architect' ? 4 : tier === 'reasoning' ? 3 : tier === 'balanced' ? 2 : tier === 'vision_qa' ? 2 : 1

    const flagshipBonus = (m: SwarmModelOption) =>
      /glm-5\.4|deepseek-v4-pro|claude-(opus|fable)-5|gpt-6\.2-astra|kimi-k3\.1|qwen4-max/i.test(m.modelId) ? 2 : 0

    // Spread concurrent members across distinct healthy models when multiple Coding Plan models are available
    const activeByModel = new Map<string, number>()
    if (swarmId) {
      for (const m of this.store.listMembers(swarmId)) {
        if (m.state === 'working' || m.state === 'waiting') {
          const k = `${m.backend}::${m.providerId}::${m.modelId}`
          activeByModel.set(k, (activeByModel.get(k) ?? 0) + 1)
        }
      }
    }

    const score = (m: SwarmModelOption) => {
      const loadPenalty = (activeByModel.get(m.target) ?? 0) * (role === 'worker' || role === 'verifier' ? 1.5 : 0.4)
      return tierRank(m.profile.tier) + flagshipBonus(m) - loadPenalty
    }

    // Strongly prefer configured in-process direct-API Coding Plan models (full 44-step tool loop + streaming CoT!)
    const inProcReady = candidates
      .filter((m) => m.backend === 'dsh-in-process' && configuredWithKey.has(m.providerId))
      .sort((a, b) => score(b) - score(a))
    if (inProcReady.length > 0) return inProcReady[0]!

    const sorted = [...candidates].sort((a, b) => score(b) - score(a))
    return sorted[0] ?? null
  }

  async getCatalog(forceRefresh = false): Promise<SwarmCatalogSnapshot> {
    const now = Date.now()
    if (forceRefresh) {
      this.degradedBackends.clear()
    }
    if (!forceRefresh && this.catalogCache && this.catalogCache.expiresAt > now) {
      return this.catalogCache.snapshot
    }
    const pilotResults = await Promise.all([...this.drivers.values()].map((d) => d.detect()))
    const modelLists = await Promise.all([...this.drivers.values()].map((d) => d.listModels()))
    const models = modelLists.flat()
    const providers = this.store.listProviders().map((p) => ({
      ...p,
      hasApiKey: Boolean(this.secrets.get(p.id, p.apiKeyEnv)),
    }))
    const snapshot: SwarmCatalogSnapshot = {
      pilots: pilotResults,
      providers,
      presets: [...CODING_PLAN_PRESETS],
      models,
      routerStatus: this.router.status(),
      routingPolicy: this.getRoutingPolicy(),
    }
    this.catalogCache = { snapshot, expiresAt: now + 20_000 }
    return snapshot
  }

  async saveProvider(input: {
    id: string
    presetId: string
    displayName: string
    api: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
    baseUrl: string
    apiKeyEnv?: string
    apiKey?: string
    models: Array<{ id: string; name: string; tier: 'architect' | 'reasoning' | 'balanced' | 'fast' | 'vision_qa'; vision?: boolean; efforts?: string[] }>
    enabled?: boolean
    codingPlan?: boolean
  }): Promise<{ provider: ConfiguredProvider; test?: { ok: boolean; latencyMs: number; discoveredModels: string[]; error?: string } }> {
    const cleanId = input.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-')
    if (!cleanId) throw new Error('Provider ID 不能为空')
    if (input.apiKey && input.apiKey.trim()) {
      this.secrets.set(cleanId, input.apiKey.trim())
    }
    const storedKey = this.secrets.get(cleanId, input.apiKeyEnv)
    const quota =
      storedKey && /(bigmodel\.cn|z\.ai)/i.test(input.baseUrl)
        ? await probeZhipuCodingQuota(input.baseUrl, storedKey)
        : { state: storedKey ? ('provider' as const) : ('unknown' as const), label: input.codingPlan ? 'Coding Plan' : 'API' }

    const provider: ConfiguredProvider = {
      id: cleanId,
      presetId: input.presetId || 'custom-openai',
      displayName: input.displayName.trim() || cleanId,
      api: input.api,
      baseUrl: input.baseUrl.trim(),
      apiKeyEnv: input.apiKeyEnv?.trim() || `${cleanId.toUpperCase().replace(/-/g, '_')}_API_KEY`,
      hasApiKey: Boolean(storedKey),
      models: input.models.length > 0 ? input.models : [{ id: 'default', name: 'Default', tier: 'balanced' }],
      enabled: input.enabled ?? true,
      codingPlan: input.codingPlan ?? true,
      quota,
    }
    this.store.upsertProvider(provider)
    this.invalidateCatalogCache()
    return { provider }
  }

  async testProvider(id: string): Promise<{ ok: boolean; latencyMs: number; discoveredModels: string[]; error?: string }> {
    const provider = this.store.listProviders().find((p) => p.id === id)
    if (!provider) throw new Error(`Provider not found: ${id}`)
    const key = this.secrets.get(provider.id, provider.apiKeyEnv)
    const res = await testProviderConnectivity(provider, key)
    if (res.ok && key && /(bigmodel\.cn|z\.ai)/i.test(provider.baseUrl)) {
      const quota = await probeZhipuCodingQuota(provider.baseUrl, key)
      this.store.upsertProvider({ ...provider, quota, hasApiKey: true })
      this.invalidateCatalogCache()
    }
    return res
  }

  deleteProvider(id: string): void {
    this.store.deleteProvider(id)
    this.secrets.delete(id)
    this.invalidateCatalogCache()
  }

  // ---- Swarm Lifecycle ----

  listSwarms(): SwarmSummary[] {
    return this.store.listSwarms()
  }

  getSnapshot(swarmId: string): SwarmSnapshot | null {
    const snap = this.store.getSnapshot(swarmId, this.router.status(), this.activeSubprocessCount())
    if (!snap) return null
    return {
      ...snap,
      members: snap.members.map((m) => ({
        ...m,
        liveActivity: this.liveActivities.get(`${swarmId}:${m.name}`) ?? null,
      })),
    }
  }

  private isAutonomousCoordinator(member: SwarmMember | null | undefined): boolean {
    if (!member || member.role !== 'coordinator') return false
    return member.backend !== 'dsh-in-process' || member.lastRoute?.source === 'explicit'
  }

  private matchCatalogModel(models: readonly SwarmModelOption[], query: string): SwarmModelOption | undefined {
    const q = query.trim()
    if (!q) return undefined
    const lower = q.toLowerCase()
    return (
      models.find((m) => m.target === q) ??
      models.find((m) => m.target.toLowerCase() === lower) ??
      models.find((m) => m.modelId.toLowerCase() === lower) ??
      models.find((m) => m.modelId.toLowerCase().includes(lower) || m.modelLabel.toLowerCase().includes(lower))
    )
  }

  async startSwarm(input: {
    task: string
    workspacePath: string
    title?: string
    rootSessionId?: string | null
    coordinatorTarget?: string | null
    coordinatorBackend?: SwarmBackendKind
    coordinatorProviderId?: string
    coordinatorModelId?: string
    dispatchCoordinator?: boolean
  }): Promise<{ swarm: SwarmSnapshot; coordinatorPrompt: string; coordinatorDispatched: boolean }> {
    const id = `sw_${randomUUID().slice(0, 10)}`
    const title = (input.title?.trim() || input.task.trim().slice(0, 42) || 'Swarm Session').replace(/\r?\n/g, ' ')
    const now = Date.now()

    // Resolve L0 Coordinator model BEFORE creating the swarm row so an invalid explicit `--model` fails cleanly
    const policy = this.getRoutingPolicy()
    let coordBackend: SwarmBackendKind = input.coordinatorBackend ?? 'dsh-in-process'
    let coordProvider = input.coordinatorProviderId ?? 'deepseek'
    let coordModelId = input.coordinatorModelId ?? 'deepseek-reasoner'
    let coordModelLabel = input.coordinatorModelId ?? 'Coordinator (Active Session)'
    let coordEffort: string | null = 'high'
    let coordLastRoute: SwarmRouteSummary | null = null

    const explicitTarget = input.coordinatorTarget?.trim() || null
    const requestedTarget = explicitTarget || (!input.coordinatorModelId && !input.coordinatorBackend ? policy.coordinatorTarget : null)

    if (requestedTarget) {
      const catalog = await this.getCatalog()
      const matched = this.matchCatalogModel(catalog.models, requestedTarget)
      if (matched) {
        coordBackend = matched.backend
        coordProvider = matched.providerId
        coordModelId = matched.modelId
        coordModelLabel = matched.modelLabel
        coordEffort = matched.efforts.includes('high') ? 'high' : matched.efforts[matched.efforts.length - 1] ?? null
        coordLastRoute = {
          tier: 'architect',
          source: 'explicit',
          confidence: 1,
          latencyMs: 1,
          reason: explicitTarget
            ? `命令指定：总控 (L0) 使用 ${matched.modelLabel}`
            : `策略锁定：总控 (L0) 固定使用 ${matched.modelLabel}`,
        }
      } else if (requestedTarget.includes('::')) {
        const [backend, providerId, ...rest] = requestedTarget.split('::')
        const modelId = rest.join('::')
        coordBackend = backend as SwarmBackendKind
        coordProvider = providerId || 'default'
        coordModelId = modelId || 'default'
        coordModelLabel = modelId || requestedTarget
        coordLastRoute = {
          tier: 'architect',
          source: 'explicit',
          confidence: 1,
          latencyMs: 1,
          reason: explicitTarget
            ? `命令指定：总控 (L0) 使用 ${coordModelLabel}`
            : `策略锁定：总控 (L0) 固定使用 ${coordModelLabel}`,
        }
      } else if (explicitTarget) {
        throw new Error(`未找到匹配的模型「${explicitTarget}」，可运行 /swarm models 查看当前可用模型列表。`)
      }
    }

    this.store.createSwarm({
      id,
      title,
      task: input.task,
      workspacePath: input.workspacePath,
      rootSessionId: input.rootSessionId ?? null,
      now,
    })

    const coordWs = await this.workspaces.prepare({
      mode: 'inherit',
      swarmId: id,
      memberName: 'coordinator',
      workspacePath: input.workspacePath,
    })

    const willDispatch = Boolean(input.dispatchCoordinator)
    const isAutonomous = willDispatch || coordBackend !== 'dsh-in-process' || coordLastRoute?.source === 'explicit'

    const coordinator: SwarmMember = {
      name: 'coordinator',
      role: 'coordinator',
      backend: coordBackend,
      providerId: coordProvider,
      modelId: coordModelId,
      modelLabel: coordModelLabel,
      effort: coordEffort,
      capability: 'develop',
      state: willDispatch ? 'waiting' : 'working',
      parentName: null,
      squadId: null,
      channels: [SWARM_MAIN_CHANNEL, SWARM_EXEC_CHANNEL],
      workspace: coordWs,
      // External / autonomous coordinator drivers own their own session ID; never pass DSH chat's UUID to ACP loadSession!
      sessionId: isAutonomous ? null : (input.rootSessionId ?? null),
      cursorSeq: 0,
      pendingWake: false,
      consecutiveRejects: 0,
      turns: willDispatch ? 0 : 1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      estimatedCostUsd: 0,
      lastActiveAt: now,
      createdAt: now,
      error: null,
      lastRoute: coordLastRoute,
      brief: input.task,
    }
    this.store.upsertMember(id, coordinator)

    const opening = this.store.appendPost({
      swarmId: id,
      channel: SWARM_EXEC_CHANNEL,
      author: 'human',
      mentions: ['coordinator'],
      text: `@coordinator 启动集群任务：${input.task}`,
      now,
    })
    this.emit({ type: 'swarm.post', swarmId: id, post: opening })
    this.emit({ type: 'swarm.member', swarmId: id, member: coordinator })
    this.emitSwarmSummary(id)

    const coordinatorPrompt = buildCoordinatorPrompt(id, title, input.task)
    if (willDispatch) {
      this.store.upsertMember(id, { ...coordinator, cursorSeq: opening.seq })
      void this.dispatchTurn(id, 'coordinator', coordinatorPrompt)
    }

    const snapshot = this.getSnapshot(id)!
    return { swarm: snapshot, coordinatorPrompt, coordinatorDispatched: willDispatch }
  }

  // ---- Routing Helper ----

  async routeSubtask(input: {
    swarmId: string
    task: string
    role?: SwarmMemberRole
    requiresVision?: boolean
    estimatedFiles?: number
    escalated?: boolean
    failover?: boolean
    excludeTargets?: readonly string[]
  }): Promise<SwarmRoutingDecision> {
    const catalog = await this.getCatalog()
    const members = this.store.listMembers(input.swarmId)
    const activeByBucket: Record<string, number> = {}
    for (const m of members) {
      if (m.state === 'working' || m.state === 'waiting') {
        const b = bucketForOption(m)
        activeByBucket[b] = (activeByBucket[b] ?? 0) + 1
      }
    }
    const policy = this.getRoutingPolicy()
    const rawPinnedTarget =
      input.role === 'squad_lead'
        ? (policy.squadLeadTarget ?? null)
        : input.role === 'coordinator'
          ? (policy.coordinatorTarget ?? null)
          : null

    // Skip temporarily degraded backends (e.g. proxy TLS outage) AND skip DSH host-only subagent models
    // whenever the swarm has no live host chat session (`ctx.agents.get(rootSessionId)` is undefined).
    const snap = this.getSnapshot(input.swarmId)
    const configuredWithKey = this.configuredProviderKeys()
    const hostSessionLive = Boolean(
      snap?.rootSessionId && (!this.hasLiveHostSession || this.hasLiveHostSession(snap.rootSessionId)),
    )
    const healthyModels = catalog.models.filter(
      (m) =>
        !this.isBackendDegraded(m.backend) &&
        (hostSessionLive || m.backend !== 'dsh-in-process' || configuredWithKey.has(m.providerId)),
    )
    const candidateModels = healthyModels.length > 0 ? healthyModels : catalog.models
    const pinnedBackend = rawPinnedTarget?.includes('::') ? (rawPinnedTarget.split('::')[0] as SwarmBackendKind) : null
    const pinnedTarget =
      rawPinnedTarget && pinnedBackend && this.isBackendDegraded(pinnedBackend) && healthyModels.length > 0
        ? null
        : rawPinnedTarget

    const decision = await this.router.route({
      task: input.task,
      models: candidateModels,
      role: input.role,
      requiresVision: input.requiresVision,
      estimatedFiles: input.estimatedFiles,
      escalated: input.escalated,
      failover: input.failover,
      activeByBucket,
      excludeTargets: input.excludeTargets,
      allowedBackends: policy.allowedBackends,
      pinnedTarget,
    })
    this.store.bumpCounters(input.swarmId, {
      routerCalls: 1,
      local4bHits: decision.source === 'local-4b' ? 1 : 0,
      fallbackHits: decision.source === 'pareto-fallback' ? 1 : 0,
      escalations: input.escalated ? 1 : 0,
      failovers: input.failover ? 1 : 0,
      routerLatencySumMs: decision.latencyMs,
      routerLatencyCount: 1,
    })
    return decision
  }

  // ---- Squads (Fractal up to maxSquadDepth) ----

  async createSquad(input: {
    swarmId: string
    callerName: string
    squadId: string
    title: string
    goal: string
    parentSquadId?: string | null
    workspace?: SwarmWorkspaceMode
    target?: string
    autoRoute?: boolean
    dispatch?: boolean
  }): Promise<{ squad: SwarmSquad; lead: SwarmMember; decision?: SwarmRoutingDecision }> {
    const snap = this.getSnapshot(input.swarmId)
    if (!snap) throw new Error(`Swarm not found: ${input.swarmId}`)

    const cleanId = input.squadId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^squad-/, '')
    if (!cleanId) throw new Error('squadId 不能为空')

    const parentSquad = input.parentSquadId ? this.store.getSquad(input.swarmId, input.parentSquadId) : null
    const depth = parentSquad ? parentSquad.depth + 1 : 1
    if (depth > this.maxSquadDepth) {
      throw new Error(`已超过最大分形子小组深度限制 (${this.maxSquadDepth})`)
    }

    const channel = `squad-${cleanId}`
    const leadName = `mt-${cleanId}`
    const taskForbidsGitCommit = /(?:严禁|禁止|不要|不得|切勿|do\s+not|don't|never)[^\n。；;]{0,24}git\s+commit/i.test(snap.task)
    const wsMode: SwarmWorkspaceMode = taskForbidsGitCommit ? 'inherit' : (input.workspace ?? 'share')
    const branchName = wsMode === 'share' ? `swarm/squad-${cleanId}` : null

    const resolved = await this.resolveModelTarget({
      swarmId: input.swarmId,
      task: `${input.title}: ${input.goal}`,
      role: 'squad_lead',
      target: input.target,
      autoRoute: input.autoRoute ?? !input.target,
    })

    const ws = await this.workspaces.prepare({
      mode: wsMode,
      swarmId: input.swarmId,
      memberName: leadName,
      workspacePath: snap.workspacePath,
      baseRef: parentSquad?.workspaceBranch ?? null,
      branchName,
      inheritDir: parentSquad?.workspaceDir ?? snap.workspacePath,
      inheritBranch: parentSquad?.workspaceBranch ?? null,
    })

    const now = Date.now()
    const squad: SwarmSquad = {
      id: cleanId,
      title: input.title,
      goal: input.goal,
      channel,
      leadName,
      parentSquadId: parentSquad?.id ?? null,
      parentChannel: parentSquad?.channel ?? SWARM_EXEC_CHANNEL,
      parentLeadName: parentSquad?.leadName ?? 'coordinator',
      depth,
      workspaceBranch: ws.branch,
      workspaceDir: ws.dir,
      memorySummary: '',
      createdAt: now,
    }
    this.store.upsertSquad(input.swarmId, squad)

    const lead: SwarmMember = {
      name: leadName,
      role: 'squad_lead',
      backend: resolved.backend,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      modelLabel: resolved.modelLabel,
      effort: resolved.effort,
      capability: 'develop',
      state: 'waiting',
      parentName: input.callerName,
      squadId: cleanId,
      channels: [channel, squad.parentChannel ?? SWARM_EXEC_CHANNEL],
      workspace: ws,
      sessionId: null,
      cursorSeq: this.store.latestSeq(input.swarmId),
      pendingWake: false,
      consecutiveRejects: 0,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      estimatedCostUsd: 0,
      lastActiveAt: now,
      createdAt: now,
      error: null,
      quotaError: null,
      lastRoute: toRouteSummary(resolved.decision),
      pendingApproval: null,
      brief: squad.goal,
    }
    this.store.upsertMember(input.swarmId, lead)

    // Ensure caller (e.g. coordinator or parent MT) can read/post in the newly created squad channel
    const caller = this.store.getMember(input.swarmId, input.callerName)
    if (caller && !caller.channels.includes(channel)) {
      this.store.upsertMember(input.swarmId, { ...caller, channels: [...caller.channels, channel] })
    }

    const post = this.store.appendPost({
      swarmId: input.swarmId,
      channel: squad.parentChannel ?? SWARM_EXEC_CHANNEL,
      author: input.callerName,
      mentions: [leadName],
      text: `@${leadName} 成立小组「${squad.title}」（频道 #${channel}，L${depth}）。目标：${squad.goal}`,
      now,
    })
    this.emit({ type: 'swarm.post', swarmId: input.swarmId, post })
    this.emit({ type: 'swarm.member', swarmId: input.swarmId, member: lead })
    this.emitSwarmSummary(input.swarmId)

    if (input.dispatch !== false) {
      const upstream = parentSquad
        ? this.workspaces.readMemory(this.workspaces.squadMemoryPath(snap.workspacePath, parentSquad.id))
        : this.workspaces.readMemory(this.workspaces.globalMemoryPath(snap.workspacePath))
      const prompt = buildSquadLeadPrompt({
        swarmTitle: snap.title,
        lead,
        squad,
        upstreamMemory: upstream || snap.globalMemory,
        maxSquadDepth: this.maxSquadDepth,
      })
      void this.dispatchTurn(input.swarmId, lead.name, prompt)
    }

    return { squad, lead, decision: resolved.decision }
  }

  // ---- Adding Workers (Single or Sharded Fan-Out) ----

  async addMembers(input: {
    swarmId: string
    callerName: string
    name: string
    brief: string
    role?: SwarmMemberRole
    squadId?: string | null
    workspace?: SwarmWorkspaceMode
    capability?: SwarmCapability
    target?: string
    autoRoute?: boolean
    requiresVision?: boolean
    tasks?: readonly string[]
    dispatch?: boolean
  }): Promise<{ members: SwarmMember[]; decision?: SwarmRoutingDecision }> {
    const snap = this.getSnapshot(input.swarmId)
    if (!snap) throw new Error(`Swarm not found: ${input.swarmId}`)

    const caller = this.store.getMember(input.swarmId, input.callerName)
    const squad = input.squadId ? this.store.getSquad(input.swarmId, input.squadId) : null
    const role: SwarmMemberRole = input.role ?? (input.capability === 'readOnly' ? 'verifier' : 'worker')
    const capability: SwarmCapability = input.capability ?? (role === 'verifier' ? 'readOnly' : 'develop')
    const taskForbidsGitCommit = /(?:严禁|禁止|不要|不得|切勿|do\s+not|don't|never)[^\n。；;]{0,24}git\s+commit/i.test(snap.task)
    const wsMode: SwarmWorkspaceMode = taskForbidsGitCommit
      ? 'inherit'
      : (input.workspace ?? (capability === 'readOnly' ? 'inherit' : 'share'))

    const slices = input.tasks && input.tasks.length > 0 ? input.tasks : [null]
    const baseClean = input.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-')
    if (!baseClean) throw new Error('成员名称不能为空')

    const created: SwarmMember[] = []
    let lastDecision: SwarmRoutingDecision | undefined

    for (let i = 0; i < slices.length; i++) {
      const memberName = slices.length === 1 ? baseClean : `${baseClean}-${i + 1}`
      const sliceBrief = slices[i] ? `分片目标（${i + 1}/${slices.length}）：${slices[i]}\n\n${input.brief}` : input.brief

      const resolved = await this.resolveModelTarget({
        swarmId: input.swarmId,
        task: sliceBrief,
        role,
        requiresVision: input.requiresVision,
        target: input.target,
        autoRoute: input.autoRoute ?? !input.target,
      })
      lastDecision = resolved.decision

      const branchName =
        wsMode === 'share'
          ? squad
            ? `swarm/squad-${squad.id}-${memberName}`
            : `swarm/w-${input.swarmId.slice(0, 8)}-${memberName}`
          : null

      const ws = await this.workspaces.prepare({
        mode: wsMode,
        swarmId: input.swarmId,
        memberName,
        workspacePath: snap.workspacePath,
        baseRef: squad?.workspaceBranch ?? caller?.workspace.branch ?? null,
        branchName,
        inheritDir: squad?.workspaceDir ?? caller?.workspace.dir ?? snap.workspacePath,
        inheritBranch: squad?.workspaceBranch ?? caller?.workspace.branch ?? null,
      })

      const channels = squad
        ? [squad.channel]
        : input.callerName === 'coordinator'
          ? [SWARM_MAIN_CHANNEL, SWARM_EXEC_CHANNEL]
          : [SWARM_MAIN_CHANNEL]

      const now = Date.now()
      const member: SwarmMember = {
        name: memberName,
        role,
        backend: resolved.backend,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        modelLabel: resolved.modelLabel,
        effort: resolved.effort,
        capability,
        state: 'waiting',
        parentName: input.callerName,
        squadId: squad?.id ?? null,
        channels,
        workspace: ws,
        sessionId: null,
        cursorSeq: this.store.latestSeq(input.swarmId),
        pendingWake: false,
        consecutiveRejects: 0,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        estimatedCostUsd: 0,
        lastActiveAt: now,
        createdAt: now,
        error: null,
        quotaError: null,
        lastRoute: toRouteSummary(resolved.decision),
        pendingApproval: null,
        brief: sliceBrief,
      }
      this.store.upsertMember(input.swarmId, member)
      created.push(member)

      const channel = squad ? squad.channel : SWARM_MAIN_CHANNEL
      const post = this.store.appendPost({
        swarmId: input.swarmId,
        channel,
        author: input.callerName,
        mentions: [memberName],
        text: `@${memberName} [${role} · ${member.modelLabel}] ${sliceBrief}`,
        now,
      })
      this.emit({ type: 'swarm.post', swarmId: input.swarmId, post })
      this.emit({ type: 'swarm.member', swarmId: input.swarmId, member })

      if (input.dispatch !== false) {
        const squadMem = squad
          ? this.workspaces.readMemory(this.workspaces.squadMemoryPath(snap.workspacePath, squad.id))
          : ''
        const prompt = buildWorkerPrompt({
          swarmTitle: snap.title,
          member,
          brief: sliceBrief,
          squad,
          squadMemory: squadMem,
        })
        void this.dispatchTurn(input.swarmId, member.name, prompt)
      }
    }

    this.emitSwarmSummary(input.swarmId)
    return { members: created, decision: lastDecision }
  }

  // ---- Messaging: Channel Firewall, `#seq` Cursors, `@mention` Coalescing & `[reject]` Neural Reflex ----

  postToBoard(input: {
    swarmId: string
    author: string
    text: string
    channel?: string
    dispatchWakes?: boolean
  }): SwarmPost {
    const snap = this.getSnapshot(input.swarmId)
    if (!snap) throw new Error(`Swarm not found: ${input.swarmId}`)

    const sender = this.store.getMember(input.swarmId, input.author)
    const defaultChan = sender?.squadId ? `squad-${sender.squadId}` : SWARM_MAIN_CHANNEL
    const channel = (input.channel?.trim() || defaultChan).replace(/^#/, '')

    // Hard Channel Firewall: squad workers cannot spam #exec or foreign squad channels!
    if (sender && input.author !== 'human' && sender.role !== 'coordinator') {
      const allowed = new Set(sender.channels)
      if (!allowed.has(channel)) {
        throw new Error(
          `频道权限拒绝：@${sender.name} 仅允许在 [${sender.channels.map((c) => `#${c}`).join(', ')}] 发帖，禁止越界发往 #${channel}。`,
        )
      }
    }

    const mentions = parseMentions(input.text)
    const tags = parseTags(input.text)
    const shot = parseScreenshot(input.text)

    const post = this.store.appendPost({
      swarmId: input.swarmId,
      channel,
      author: input.author,
      mentions,
      text: input.text,
      screenshotPath: shot.path,
      screenshotCaption: shot.caption,
      tags,
    })

    if (sender) {
      this.store.upsertMember(input.swarmId, { ...sender, cursorSeq: Math.max(sender.cursorSeq, post.seq), lastActiveAt: Date.now() })
    }

    this.emit({ type: 'swarm.post', swarmId: input.swarmId, post })

    // Neural Reflex: `[done]` from coordinator marks swarm completed (only when no other member is actively working)
    const members = this.store.listMembers(input.swarmId)
    const otherActiveWorkers = members.some((m) => m.name !== 'coordinator' && (m.state === 'working' || m.state === 'awaiting'))
    if (tags.includes('done') && (input.author === 'human' || (input.author === 'coordinator' && !otherActiveWorkers))) {
      this.store.updateSwarmMeta(input.swarmId, { status: 'completed' })
    }

    // Determine wake recipients inside this channel
    const recipients = new Set<string>()
    for (const target of mentions) {
      if (target === 'all') {
        for (const m of members) {
          if (m.name !== input.author && m.state !== 'killed' && m.channels.includes(channel)) recipients.add(m.name)
        }
      } else {
        const direct = members.find((m) => m.name.toLowerCase() === target && m.name !== input.author && m.state !== 'killed')
        if (direct && (direct.channels.includes(channel) || direct.role === 'coordinator')) {
          recipients.add(direct.name)
        } else {
          // Mentioning a squad id wakes its squad lead (never wake self)
          const sq = snap.squads.find((s) => s.id.toLowerCase() === target)
          if (sq && sq.leadName !== input.author) recipients.add(sq.leadName)
        }
      }
    }

    // Neural Reflex: 2 consecutive `[reject]` posts on a member auto-trigger `[retro-required]`!
    if (tags.includes('reject')) {
      for (const rName of recipients) {
        const m = this.store.getMember(input.swarmId, rName)
        if (!m || m.role === 'coordinator' || m.role === 'squad_lead') continue
        const nextRejects = m.consecutiveRejects + 1
        this.store.upsertMember(input.swarmId, { ...m, consecutiveRejects: nextRejects })
        if (nextRejects >= 2) {
          const lead = m.squadId ? this.store.getSquad(input.swarmId, m.squadId)?.leadName ?? 'coordinator' : 'coordinator'
          const retroPost = this.store.appendPost({
            swarmId: input.swarmId,
            channel,
            author: 'swarm-monitor',
            mentions: [lead],
            tags: ['retro-required'],
            text: `@${lead} [retro-required] @${m.name} 已连续 ${nextRejects} 次收到 [reject]。请总结根因写入记忆并调用 respawn (escalate: true) 保鲜重启升档！`,
          })
          this.emit({ type: 'swarm.post', swarmId: input.swarmId, post: retroPost })
          recipients.add(lead)
        }
      }
    }

    // Trigger wake or mark `pendingWake` coalescing when target is currently working!
    for (const rName of recipients) {
      if (rName === 'coordinator') {
        const coord = this.store.getMember(input.swarmId, 'coordinator')
        if (!coord || coord.state === 'killed' || coord.state === 'stopped') continue
        if (this.isAutonomousCoordinator(coord)) {
          if (input.author === 'coordinator') continue
          if (
            coord.state === 'working' ||
            coord.state === 'awaiting' ||
            this.runningTurns.has(`${input.swarmId}:coordinator`)
          ) {
            this.store.upsertMember(input.swarmId, { ...coord, pendingWake: true })
            this.emit({ type: 'swarm.member', swarmId: input.swarmId, member: { ...coord, pendingWake: true } })
          } else if (input.dispatchWakes !== false) {
            void this.wakeCoordinator(input.swarmId)
          }
        } else if (input.dispatchWakes !== false && input.author !== 'coordinator' && input.author !== 'human') {
          void this.wakeCoordinator(input.swarmId)
        }
        continue
      }
      const target = this.store.getMember(input.swarmId, rName)
      if (!target || target.state === 'killed' || target.state === 'stopped') continue
      if (target.state === 'working' || target.state === 'awaiting' || this.runningTurns.has(`${input.swarmId}:${rName}`)) {
        this.store.upsertMember(input.swarmId, { ...target, pendingWake: true })
        this.emit({ type: 'swarm.member', swarmId: input.swarmId, member: { ...target, pendingWake: true } })
      } else if (input.dispatchWakes !== false) {
        void this.wakeMember(input.swarmId, rName)
      }
    }

    this.emitSwarmSummary(input.swarmId)
    return post
  }

  readBoard(input: { swarmId: string; callerName?: string; channel?: string; afterSeq?: number; limit?: number }): SwarmPost[] {
    const caller = input.callerName ? this.store.getMember(input.swarmId, input.callerName) : null
    if (caller && caller.role !== 'coordinator') {
      if (input.channel && !caller.channels.includes(input.channel.replace(/^#/, ''))) {
        throw new Error(`无权读取频道 #${input.channel}`)
      }
      return this.store.listPosts(input.swarmId, {
        channel: input.channel?.replace(/^#/, ''),
        channels: input.channel ? undefined : caller.channels,
        afterSeq: input.afterSeq,
        limit: input.limit,
      })
    }
    return this.store.listPosts(input.swarmId, {
      channel: input.channel?.replace(/^#/, ''),
      afterSeq: input.afterSeq,
      limit: input.limit,
    })
  }

  // ---- Hibernate-on-Park (0-Token wait + 60s 0-RAM OS Subprocess Eviction) ----

  parkMember(swarmId: string, memberName: string): { parked: boolean; unreadCount: number } {
    const member = this.store.getMember(swarmId, memberName)
    if (!member) throw new Error(`Member not found: ${memberName}`)

    const unread = this.store.listPosts(swarmId, {
      channels: member.role === 'coordinator' ? undefined : member.channels,
      afterSeq: member.cursorSeq,
      limit: 50,
    }).filter((p) => p.author !== memberName && (p.mentions.includes(memberName.toLowerCase()) || p.mentions.includes('all')))

    if (unread.length > 0 || member.pendingWake) {
      // Missed an @mention right before parking -> immediately keep awake!
      this.store.upsertMember(swarmId, { ...member, pendingWake: true })
      if (memberName !== 'coordinator' || this.isAutonomousCoordinator(member)) {
        void this.wakeMember(swarmId, memberName)
      }
      return { parked: false, unreadCount: unread.length }
    }

    const updated: SwarmMember = { ...member, state: 'waiting', pendingWake: false, lastActiveAt: Date.now() }
    this.store.upsertMember(swarmId, updated)
    this.emit({ type: 'swarm.member', swarmId, member: updated })
    this.scheduleHibernateEviction(swarmId, memberName)
    return { parked: true, unreadCount: 0 }
  }

  private scheduleHibernateEviction(swarmId: string, memberName: string): void {
    const key = `${swarmId}:${memberName}`
    this.clearHibernateTimer(key)
    if (this.hibernateAfterIdleMs <= 0) return
    const timer = setTimeout(() => {
      this.hibernateTimers.delete(key)
      void this.evictToZeroRam(swarmId, memberName)
    }, this.hibernateAfterIdleMs)
    timer.unref?.()
    this.hibernateTimers.set(key, timer)
  }

  private clearHibernateTimer(key: string): void {
    const existing = this.hibernateTimers.get(key)
    if (existing) {
      clearTimeout(existing)
      this.hibernateTimers.delete(key)
    }
  }

  async evictToZeroRam(swarmId: string, memberName: string): Promise<void> {
    const m = this.store.getMember(swarmId, memberName)
    if (!m || m.state !== 'waiting') return
    const driver = this.drivers.get(m.backend)
    if (driver) await driver.hibernate(swarmId, memberName)
    const next: SwarmMember = { ...m, state: 'hibernated' }
    this.store.upsertMember(swarmId, next)
    this.emit({ type: 'swarm.member', swarmId, member: next })
    this.emitSwarmSummary(swarmId)
  }

  // ---- Memory, Plan, Model Hot-Switch, Respawn, Kill ----

  writeMemory(input: { swarmId: string; callerName: string; scope: 'global' | 'squad'; squadId?: string; content: string }): string {
    const snap = this.getSnapshot(input.swarmId)
    if (!snap) throw new Error(`Swarm not found: ${input.swarmId}`)
    if (input.scope === 'global') {
      if (input.callerName !== 'coordinator' && input.callerName !== 'human') {
        throw new Error('仅 @coordinator 可写入 L0 全局记忆')
      }
      const p = this.workspaces.globalMemoryPath(snap.workspacePath)
      this.workspaces.writeMemory(p, input.content)
      this.store.updateSwarmMeta(input.swarmId, { globalMemory: input.content })
      this.emitSwarmSummary(input.swarmId)
      return p
    }
    if (!input.squadId) throw new Error('写入小组记忆必须提供 squadId')
    const sq = this.store.getSquad(input.swarmId, input.squadId)
    if (!sq) throw new Error(`Squad not found: ${input.squadId}`)
    const p = this.workspaces.squadMemoryPath(snap.workspacePath, sq.id)
    this.workspaces.writeMemory(p, input.content)
    this.store.upsertSquad(input.swarmId, { ...sq, memorySummary: input.content })
    this.emitSwarmSummary(input.swarmId)
    return p
  }

  readMemory(input: { swarmId: string; scope: 'global' | 'squad'; squadId?: string }): string {
    const snap = this.getSnapshot(input.swarmId)
    if (!snap) throw new Error(`Swarm not found: ${input.swarmId}`)
    if (input.scope === 'global') {
      return this.workspaces.readMemory(this.workspaces.globalMemoryPath(snap.workspacePath)) || snap.globalMemory
    }
    if (!input.squadId) throw new Error('读取小组记忆必须提供 squadId')
    return this.workspaces.readMemory(this.workspaces.squadMemoryPath(snap.workspacePath, input.squadId))
  }

  updatePlan(swarmId: string, plan: Omit<SwarmPlan, 'updatedAt'>): SwarmPlan {
    const full: SwarmPlan = { ...plan, updatedAt: Date.now() }
    this.store.updateSwarmMeta(swarmId, { plan: full })
    this.emitSwarmSummary(swarmId)
    return full
  }

  async switchMemberModel(input: {
    swarmId: string
    name: string
    target?: string
    effort?: string | null
    reason?: string
    escalate?: boolean
    failover?: boolean
  }): Promise<SwarmMember> {
    const m = this.store.getMember(input.swarmId, input.name)
    if (!m) throw new Error(`Member not found: ${input.name}`)
    const resolved = await this.resolveModelTarget({
      swarmId: input.swarmId,
      task: input.reason || `Switch model for ${m.name} (${m.role})`,
      role: m.role,
      target: input.target,
      autoRoute: !input.target,
      escalated: input.escalate,
      failover: input.failover,
      excludeTargets: [`${m.backend}::${m.providerId}::${m.modelId}`],
    })
    await this.drivers.get(m.backend)?.hibernate(input.swarmId, m.name)
    const next: SwarmMember = {
      ...m,
      backend: resolved.backend,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      modelLabel: resolved.modelLabel,
      effort: input.effort !== undefined ? input.effort : resolved.effort,
      sessionId: m.backend === resolved.backend ? m.sessionId : null,
      state: m.state === 'paused_quota' || m.state === 'error' ? 'waiting' : m.state,
      error: null,
      quotaError: null,
      lastRoute: toRouteSummary(resolved.decision, input.reason),
    }
    this.store.upsertMember(input.swarmId, next)
    this.emit({ type: 'swarm.member', swarmId: input.swarmId, member: next })
    this.emitSwarmSummary(input.swarmId)
    return next
  }

  async retryMember(
    swarmId: string,
    memberName: string,
    opts?: { failover?: boolean; reason?: string; prompt?: string },
  ): Promise<SwarmMember> {
    const snap = this.getSnapshot(swarmId)
    if (!snap) throw new Error(`Swarm not found: ${swarmId}`)
    let member = this.store.getMember(swarmId, memberName)
    if (!member) throw new Error(`Member not found: ${memberName}`)
    if (this.runningTurns.has(`${swarmId}:${memberName}`)) return member

    if (opts?.failover) {
      const isHostOnlyInProc = member.backend === 'dsh-in-process' && !this.configuredProviderKeys().has(member.providerId)
      if (!isHostOnlyInProc) {
        this.degradedBackends.set(member.backend, Date.now() + 15 * 60_000)
      }
      const catalog = await this.getCatalog()
      const currentTarget = `${member.backend}::${member.providerId}::${member.modelId}`
      const fallback = this.pickHealthyFallbackModel(
        catalog,
        isHostOnlyInProc
          ? { providerId: member.providerId, target: currentTarget }
          : { backend: member.backend, target: currentTarget },
        member.role,
        swarmId,
      )
      if (fallback && fallback.target !== currentTarget) {
        const prevLabel = member.modelLabel
        const prevBackend = member.backend
        member = await this.switchMemberModel({
          swarmId,
          name: memberName,
          target: fallback.target,
          failover: true,
          reason: opts.reason || `续跑自动切换备用旗舰 (原通道 ${prevLabel} 不可达)`,
        })
        const notice = this.store.appendPost({
          swarmId,
          channel: memberName === 'coordinator' ? SWARM_EXEC_CHANNEL : member.channels[0] ?? SWARM_MAIN_CHANNEL,
          author: 'swarm-monitor',
          mentions: [],
          tags: ['failover'],
          text: `[failover] @${memberName} 已从不可达通道 **${prevLabel}** (${prevBackend}) 自动无缝切换至备用旗舰 **${member.modelLabel}** (${member.backend}) 并立即续跑任务！`,
        })
        this.emit({ type: 'swarm.post', swarmId, post: notice })
      }
    }

    const cleared: SwarmMember = {
      ...member,
      state: 'waiting',
      error: null,
      quotaError: null,
      lastActiveAt: Date.now(),
    }
    this.store.upsertMember(swarmId, cleared)
    this.emit({ type: 'swarm.member', swarmId, member: cleared })

    const customPrompt = opts?.prompt?.trim()
    const prompt =
      customPrompt ||
      (memberName === 'coordinator'
        ? buildCoordinatorPrompt(swarmId, snap.title, snap.task)
        : member.role === 'squad_lead' && member.squadId
          ? buildSquadLeadPrompt({
              swarmTitle: snap.title,
              lead: cleared,
              squad: this.store.getSquad(swarmId, member.squadId)!,
              upstreamMemory: snap.globalMemory,
              maxSquadDepth: this.maxSquadDepth,
            })
          : buildWorkerPrompt({
              swarmTitle: snap.title,
              member: cleared,
              brief: cleared.brief || snap.task,
              squad: cleared.squadId ? this.store.getSquad(swarmId, cleared.squadId) : null,
              squadMemory: '',
            }))

    void this.dispatchTurn(swarmId, memberName, prompt, Boolean(opts?.failover))
    return cleared
  }

  triggerRetro(input: { swarmId: string; callerName?: string; squadId?: string; reason?: string }): SwarmPost {
    const channel = input.squadId ? `squad-${input.squadId.replace(/^squad-/, '')}` : SWARM_EXEC_CHANNEL
    const reason = input.reason?.trim() || '触发阶段复盘：请总结卡点根因写入 .swarm-memory，并评估是否需要 respawn 升档。'
    return this.postToBoard({
      swarmId: input.swarmId,
      author: input.callerName || 'human',
      channel,
      text: `@all [retro-required] ${reason}`,
    })
  }

  listTranscript(swarmId: string, memberName: string, afterId = 0, limit = 150): SwarmTranscriptEvent[] {
    const rows = this.store.listTranscriptEvents(swarmId, memberName, { afterId, limit })
    const prefix = `${swarmId}:${memberName}:`
    const liveById = new Map<number, (typeof this.activeStreams extends Map<string, infer V> ? V : never)>()
    for (const [k, s] of this.activeStreams) {
      if (k.startsWith(prefix)) liveById.set(s.id, s)
    }
    if (liveById.size === 0) return rows
    return rows.map((row) => {
      const live = liveById.get(row.id)
      if (!live) return row
      return {
        ...row,
        text: live.text,
        status: live.status,
        updatedAt: live.updatedAt,
        durationMs: Math.max(1, live.updatedAt - live.createdAt),
      }
    })
  }

  recordTranscript(input: {
    swarmId: string
    memberName: string
    kind: SwarmTranscriptEvent['kind']
    title?: string | null
    text: string
    delta?: boolean
    streamId?: string | null
    turnIndex?: number | null
    status?: 'streaming' | 'done' | 'error' | null
    durationMs?: number | null
    modelLabel?: string | null
    toolCallId?: string | null
  }): SwarmTranscriptEvent {
    const now = Date.now()
    const member = this.store.getMember(input.swarmId, input.memberName)
    const modelLabel = input.modelLabel ?? member?.modelLabel ?? null
    const turnIndex = input.turnIndex ?? (member ? member.turns + 1 : 1)
    const memberKey = `${input.swarmId}:${input.memberName}`

    // Track real-time short activity label for the left model roster
    if (input.kind === 'thought' && input.status !== 'done') {
      this.liveActivities.set(memberKey, '深度思考中...')
    } else if (input.kind === 'tool_call') {
      this.liveActivities.set(memberKey, `调用 ${input.title || 'tool'}...`)
    } else if (input.kind === 'assistant' && input.status !== 'done') {
      this.liveActivities.set(memberKey, '流式输出中...')
    } else if (input.kind === 'approval') {
      this.liveActivities.set(memberKey, `等待审批 ${input.title || ''}`.trim())
    }

    // Coalesced token-by-token streaming path
    if (input.delta && input.streamId) {
      const streamKey = `${input.swarmId}:${input.memberName}:${input.streamId}`
      let entry = this.activeStreams.get(streamKey)
      const nextStatus: 'streaming' | 'done' | 'error' = input.status ?? 'streaming'

      if (!entry) {
        const created = this.store.appendTranscriptEvent({
          swarmId: input.swarmId,
          memberName: input.memberName,
          kind: input.kind,
          title: input.title ?? null,
          text: input.text,
          streamId: input.streamId,
          turnIndex,
          status: nextStatus,
          durationMs: input.durationMs ?? null,
          modelLabel,
          toolCallId: input.toolCallId ?? null,
          now,
        })
        entry = {
          id: created.id,
          swarmId: input.swarmId,
          memberName: input.memberName,
          streamId: input.streamId,
          kind: input.kind,
          title: created.title,
          text: created.text,
          turnIndex,
          status: nextStatus,
          modelLabel,
          toolCallId: input.toolCallId ?? null,
          createdAt: created.createdAt,
          updatedAt: now,
          lastFlushAt: now,
          dirty: false,
        }
        if (nextStatus === 'streaming') {
          this.activeStreams.set(streamKey, entry)
        }
      } else {
        if (input.text) {
          entry.text = (entry.text + input.text).slice(0, 48_000)
          entry.dirty = true
        }
        if (input.title) entry.title = input.title
        entry.status = nextStatus
        entry.updatedAt = now

        const shouldFlush = nextStatus !== 'streaming' || now - entry.lastFlushAt >= 180
        if (shouldFlush) {
          const durationMs = input.durationMs ?? Math.max(1, now - entry.createdAt)
          this.store.updateTranscriptEventById(entry.id, {
            text: entry.dirty ? entry.text : undefined,
            title: entry.title,
            status: nextStatus,
            durationMs: nextStatus === 'streaming' ? null : durationMs,
            updatedAt: now,
          })
          entry.lastFlushAt = now
          entry.dirty = false
        }
        if (nextStatus !== 'streaming') {
          this.activeStreams.delete(streamKey)
        }
      }

      const durationMs = input.durationMs ?? (nextStatus !== 'streaming' ? Math.max(1, now - entry.createdAt) : null)
      this.emit({
        type: 'swarm.transcript_delta',
        swarmId: input.swarmId,
        memberName: input.memberName,
        id: entry.id,
        streamId: entry.streamId,
        kind: entry.kind,
        delta: input.text,
        title: entry.title,
        status: nextStatus,
        turnIndex: entry.turnIndex,
        durationMs,
        modelLabel: entry.modelLabel,
        toolCallId: entry.toolCallId,
        createdAt: entry.createdAt,
        updatedAt: now,
      })

      return {
        id: entry.id,
        swarmId: entry.swarmId,
        memberName: entry.memberName,
        kind: entry.kind,
        title: entry.title,
        text: entry.text,
        streamId: entry.streamId,
        turnIndex: entry.turnIndex,
        status: nextStatus,
        durationMs,
        modelLabel: entry.modelLabel,
        toolCallId: entry.toolCallId,
        createdAt: entry.createdAt,
        updatedAt: now,
      }
    }

    const ev = this.store.appendTranscriptEvent({
      swarmId: input.swarmId,
      memberName: input.memberName,
      kind: input.kind,
      title: input.title ?? null,
      text: input.text,
      streamId: input.streamId ?? null,
      turnIndex,
      status: input.status ?? 'done',
      durationMs: input.durationMs ?? null,
      modelLabel,
      toolCallId: input.toolCallId ?? null,
      now,
    })
    this.emit({ type: 'swarm.transcript', swarmId: input.swarmId, event: ev })
    return ev
  }

  private flushMemberStreams(swarmId: string, memberName: string): void {
    const prefix = `${swarmId}:${memberName}:`
    const now = Date.now()
    for (const [k, entry] of [...this.activeStreams.entries()]) {
      if (!k.startsWith(prefix)) continue
      const durationMs = Math.max(1, now - entry.createdAt)
      this.store.updateTranscriptEventById(entry.id, {
        text: entry.text,
        title: entry.title,
        status: 'done',
        durationMs,
        updatedAt: now,
      })
      this.activeStreams.delete(k)
      this.emit({
        type: 'swarm.transcript_delta',
        swarmId: entry.swarmId,
        memberName: entry.memberName,
        id: entry.id,
        streamId: entry.streamId,
        kind: entry.kind,
        delta: '',
        title: entry.title,
        status: 'done',
        turnIndex: entry.turnIndex,
        durationMs,
        modelLabel: entry.modelLabel,
        toolCallId: entry.toolCallId,
        createdAt: entry.createdAt,
        updatedAt: now,
      })
    }
    this.liveActivities.delete(`${swarmId}:${memberName}`)
  }

  sendDirectInstruction(swarmId: string, memberName: string, text: string): SwarmPost {
    const m = this.store.getMember(swarmId, memberName)
    if (!m) throw new Error(`Member not found: ${memberName}`)
    const clean = text.trim()
    if (!clean) throw new Error('指令内容不能为空')
    const prefixed = clean.toLowerCase().includes(`@${memberName.toLowerCase()}`) ? clean : `@${memberName} ${clean}`
    return this.postToBoard({
      swarmId,
      author: 'human',
      channel: m.channels[0] ?? SWARM_MAIN_CHANNEL,
      text: prefixed,
    })
  }

  resolveMemberApproval(swarmId: string, memberName: string, decision: 'allow' | 'deny'): SwarmMember {
    const key = `${swarmId}:${memberName}`
    const pending = this.pendingApprovals.get(key)
    const m = this.store.getMember(swarmId, memberName)
    if (!m) throw new Error(`Member not found: ${memberName}`)
    if (pending) {
      this.pendingApprovals.delete(key)
      pending.resolve(decision)
    }
    const updated: SwarmMember = {
      ...m,
      state: m.state === 'awaiting' ? 'working' : m.state,
      pendingApproval: null,
      lastActiveAt: Date.now(),
    }
    this.store.upsertMember(swarmId, updated)
    this.recordTranscript({
      swarmId,
      memberName,
      kind: 'approval',
      title: pending?.approval.toolName ?? 'approval',
      text: `人工审批决定：${decision === 'allow' ? '已允许 (allow_once)' : '已拒绝 (reject_once)'}`,
    })
    this.emit({ type: 'swarm.member', swarmId, member: updated })
    return updated
  }

  async respawnMember(input: { swarmId: string; name: string; handoff: string; escalate?: boolean; dispatch?: boolean }): Promise<SwarmMember> {
    const m = this.store.getMember(input.swarmId, input.name)
    if (!m) throw new Error(`Member not found: ${input.name}`)
    await this.drivers.get(m.backend)?.stop(input.swarmId, m.name)

    let next: SwarmMember = {
      ...m,
      sessionId: null,
      state: 'waiting',
      consecutiveRejects: 0,
      pendingWake: false,
      error: null,
      lastActiveAt: Date.now(),
    }
    if (input.escalate) {
      const switched = await this.switchMemberModel({ swarmId: input.swarmId, name: m.name, escalate: true })
      next = { ...switched, sessionId: null, consecutiveRejects: 0, state: 'waiting' }
    } else {
      this.store.upsertMember(input.swarmId, next)
    }

    const post = this.store.appendPost({
      swarmId: input.swarmId,
      channel: next.channels[0] ?? SWARM_MAIN_CHANNEL,
      author: next.parentName ?? 'coordinator',
      mentions: [next.name],
      text: `@${next.name} [respawn${input.escalate ? ' · 升档' : ''}] 已干净重启上下文（${next.modelLabel}）。精简交接：${input.handoff}`,
    })
    this.emit({ type: 'swarm.post', swarmId: input.swarmId, post })
    this.emit({ type: 'swarm.member', swarmId: input.swarmId, member: next })

    if (input.dispatch !== false) {
      const snap = this.getSnapshot(input.swarmId)!
      const sq = next.squadId ? this.store.getSquad(input.swarmId, next.squadId) : null
      const sqMem = sq ? this.workspaces.readMemory(this.workspaces.squadMemoryPath(snap.workspacePath, sq.id)) : ''
      const prompt = buildWorkerPrompt({
        swarmTitle: snap.title,
        member: next,
        brief: input.handoff,
        squad: sq,
        squadMemory: sqMem,
      })
      void this.dispatchTurn(input.swarmId, next.name, prompt)
    }

    return next
  }

  async killMember(swarmId: string, name: string): Promise<SwarmMember> {
    const m = this.store.getMember(swarmId, name)
    if (!m) throw new Error(`Member not found: ${name}`)
    this.clearHibernateTimer(`${swarmId}:${name}`)
    await this.drivers.get(m.backend)?.stop(swarmId, name)
    await this.workspaces.cleanup(m.workspace)
    const killed: SwarmMember = { ...m, state: 'killed', pendingWake: false, lastActiveAt: Date.now() }
    this.store.upsertMember(swarmId, killed)
    this.emit({ type: 'swarm.member', swarmId, member: killed })
    this.emitSwarmSummary(swarmId)
    return killed
  }

  async stopSwarm(swarmId: string): Promise<void> {
    const members = this.store.listMembers(swarmId)
    for (const m of members) {
      this.clearHibernateTimer(`${swarmId}:${m.name}`)
      if (m.state !== 'killed') {
        await this.drivers.get(m.backend)?.stop(swarmId, m.name)
        this.store.upsertMember(swarmId, { ...m, state: 'stopped', pendingWake: false })
      }
    }
    this.store.updateSwarmMeta(swarmId, { status: 'stopped' })
    this.emitSwarmSummary(swarmId)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const [, p] of this.pendingApprovals) p.resolve('deny')
    this.pendingApprovals.clear()
    for (const t of this.hibernateTimers.values()) clearTimeout(t)
    this.hibernateTimers.clear()
    for (const s of this.store.listSwarms()) {
      for (const m of this.store.listMembers(s.id)) {
        await this.drivers.get(m.backend)?.hibernate(s.id, m.name)
      }
    }
  }

  // ---- Coordinator Auto-Wake (Autonomous Driver Dispatch OR DSH live root Agent.followup) ----

  async wakeCoordinator(swarmId: string): Promise<boolean> {
    if (this.disposed) return false
    const snap = this.getSnapshot(swarmId)
    if (!snap || snap.status !== 'active') return false
    const coord = this.store.getMember(swarmId, 'coordinator')
    if (!coord || coord.state === 'killed' || coord.state === 'stopped') return false

    if (this.isAutonomousCoordinator(coord)) {
      await this.wakeMember(swarmId, 'coordinator')
      return true
    }

    if (!this.onCoordinatorWake || !snap.rootSessionId) return false

    const unread = this.store.listPosts(swarmId, {
      channels: [SWARM_EXEC_CHANNEL, SWARM_MAIN_CHANNEL],
      afterSeq: coord.cursorSeq,
      limit: 30,
    })
    if (unread.length === 0) return false

    const maxSeq = unread[unread.length - 1]!.seq
    this.store.upsertMember(swarmId, { ...coord, cursorSeq: maxSeq, lastActiveAt: Date.now() })
    this.store.bumpCounters(swarmId, { totalWakes: 1 })

    const wakePrompt = buildWakePrompt(snap.title, coord, unread)
    await this.onCoordinatorWake({
      swarmId,
      rootSessionId: snap.rootSessionId,
      prompt: wakePrompt,
      unreadCount: unread.length,
    })
    return true
  }

  // ---- Internal Turn Execution & Coalesced Wakeup ----

  async wakeMember(swarmId: string, memberName: string): Promise<void> {
    if (this.disposed) return
    const key = `${swarmId}:${memberName}`
    if (this.runningTurns.has(key)) return
    const snap = this.getSnapshot(swarmId)
    const member = this.store.getMember(swarmId, memberName)
    if (!snap || !member || member.state === 'killed' || member.state === 'stopped') return

    const unread = this.store.listPosts(swarmId, {
      channels: member.role === 'coordinator' ? undefined : member.channels,
      afterSeq: member.cursorSeq,
      limit: 50,
    })
    if (unread.length === 0 && !member.pendingWake) return

    this.store.bumpCounters(swarmId, { totalWakes: 1 })
    const latestSeq = unread.length > 0 ? unread[unread.length - 1]!.seq : member.cursorSeq
    this.store.upsertMember(swarmId, { ...member, cursorSeq: Math.max(member.cursorSeq, latestSeq), pendingWake: false })
    const wakePrompt = buildWakePrompt(snap.title, member, unread)
    await this.dispatchTurn(swarmId, memberName, wakePrompt)
  }

  async dispatchTurn(
    swarmId: string,
    memberName: string,
    prompt: string,
    isFailoverRetry = false,
    stepContinueCount = 0,
  ): Promise<void> {
    const key = `${swarmId}:${memberName}`
    if (this.runningTurns.has(key)) return
    this.clearHibernateTimer(key)

    const snap = this.getSnapshot(swarmId)
    const member = this.store.getMember(swarmId, memberName)
    if (!snap || !member || member.state === 'killed' || member.state === 'stopped') return

    const driver = this.drivers.get(member.backend)
    if (!driver) {
      this.store.upsertMember(swarmId, { ...member, state: 'error', error: `Missing execution driver: ${member.backend}` })
      return
    }

    this.runningTurns.add(key)
    const working: SwarmMember = {
      ...member,
      state: 'working',
      pendingWake: false,
      error: null,
      quotaError: null,
      pendingApproval: null,
      lastActiveAt: Date.now(),
    }
    this.store.upsertMember(swarmId, working)
    this.emit({ type: 'swarm.member', swarmId, member: working })

    let failoverRetryPrompt: string | null = null
    let stepContinuePrompt: string | null = null

    try {
      const apiUrl = this.internalApiUrl()
      const mcp =
        apiUrl && this.mcpBridgeScriptPath
          ? { bridgeScriptPath: this.mcpBridgeScriptPath, apiUrl, token: this.internalAuthToken }
          : undefined

      const provider = this.store.listProviders().find((p) => p.id === member.providerId && p.enabled)
      const providerKey = provider ? this.secrets.get(provider.id, provider.apiKeyEnv) : null

      const onApprovalRequest =
        this.approvalMode === 'ask'
          ? (req: { toolName: string; kind: string; summary: string }) =>
              new Promise<'allow' | 'deny'>((resolve) => {
                const approval: SwarmPendingApproval = {
                  id: `apr_${randomUUID().slice(0, 8)}`,
                  toolName: req.toolName,
                  kind: req.kind,
                  summary: req.summary,
                  createdAt: Date.now(),
                }
                this.pendingApprovals.set(key, { approval, resolve })
                const cur = this.store.getMember(swarmId, memberName) ?? working
                const awaiting: SwarmMember = { ...cur, state: 'awaiting', pendingApproval: approval, lastActiveAt: Date.now() }
                this.store.upsertMember(swarmId, awaiting)
                this.recordTranscript({
                  swarmId,
                  memberName,
                  kind: 'approval',
                  title: req.toolName,
                  text: `等待人工审批：${req.summary}`,
                })
                this.emit({ type: 'swarm.member', swarmId, member: awaiting })
              })
          : undefined

      const res = await driver.runTurn({
        swarmId,
        memberName,
        sessionId: member.sessionId,
        cwd: member.workspace.dir,
        providerId: member.providerId,
        modelId: member.modelId,
        effort: member.effort,
        capability: member.capability,
        prompt,
        mcp,
        providerOverride:
          provider && providerKey
            ? { api: provider.api, baseUrl: provider.baseUrl, apiKey: providerKey }
            : undefined,
        parentSessionId: snap.rootSessionId,
        onEvent: (ev) => {
          if (!this.disposed) {
            this.recordTranscript({
              swarmId,
              memberName,
              kind: ev.kind,
              title: ev.title ?? null,
              text: ev.text,
              delta: ev.delta,
              streamId: ev.streamId ?? null,
              status: ev.status ?? null,
              durationMs: ev.durationMs ?? null,
              toolCallId: ev.toolCallId ?? null,
            })
          }
        },
        executeSwarmTool: (toolName, args) => this.executeSwarmTool(swarmId, memberName, toolName, args),
        onApprovalRequest,
      })

      if (this.disposed) return
      const targetKey = `${member.backend}::${member.providerId}::${member.modelId}`
      this.router.recordOutcome(targetKey, res.ok, res.durationMs)

      // 429 / Quota-Exhausted Auto-Failover & `paused_quota` Circuit Breaker!
      if (!res.ok && res.error && QUOTA_ERROR_RE.test(res.error)) {
        this.router.recordQuotaExhausted(targetKey)
        this.recordTranscript({
          swarmId,
          memberName,
          kind: 'status',
          title: '429 额度熔断',
          text: `检测到额度/限流异常：${res.error}`,
        })

        if (!isFailoverRetry) {
          try {
            const catalog = await this.getCatalog()
            const allowedSet =
              catalog.routingPolicy?.allowedBackends && catalog.routingPolicy.allowedBackends.length > 0
                ? new Set(catalog.routingPolicy.allowedBackends)
                : null
            const alternateExists = catalog.models.some(
              (m) =>
                (!allowedSet || allowedSet.has(m.backend)) &&
                m.target !== targetKey &&
                !this.router.isTargetQuotaExhausted(m.target) &&
                m.quota.state !== 'exhausted',
            )
            if (alternateExists) {
              const switched = await this.switchMemberModel({
                swarmId,
                name: memberName,
                failover: true,
                reason: `429 自动熔断换路 (原通道 ${member.modelLabel} 限流)`,
              })
              if (`${switched.backend}::${switched.providerId}::${switched.modelId}` !== targetKey) {
                const notice = this.store.appendPost({
                  swarmId,
                  channel: switched.channels[0] ?? SWARM_MAIN_CHANNEL,
                  author: 'swarm-monitor',
                  mentions: [memberName],
                  tags: ['failover'],
                  text: `@${memberName} [failover] 原模型 ${member.modelLabel} 触发 429/额度限制，已自动切换至 **${switched.modelLabel}** (${switched.backend}) 继续执行。`,
                })
                this.emit({ type: 'swarm.post', swarmId, post: notice })
                failoverRetryPrompt = prompt
                return
              }
            }
          } catch {
            // Fall through cleanly into paused_quota
          }
        }

        const cur = this.store.getMember(swarmId, memberName) ?? working
        const paused: SwarmMember = {
          ...cur,
          state: 'paused_quota',
          quotaError: res.error,
          error: res.error,
          pendingApproval: null,
          lastActiveAt: Date.now(),
        }
        this.store.upsertMember(swarmId, paused)
        this.emit({ type: 'swarm.member', swarmId, member: paused })
        const alertPost = this.store.appendPost({
          swarmId,
          channel: paused.channels[0] ?? SWARM_MAIN_CHANNEL,
          author: 'swarm-monitor',
          mentions: [paused.parentName ?? 'coordinator'],
          tags: ['blocked'],
          text: `@${paused.parentName ?? 'coordinator'} [blocked] @${memberName} 触发额度耗尽（无可用备用通道），已暂停于 \`paused_quota\`：${res.error.slice(0, 240)}`,
        })
        this.emit({ type: 'swarm.post', swarmId, post: alertPost })
        return
      }

      // Transport / Proxy TLS / Host Subagent / External CLI Outage Auto-Failover
      if (!res.ok && res.error && !isFailoverRetry && TRANSPORT_FAILOVER_RE.test(res.error)) {
        const isHostOnlyInProc = member.backend === 'dsh-in-process' && !this.configuredProviderKeys().has(member.providerId)
        if (!isHostOnlyInProc) {
          this.degradedBackends.set(member.backend, Date.now() + 15 * 60_000)
        }
        this.recordTranscript({
          swarmId,
          memberName,
          kind: 'status',
          title: '通道异常熔断 · 自动切换健康模型',
          text: `原通道 ${member.modelLabel} (${member.backend}/${member.providerId}) 执行异常：${res.error}`,
        })
        try {
          const catalog = await this.getCatalog()
          const fallback = this.pickHealthyFallbackModel(
            catalog,
            isHostOnlyInProc
              ? { providerId: member.providerId, target: targetKey }
              : { backend: member.backend, target: targetKey },
            member.role,
            swarmId,
          )
          if (fallback && fallback.target !== targetKey) {
            const switched = await this.switchMemberModel({
              swarmId,
              name: memberName,
              target: fallback.target,
              failover: true,
              reason: `通道运行异常自动熔断切换 (原通道 ${member.modelLabel} 失败)`,
            })
            const noticeChannel = memberName === 'coordinator' ? SWARM_EXEC_CHANNEL : switched.channels[0] ?? SWARM_MAIN_CHANNEL
            const notice = this.store.appendPost({
              swarmId,
              channel: noticeChannel,
              author: 'swarm-monitor',
              mentions: [],
              tags: ['failover'],
              text: `[failover] @${memberName} 原通道 **${member.modelLabel}** (${member.backend}) 发生运行/网络异常，已自动无缝切换至健康模型 **${switched.modelLabel}** (${switched.backend}) 继续执行任务！`,
            })
            this.emit({ type: 'swarm.post', swarmId, post: notice })
            failoverRetryPrompt = prompt
            return
          }
        } catch {
          // Fall through cleanly into standard error reporting
        }
      }

      const refreshed = this.store.getMember(swarmId, memberName) ?? working
      const inspectedWs = await this.workspaces.inspect(refreshed.workspace)
      const profile = classifyModel({ backend: member.backend, modelId: member.modelId })
      const turnCost = estimateCostUsd({
        modelId: member.modelId,
        tier: profile.tier,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        cacheReadTokens: res.cacheReadTokens,
      })

      const finished: SwarmMember = {
        ...refreshed,
        sessionId: res.sessionId ?? refreshed.sessionId,
        workspace: inspectedWs,
        turns: refreshed.turns + 1,
        inputTokens: refreshed.inputTokens + res.inputTokens,
        outputTokens: refreshed.outputTokens + res.outputTokens,
        cacheReadTokens: refreshed.cacheReadTokens + res.cacheReadTokens,
        estimatedCostUsd: Math.round((refreshed.estimatedCostUsd + turnCost) * 1_000_000) / 1_000_000,
        state: res.ok ? 'waiting' : 'error',
        error: res.ok ? null : res.error ?? 'Turn failed',
        quotaError: null,
        pendingApproval: null,
        lastActiveAt: Date.now(),
      }
      this.store.upsertMember(swarmId, finished)
      this.emit({ type: 'swarm.member', swarmId, member: finished })

      if (!res.ok && finished.error) {
        this.recordTranscript({
          swarmId,
          memberName,
          kind: 'status',
          title: '执行失败',
          text: finished.error,
          status: 'error',
        })
      }

      if (res.ok && res.truncatedByStepLimit && stepContinueCount < 3) {
        this.recordTranscript({
          swarmId,
          memberName,
          kind: 'status',
          title: `单轮步数上限 · 自动续接 (${stepContinueCount + 1}/3)`,
          text: '上下文已保留，正在自动续接执行下一步（请勿重复只读探索，立即派发或落盘修改）...',
        })
        stepContinuePrompt =
          '[系统自动续接] 你刚才触达了单轮工具步数上限，前面已读取的文件与探索结果均已保留在当前上下文中。请勿重复探测，立刻执行下一步实质工作（派发小队/修改目标文件/跑验收命令），完成后调用 board_post 汇报并调用 swarm_park。'
      }

      // If the agent produced direct text output without calling board_post, mirror a concise summary to its channel
      if (res.ok && !stepContinuePrompt && res.output.trim()) {
        const recentByMember = this.store
          .listPosts(swarmId, { channels: finished.channels, afterSeq: member.cursorSeq, limit: 20 })
          .some((p) => p.author === memberName)
        if (!recentByMember) {
          if (memberName === 'coordinator') {
            this.postToBoard({
              swarmId,
              author: memberName,
              channel: SWARM_EXEC_CHANNEL,
              text: res.output.slice(0, 3000),
            })
          } else {
            const parentTarget = finished.parentName ?? 'coordinator'
            this.postToBoard({
              swarmId,
              author: memberName,
              channel: finished.channels[0] ?? SWARM_MAIN_CHANNEL,
              text: `@${parentTarget} ${res.output.slice(0, 3000)}`,
            })
          }
        }
      }
    } finally {
      this.flushMemberStreams(swarmId, memberName)
      this.runningTurns.delete(key)
      if (!this.disposed) {
        if (failoverRetryPrompt !== null) {
          void this.dispatchTurn(swarmId, memberName, failoverRetryPrompt, true, stepContinueCount)
        } else if (stepContinuePrompt !== null) {
          void this.dispatchTurn(swarmId, memberName, stepContinuePrompt, isFailoverRetry, stepContinueCount + 1)
        } else {
          const after = this.store.getMember(swarmId, memberName)
          if (after && after.pendingWake && after.state !== 'killed' && after.state !== 'stopped' && after.state !== 'paused_quota') {
            void this.wakeMember(swarmId, memberName)
          } else if (after && after.state === 'waiting') {
            this.scheduleHibernateEviction(swarmId, memberName)
          }
        }
        this.emitSwarmSummary(swarmId)
      }
    }
  }

  private async resolveModelTarget(input: {
    swarmId: string
    task: string
    role: SwarmMemberRole
    requiresVision?: boolean
    target?: string
    autoRoute?: boolean
    escalated?: boolean
    failover?: boolean
    excludeTargets?: readonly string[]
  }): Promise<{
    backend: SwarmBackendKind
    providerId: string
    modelId: string
    modelLabel: string
    effort: string | null
    decision?: SwarmRoutingDecision
  }> {
    if (input.target && input.target.includes('::')) {
      const [backend, providerId, ...rest] = input.target.split('::')
      const modelId = rest.join('::')
      return {
        backend: backend as SwarmBackendKind,
        providerId: providerId || 'default',
        modelId: modelId || 'default',
        modelLabel: modelId || input.target,
        effort: null,
      }
    }
    const catalog = await this.getCatalog()
    if (catalog.models.length === 0) {
      return {
        backend: 'dsh-in-process',
        providerId: 'deepseek',
        modelId: 'deepseek-reasoner',
        modelLabel: 'DeepSeek Reasoner (Default)',
        effort: 'high',
      }
    }
    const decision = await this.routeSubtask({
      swarmId: input.swarmId,
      task: input.task,
      role: input.role,
      requiresVision: input.requiresVision,
      escalated: input.escalated,
      failover: input.failover,
      excludeTargets: input.excludeTargets,
    })
    return {
      backend: decision.backend,
      providerId: decision.providerId,
      modelId: decision.modelId,
      modelLabel: decision.modelLabel,
      effort: decision.effort,
      decision,
    }
  }

  // ---- Unified Tool Execution Entry (shared by Host ctx.tools AND external MCP Bridge!) ----

  async executeSwarmTool(
    swarmId: string,
    callerName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (toolName === 'board_post') {
      return this.postToBoard({
        swarmId,
        author: callerName,
        text: String(args.text ?? ''),
        channel: typeof args.channel === 'string' ? args.channel : undefined,
      })
    }
    if (toolName === 'board_read') {
      return {
        posts: this.readBoard({
          swarmId,
          callerName,
          channel: typeof args.channel === 'string' ? args.channel : undefined,
          afterSeq: typeof args.afterSeq === 'number' ? args.afterSeq : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        }),
      }
    }
    if (toolName === 'swarm_park') {
      return this.parkMember(swarmId, callerName)
    }
    if (toolName !== 'swarm_control') {
      throw new Error(`Unknown swarm tool: ${toolName}`)
    }

    const action = String(args.action ?? '')
    switch (action) {
      case 'models': {
        const cat = await this.getCatalog()
        const allowed = cat.routingPolicy?.allowedBackends
        if (allowed && allowed.length > 0) {
          const set = new Set(allowed)
          return { ...cat, models: cat.models.filter((m) => set.has(m.backend)) }
        }
        return cat
      }
      case 'route':
        return this.routeSubtask({
          swarmId,
          task: String(args.task ?? args.brief ?? ''),
          role: typeof args.role === 'string' ? (args.role as SwarmMemberRole) : undefined,
          requiresVision: Boolean(args.requiresVision),
          estimatedFiles: typeof args.estimatedFiles === 'number' ? args.estimatedFiles : undefined,
          escalated: Boolean(args.escalate),
        })
      case 'status':
      case 'telemetry':
        return this.getSnapshot(swarmId)
      case 'title':
        this.store.updateSwarmMeta(swarmId, { title: String(args.title ?? '') })
        this.emitSwarmSummary(swarmId)
        return { ok: true }
      case 'plan':
        return this.updatePlan(swarmId, args.plan as Omit<SwarmPlan, 'updatedAt'>)
      case 'create_squad': {
        const callerMember = this.store.getMember(swarmId, callerName)
        const inferredParent =
          typeof args.parentSquadId === 'string' && args.parentSquadId.trim()
            ? args.parentSquadId.trim()
            : callerName !== 'coordinator' && callerMember?.squadId
              ? callerMember.squadId
              : undefined
        return this.createSquad({
          swarmId,
          callerName,
          squadId: String(args.squadId ?? ''),
          title: String(args.title ?? args.squadId ?? 'Squad'),
          goal: String(args.goal ?? ''),
          parentSquadId: inferredParent,
          workspace: args.workspace === 'inherit' ? 'inherit' : 'share',
          target: typeof args.target === 'string' ? args.target : undefined,
          autoRoute: args.autoRoute !== false,
        })
      }
      case 'add': {
        const callerMember = this.store.getMember(swarmId, callerName)
        const inferredSquad =
          typeof args.squadId === 'string' && args.squadId.trim()
            ? args.squadId.trim()
            : callerName !== 'coordinator' && callerMember?.squadId
              ? callerMember.squadId
              : undefined
        return this.addMembers({
          swarmId,
          callerName,
          name: String(args.name ?? 'worker'),
          brief: String(args.brief ?? ''),
          role: typeof args.role === 'string' ? (args.role as SwarmMemberRole) : undefined,
          squadId: inferredSquad,
          workspace: args.workspace === 'inherit' || args.workspace === 'share' ? args.workspace : undefined,
          capability: args.capability === 'readOnly' || args.capability === 'develop' ? args.capability : undefined,
          target: typeof args.target === 'string' ? args.target : undefined,
          autoRoute: args.autoRoute !== false,
          requiresVision: Boolean(args.requiresVision),
          tasks: Array.isArray(args.tasks) ? args.tasks.map(String) : undefined,
        })
      }
      case 'memory_write':
        return {
          path: this.writeMemory({
            swarmId,
            callerName,
            scope: args.scope === 'squad' ? 'squad' : 'global',
            squadId: typeof args.squadId === 'string' ? args.squadId : undefined,
            content: String(args.content ?? ''),
          }),
        }
      case 'memory_read':
        return {
          content: this.readMemory({
            swarmId,
            scope: args.scope === 'squad' ? 'squad' : 'global',
            squadId: typeof args.squadId === 'string' ? args.squadId : undefined,
          }),
        }
      case 'model':
        return this.switchMemberModel({
          swarmId,
          name: String(args.name ?? ''),
          target: typeof args.target === 'string' ? args.target : undefined,
          escalate: Boolean(args.escalate),
        })
      case 'respawn':
        return this.respawnMember({
          swarmId,
          name: String(args.name ?? ''),
          handoff: String(args.handoff ?? args.brief ?? ''),
          escalate: Boolean(args.escalate),
        })
      case 'retro':
        return this.postToBoard({
          swarmId,
          author: callerName,
          channel: typeof args.squadId === 'string' ? `squad-${args.squadId}` : SWARM_EXEC_CHANNEL,
          text: `@all [retro-required] ${String(args.reason ?? '触发阶段复盘，请先沉淀根因至记忆文件再继续推进。')}`,
        })
      case 'kill':
        return this.killMember(swarmId, String(args.name ?? ''))
      default:
        throw new Error(`Unsupported swarm_control action: ${action}`)
    }
  }
}

function toRouteSummary(decision?: SwarmRoutingDecision, fallbackReason?: string): SwarmRouteSummary | null {
  if (!decision) {
    if (!fallbackReason) return null
    return { tier: 'balanced', source: 'explicit', confidence: 1, latencyMs: 1, reason: fallbackReason }
  }
  return {
    tier: decision.tier,
    source: decision.source,
    confidence: decision.confidence,
    latencyMs: decision.latencyMs,
    reason: decision.reason,
  }
}

export function resolvePluginDirFromFile(metaUrl: string): string {
  return path.resolve(path.dirname(new URL(metaUrl).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
}
