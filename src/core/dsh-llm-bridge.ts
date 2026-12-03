/**
 * Native DSH `ctx.llm` Adapter Bridge (`SwarmDshLlmAdapter`):
 *
 * Exposes all ready Swarm Pilots (Google Antigravity, ZCode, Claude Code, Codex, Gemini CLI,
 * OpenCode, Custom ACP) AND all user-configured API/Coding Plan providers directly inside DSH's
 * native chat Model Selector dropdown (`DeepSeek-V41-Flash High ^`)!
 *
 * Route IDs are strictly prefixed with `swarm-`:
 *  - `swarm-antigravity`  -> Google Antigravity (Gemini 4 Carbon / Argon / Neon / Hydrogen / Claude 5.5)
 *  - `swarm-zcode`        -> ZCode Coding Fleet (GLM-5.4 / DeepSeek V4 Pro / Kimi K3 / Qwen4 Max ...)
 *  - `swarm-<pilot>`      -> Other logged-in CLI / ACP Pilots (Claude Code, Codex, Gemini CLI, OpenCode, Custom ACP)
 *  - `swarm-api-<id>`     -> User-configured OpenAI / Anthropic / Gemini / OpenRouter API providers in SwarmStore
 *
 * Design guarantees:
 *  - Zero circularity: `dsh-plugin-swarm`'s own `InProcessDriver` ignores `swarm-*` routes on `ctx.llm`
 *  - Hot-syncs dynamically via `AdapterRegistrationHandle.replace(...)` whenever providers or pilots change
 *  - Instant 1ms `session-title` synthesis (never spawns external CLI/ACP subprocesses just to title a chat)
 *  - True token-by-token `StreamChunk` output (`reasoning-delta`, `text-delta`, `tool-call-delta`, `usage`, `finish`)
 */
import type {
  ConfiguredProvider,
  SwarmBackendKind,
  SwarmModelOption,
} from '../shared/types.ts'
import type { SwarmExecutionDriver } from './drivers/types.ts'
import { ThinkTagStreamSplitter } from './drivers/in-process.ts'
import type { SwarmSecretStore } from './providers.ts'

export const SWARM_LLM_PROVIDER_PREFIX = 'swarm-'
export const SWARM_API_PROVIDER_PREFIX = 'swarm-api-'

/** Minimal structural face of DSH's `ctx.llm` service (`@deepseek-ai/dsh-llm`). */
export interface DshLlmRegistry {
  listProviders: () => Array<{ id: string; name?: string; displayName?: string; models?: Array<{ id: string; name?: string; efforts?: string[]; vision?: boolean }> }>
  listModels?: (provider: string) => Promise<Array<{ provider: string; id: string; name: string }>>
  registerAdapter?: (providers: string[], adapter: DshLlmAdapterLike) => DshAdapterRegistrationHandle
}

export interface DshAdapterRegistrationHandle {
  (): void
  replace: (providers: string[]) => void
}

export interface DshLlmModelInfo {
  provider: string
  id: string
  name: string
  description?: string
  inputModalities?: readonly ('text' | 'image')[]
}

export interface DshLlmResolvedModelInfo extends DshLlmModelInfo {
  context?: { contextWindow: number }
  reasoning?: {
    efforts: ReadonlyArray<{ id: string; name: string; description?: string }>
    defaultEffort?: string
  }
}

export interface DshGenerateOptions {
  provider: string
  model: string
  reasoningEffort?: string
  messages: ReadonlyArray<{
    role: string
    content: ReadonlyArray<Record<string, unknown>>
    source?: Record<string, unknown>
  }>
  system?: string
  tools?: ReadonlyArray<{ name: string; description: string; parameters: Record<string, unknown> }>
  temperature?: number
  maxTokens?: number
  stop?: string[]
  signal?: AbortSignal
  sessionId?: string
  purpose?: 'compaction' | 'session-title'
}

export type DshStreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: Record<string, unknown> }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } }
  | {
      type: 'finish'
      reason:
        | { kind: 'stop' }
        | { kind: 'tool-calls' }
        | { kind: 'max-tokens' }
        | { kind: 'aborted'; failure: { message: string; code: string } }
        | { kind: 'error'; failure: { message: string; code: string } }
    }

export interface DshLlmAdapterLike {
  providerInfo: (provider: string) => { id: string; name: string }
  providerRetryPolicy: (provider: string) => undefined
  imageRequestPricing: (provider: string, model: string) => undefined
  listModels: (provider: string) => Promise<readonly DshLlmModelInfo[]>
  resolveModel: (provider: string, model: string, signal?: AbortSignal) => Promise<DshLlmResolvedModelInfo>
  prepareCall: (
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<{ model: DshLlmResolvedModelInfo; stream: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk> }>
  stream: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>
}

interface PilotRouteMeta {
  routeId: string
  backend: SwarmBackendKind
  displayName: string
  models: SwarmModelOption[]
}

const PILOT_ROUTE_NAMES: Partial<Record<SwarmBackendKind, string>> = {
  antigravity: 'Google Antigravity',
  zcode: 'ZCode Coding Fleet',
  'claude-code': 'Claude Code',
  codex: 'OpenAI Codex',
  'gemini-cli': 'Google Gemini CLI',
  opencode: 'OpenCode',
  'custom-acp': 'Custom ACP',
}

const EFFORT_LABELS: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
}

function formatEffortLabel(id: string): string {
  return EFFORT_LABELS[id.toLowerCase()] ?? id.charAt(0).toUpperCase() + id.slice(1)
}

function inferContextWindow(modelId: string): number {
  if (/gemini-4|claude-(opus|sonnet|fable)-5|gpt-6\.2|kimi-k3|qwen4/i.test(modelId)) return 1_000_000
  return 200_000
}

function extractTextFromBlocks(blocks: ReadonlyArray<Record<string, unknown>> | undefined): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text)
    }
  }
  return parts.join('\n').trim()
}

function synthesizeQuickTitle(options: DshGenerateOptions): string {
  for (const msg of options.messages) {
    if (msg.role === 'user') {
      const text = extractTextFromBlocks(msg.content).replace(/\s+/g, ' ').trim()
      if (text) return text.slice(0, 24)
    }
  }
  return '新对话'
}

/** Simple lock-free push/pull async queue to stream callback events as an AsyncIterable. */
function createAsyncQueue<T>() {
  const buf: T[] = []
  const waiters: Array<(res: IteratorResult<T>) => void> = []
  let closed = false

  return {
    push(item: T) {
      if (closed) return
      const w = waiters.shift()
      if (w) w({ value: item, done: false })
      else buf.push(item)
    },
    close() {
      if (closed) return
      closed = true
      while (waiters.length > 0) {
        waiters.shift()!({ value: undefined as unknown as T, done: true })
      }
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<T> {
      while (true) {
        if (buf.length > 0) {
          yield buf.shift()!
          continue
        }
        if (closed) return
        const next = await new Promise<IteratorResult<T>>((resolve) => waiters.push(resolve))
        if (next.done) return
        yield next.value
      }
    },
  }
}

async function readSseLines(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventType: string | null, data: string) => void,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let currentEvent: string | null = null
  let dataLines: string[] = []

  const flush = () => {
    if (dataLines.length > 0) {
      onEvent(currentEvent, dataLines.join('\n'))
      dataLines = []
    }
    currentEvent = null
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line === '') {
          flush()
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
    }
    flush()
  } finally {
    reader.releaseLock()
  }
}

/**
 * Resolve a DSH native model selector pair (`provider`, `model`) back into a Swarm target
 * (`backend::providerId::modelId`) when the user picked a `swarm-*` model in the chat dropdown.
 */
export function resolveSwarmTargetFromDshModel(
  provider: string | undefined,
  model: string | undefined,
): string | null {
  if (!provider || !model || !provider.startsWith(SWARM_LLM_PROVIDER_PREFIX)) return null
  if (provider.startsWith(SWARM_API_PROVIDER_PREFIX)) {
    const provId = provider.slice(SWARM_API_PROVIDER_PREFIX.length)
    return `dsh-in-process::${provId}::${model}`
  }
  const backend = provider.slice(SWARM_LLM_PROVIDER_PREFIX.length)
  if (backend === 'antigravity') return `antigravity::google::${model}`
  return `${backend}::${backend}::${model}`
}

export class SwarmDshLlmAdapter implements DshLlmAdapterLike {
  private pilotRoutes = new Map<string, PilotRouteMeta>()
  private apiRoutes = new Map<string, ConfiguredProvider>()
  private pilotSessions = new Map<string, string>()

  private readonly getCatalog: (force?: boolean) => Promise<{ models: SwarmModelOption[] }>
  private readonly getDriver: (backend: SwarmBackendKind) => SwarmExecutionDriver | undefined
  private readonly listConfiguredProviders: () => ConfiguredProvider[]
  private readonly secrets: SwarmSecretStore
  private readonly resolveCwd: (sessionId?: string) => string

  constructor(deps: {
    getCatalog: (force?: boolean) => Promise<{ models: SwarmModelOption[] }>
    getDriver: (backend: SwarmBackendKind) => SwarmExecutionDriver | undefined
    listConfiguredProviders: () => ConfiguredProvider[]
    secrets: SwarmSecretStore
    resolveCwd?: (sessionId?: string) => string
  }) {
    this.getCatalog = deps.getCatalog
    this.getDriver = deps.getDriver
    this.listConfiguredProviders = deps.listConfiguredProviders
    this.secrets = deps.secrets
    this.resolveCwd = deps.resolveCwd ?? (() => process.cwd())
  }

  /**
   * Refresh internal route tables from live Swarm catalog & configured providers,
   * returning the ordered list of provider route IDs to register on `ctx.llm`.
   */
  async refreshRoutes(forceCatalog = false): Promise<string[]> {
    const nextPilots = new Map<string, PilotRouteMeta>()
    const nextApis = new Map<string, ConfiguredProvider>()

    try {
      const catalog = await this.getCatalog(forceCatalog)
      const byBackend = new Map<SwarmBackendKind, SwarmModelOption[]>()
      for (const m of catalog.models) {
        if (m.backend === 'dsh-in-process') continue
        const list = byBackend.get(m.backend) ?? []
        if (!list.some((x) => x.modelId === m.modelId)) {
          list.push(m)
        }
        byBackend.set(m.backend, list)
      }

      // Preferred presentation order: Google Antigravity first, then ZCode, then other CLI/ACP pilots
      const order: SwarmBackendKind[] = [
        'antigravity',
        'zcode',
        'claude-code',
        'codex',
        'gemini-cli',
        'opencode',
        'custom-acp',
      ]
      for (const backend of order) {
        const models = byBackend.get(backend)
        if (!models || models.length === 0) continue
        const routeId = `${SWARM_LLM_PROVIDER_PREFIX}${backend}`
        nextPilots.set(routeId, {
          routeId,
          backend,
          displayName: PILOT_ROUTE_NAMES[backend] ?? backend,
          models,
        })
      }
    } catch {
      // Non-fatal: still expose configured API providers
    }

    for (const p of this.listConfiguredProviders()) {
      if (!p.enabled || !p.models || p.models.length === 0) continue
      const safeId = p.id.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
      const routeId = `${SWARM_API_PROVIDER_PREFIX}${safeId}`
      nextApis.set(routeId, p)
    }

    this.pilotRoutes = nextPilots
    this.apiRoutes = nextApis

    return [...nextPilots.keys(), ...nextApis.keys()]
  }

  providerInfo(provider: string): { id: string; name: string } {
    const pilot = this.pilotRoutes.get(provider)
    if (pilot) return { id: provider, name: pilot.displayName }
    const api = this.apiRoutes.get(provider)
    if (api) return { id: provider, name: api.displayName || api.id }
    return { id: provider, name: provider }
  }

  providerRetryPolicy(_provider: string): undefined {
    return undefined
  }

  imageRequestPricing(_provider: string, _model: string): undefined {
    return undefined
  }

  async listModels(provider: string): Promise<readonly DshLlmModelInfo[]> {
    const pilot = this.pilotRoutes.get(provider)
    if (pilot) {
      return pilot.models.map((m) => ({
        provider,
        id: m.modelId,
        name: m.modelLabel,
        description: `${pilot.displayName} · ${m.profile.tier}`,
        inputModalities: m.profile.vision ? (['text', 'image'] as const) : (['text'] as const),
      }))
    }
    const api = this.apiRoutes.get(provider)
    if (api) {
      return api.models.map((m) => ({
        provider,
        id: m.id,
        name: m.name || m.id,
        description: api.displayName,
        inputModalities: m.vision ? (['text', 'image'] as const) : (['text'] as const),
      }))
    }
    return []
  }

  async resolveModel(provider: string, model: string): Promise<DshLlmResolvedModelInfo> {
    const pilot = this.pilotRoutes.get(provider)
    if (pilot) {
      const m = pilot.models.find((x) => x.modelId === model)
      const efforts = (m?.efforts ?? []).filter(Boolean)
      const defaultEffort = efforts.includes('high') ? 'high' : efforts[efforts.length - 1]
      return {
        provider,
        id: model,
        name: m?.modelLabel ?? model,
        description: pilot.displayName,
        inputModalities: m?.profile.vision ? (['text', 'image'] as const) : (['text'] as const),
        context: { contextWindow: inferContextWindow(model) },
        ...(efforts.length > 0
          ? {
              reasoning: {
                efforts: efforts.map((id) => ({ id, name: formatEffortLabel(id) })),
                ...(defaultEffort ? { defaultEffort } : {}),
              },
            }
          : {}),
      }
    }

    const api = this.apiRoutes.get(provider)
    if (api) {
      const m = api.models.find((x) => x.id === model)
      const efforts = (m?.efforts ?? []).filter(Boolean)
      const defaultEffort = efforts.includes('high') ? 'high' : efforts[efforts.length - 1]
      return {
        provider,
        id: model,
        name: m?.name || model,
        description: api.displayName,
        inputModalities: m?.vision ? (['text', 'image'] as const) : (['text'] as const),
        context: { contextWindow: inferContextWindow(model) },
        ...(efforts.length > 0
          ? {
              reasoning: {
                efforts: efforts.map((id) => ({ id, name: formatEffortLabel(id) })),
                ...(defaultEffort ? { defaultEffort } : {}),
              },
            }
          : {}),
      }
    }

    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: 200_000 },
    }
  }

  async prepareCall(provider: string, model: string, _signal?: AbortSignal) {
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: (options: DshGenerateOptions) => this.stream(options),
    }
  }

  stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
    if (options.purpose === 'session-title') {
      return this.streamQuickTitle(options)
    }
    const api = this.apiRoutes.get(options.provider)
    if (api) {
      return this.streamApiProvider(options, api)
    }
    const pilot = this.pilotRoutes.get(options.provider)
    if (pilot) {
      return this.streamPilotProvider(options, pilot)
    }
    return this.streamImmediateError(`Swarm LLM 通道 "${options.provider}" 当前未就绪，请检查「接入与额度」配置。`)
  }

  private async *streamQuickTitle(options: DshGenerateOptions): AsyncGenerator<DshStreamChunk> {
    const title = synthesizeQuickTitle(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: title }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: title } }
    yield { type: 'usage', usage: { inputTokens: 8, outputTokens: Math.max(1, title.length) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  private async *streamImmediateError(message: string): AsyncGenerator<DshStreamChunk> {
    yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'NO_ADAPTER' } } }
  }

  private async *streamPilotProvider(
    options: DshGenerateOptions,
    pilot: PilotRouteMeta,
  ): AsyncGenerator<DshStreamChunk> {
    const driver = this.getDriver(pilot.backend)
    if (!driver) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: `未找到驱动：${pilot.backend}`, code: 'NO_ADAPTER' } },
      }
      return
    }

    const sessionKey = `${pilot.routeId}:${options.model}:${options.sessionId ?? 'ephemeral'}`
    const existingPilotSession = this.pilotSessions.get(sessionKey) ?? null

    // Extract latest user message (include brief context on the very first turn of this pilot session)
    const userMessages = options.messages.filter((m) => m.role === 'user')
    const latestUser = userMessages.length > 0 ? extractTextFromBlocks(userMessages[userMessages.length - 1]!.content) : ''
    let prompt = latestUser || '请继续回答用户的问题。'

    if (!existingPilotSession && options.messages.length > 1) {
      const historyLines: string[] = []
      const prior = options.messages.slice(0, -1).slice(-8)
      for (const m of prior) {
        if (m.role !== 'user' && m.role !== 'assistant') continue
        const txt = extractTextFromBlocks(m.content)
        if (!txt) continue
        historyLines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${txt.slice(0, 1200)}`)
      }
      if (historyLines.length > 0) {
        prompt = `以下是之前的对话摘要：\n${historyLines.join('\n')}\n\n最新用户消息：\n${prompt}`
      }
    }

    const queue = createAsyncQueue<DshStreamChunk>()
    let nextBlockIndex = 0
    let activeReasoningIdx: number | null = null
    let reasoningBuf = ''
    let activeTextIdx: number | null = null
    let textBuf = ''

    const closeReasoning = () => {
      if (activeReasoningIdx !== null) {
        queue.push({ type: 'block-end', index: activeReasoningIdx, block: { type: 'reasoning', text: reasoningBuf } })
        activeReasoningIdx = null
        reasoningBuf = ''
      }
    }
    const closeText = () => {
      if (activeTextIdx !== null) {
        queue.push({ type: 'block-end', index: activeTextIdx, block: { type: 'text', text: textBuf } })
        activeTextIdx = null
        textBuf = ''
      }
    }
    const emitReasoning = (delta: string) => {
      if (!delta) return
      closeText()
      if (activeReasoningIdx === null) {
        activeReasoningIdx = nextBlockIndex++
        reasoningBuf = ''
        queue.push({ type: 'block-start', index: activeReasoningIdx, blockType: 'reasoning' })
      }
      reasoningBuf += delta
      queue.push({ type: 'reasoning-delta', index: activeReasoningIdx, text: delta })
    }
    const emitText = (delta: string) => {
      if (!delta) return
      closeReasoning()
      if (activeTextIdx === null) {
        activeTextIdx = nextBlockIndex++
        textBuf = ''
        queue.push({ type: 'block-start', index: activeTextIdx, blockType: 'text' })
      }
      textBuf += delta
      queue.push({ type: 'text-delta', index: activeTextIdx, text: delta })
    }

    const swarmKey = `dsh-chat-${options.sessionId ?? 'anon'}`
    const memberKey = `${pilot.backend}-${options.model}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)

    const onAbort = () => {
      void driver.stop(swarmKey, memberKey).catch(() => {})
      closeReasoning()
      closeText()
      queue.push({
        type: 'finish',
        reason: { kind: 'aborted', failure: { message: 'Request aborted by user', code: 'ABORTED' } },
      })
      queue.close()
    }
    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    let emittedAnyAssistant = false

    void driver
      .runTurn({
        swarmId: swarmKey,
        memberName: memberKey,
        sessionId: existingPilotSession,
        cwd: this.resolveCwd(options.sessionId),
        providerId: pilot.backend === 'antigravity' ? 'google' : pilot.backend,
        modelId: options.model,
        effort: options.reasoningEffort ?? null,
        capability: 'develop',
        prompt,
        onEvent: (ev) => {
          if (options.signal?.aborted) return
          if (ev.kind === 'thought' && ev.text) {
            emitReasoning(ev.text)
          } else if (ev.kind === 'assistant' && ev.text) {
            emittedAnyAssistant = true
            emitText(ev.text)
          } else if (ev.kind === 'tool_call') {
            emitReasoning(`\n[工具调用] ${ev.title ?? 'tool'}: ${(ev.text ?? '').slice(0, 200)}\n`)
          } else if (ev.kind === 'tool_result' && ev.status === 'error') {
            emitReasoning(`\n[工具报错] ${ev.title ?? 'tool'}: ${(ev.text ?? '').slice(0, 200)}\n`)
          }
        },
      })
      .then((res) => {
        if (options.signal?.aborted) return
        if (res.sessionId) {
          this.pilotSessions.set(sessionKey, res.sessionId)
        }
        if (!res.ok) {
          closeReasoning()
          closeText()
          queue.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: res.error || `${pilot.displayName} (${options.model}) 调用失败`,
                code: 'TRANSPORT',
              },
            },
          })
          queue.close()
          return
        }
        if (!emittedAnyAssistant && res.output.trim()) {
          emitText(res.output)
        }
        closeReasoning()
        closeText()
        queue.push({
          type: 'usage',
          usage: {
            inputTokens: res.inputTokens || 0,
            outputTokens: res.outputTokens || 0,
            ...(res.cacheReadTokens ? { cacheReadTokens: res.cacheReadTokens } : {}),
          },
        })
        queue.push({ type: 'finish', reason: { kind: 'stop' } })
        queue.close()
      })
      .catch((err) => {
        if (options.signal?.aborted) return
        closeReasoning()
        closeText()
        queue.push({
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: err instanceof Error ? err.message : String(err),
              code: 'TRANSPORT',
            },
          },
        })
        queue.close()
      })
      .finally(() => {
        options.signal?.removeEventListener('abort', onAbort)
      })

    for await (const chunk of queue) {
      yield chunk
    }
  }

  private async *streamApiProvider(
    options: DshGenerateOptions,
    provider: ConfiguredProvider,
  ): AsyncGenerator<DshStreamChunk> {
    const apiKey = this.secrets.get(provider.id, provider.apiKeyEnv)
    if (!apiKey) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: `未找到「${provider.displayName}」的 API Key，请前往 Swarm 看板「接入与额度」配置或导出环境变量 ${provider.apiKeyEnv ?? ''}`,
            code: 'MISSING_CREDENTIAL',
          },
        },
      }
      return
    }

    if (provider.api === 'anthropic-messages') {
      yield* this.streamAnthropicApi(options, provider, apiKey)
      return
    }
    yield* this.streamOpenAiCompatApi(options, provider, apiKey)
  }

  private async *streamOpenAiCompatApi(
    options: DshGenerateOptions,
    provider: ConfiguredProvider,
    apiKey: string,
  ): AsyncGenerator<DshStreamChunk> {
    const base = provider.baseUrl.replace(/\/+$/, '')
    const url = `${base}/chat/completions`

    const wireMessages: Array<Record<string, unknown>> = []
    if (options.system) {
      wireMessages.push({ role: 'system', content: options.system })
    }
    for (const m of options.messages) {
      if (m.role === 'system' || m.role === 'developer') {
        const text = extractTextFromBlocks(m.content)
        if (text) wireMessages.push({ role: 'system', content: text })
      } else if (m.role === 'user') {
        wireMessages.push({ role: 'user', content: extractTextFromBlocks(m.content) || '' })
      } else if (m.role === 'assistant') {
        const text = extractTextFromBlocks(m.content)
        const toolCalls = m.content
          .filter((b) => b?.type === 'tool-call')
          .map((b) => ({
            id: String(b.id ?? ''),
            type: 'function',
            function: { name: String(b.name ?? ''), arguments: String(b.arguments ?? '{}') },
          }))
        wireMessages.push({
          role: 'assistant',
          content: text || (toolCalls.length > 0 ? null : ''),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        })
      } else if (m.role === 'tool') {
        wireMessages.push({
          role: 'tool',
          tool_call_id: String(m.source?.callId ?? ''),
          content: extractTextFromBlocks(m.content) || '',
        })
      }
    }

    const body: Record<string, unknown> = {
      model: options.model,
      messages: wireMessages,
      stream: true,
      stream_options: { include_usage: true },
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(options.stop && options.stop.length > 0 ? { stop: options.stop } : {}),
      ...(options.tools && options.tools.length > 0
        ? {
            tools: options.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => resp.statusText)
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: `${provider.displayName} HTTP ${resp.status}: ${errText.slice(0, 300)}`, code: 'TRANSPORT' },
        },
      }
      return
    }

    const queue = createAsyncQueue<DshStreamChunk>()
    const splitter = new ThinkTagStreamSplitter()
    let nextBlockIndex = 0
    let reasoningIdx: number | null = null
    let reasoningText = ''
    let textIdx: number | null = null
    let textContent = ''
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    const toolAcc = new Map<number, { blockIndex: number; id: string; name: string; args: string }>()

    const closeReasoning = () => {
      if (reasoningIdx !== null) {
        queue.push({ type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningText } })
        reasoningIdx = null
        reasoningText = ''
      }
    }
    const closeText = () => {
      if (textIdx !== null) {
        queue.push({ type: 'block-end', index: textIdx, block: { type: 'text', text: textContent } })
        textIdx = null
        textContent = ''
      }
    }
    const pushReasoning = (delta: string) => {
      if (!delta) return
      closeText()
      if (reasoningIdx === null) {
        reasoningIdx = nextBlockIndex++
        reasoningText = ''
        queue.push({ type: 'block-start', index: reasoningIdx, blockType: 'reasoning' })
      }
      reasoningText += delta
      queue.push({ type: 'reasoning-delta', index: reasoningIdx, text: delta })
    }
    const pushText = (delta: string) => {
      if (!delta) return
      closeReasoning()
      if (textIdx === null) {
        textIdx = nextBlockIndex++
        textContent = ''
        queue.push({ type: 'block-start', index: textIdx, blockType: 'text' })
      }
      textContent += delta
      queue.push({ type: 'text-delta', index: textIdx, text: delta })
    }

    void readSseLines(resp.body, (_ev, data) => {
      if (data === '[DONE]') return
      try {
        const parsed = JSON.parse(data) as {
          choices?: Array<{
            delta?: {
              content?: string | null
              reasoning_content?: string | null
              reasoning?: string | null
              tool_calls?: Array<{
                index?: number
                id?: string
                function?: { name?: string; arguments?: string }
              }>
            }
          }>
          usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
        }
        if (parsed.usage) {
          inputTokens = parsed.usage.prompt_tokens ?? inputTokens
          outputTokens = parsed.usage.completion_tokens ?? outputTokens
          cacheReadTokens = parsed.usage.prompt_tokens_details?.cached_tokens ?? cacheReadTokens
        }
        const delta = parsed.choices?.[0]?.delta
        if (!delta) return
        const rChunk = delta.reasoning_content ?? delta.reasoning
        if (rChunk) pushReasoning(rChunk)
        if (delta.content) {
          splitter.push(delta.content, (kind, piece) => {
            if (kind === 'thought') pushReasoning(piece)
            else pushText(piece)
          })
        }
        if (Array.isArray(delta.tool_calls)) {
          closeReasoning()
          closeText()
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0
            let acc = toolAcc.get(idx)
            if (!acc) {
              acc = {
                blockIndex: nextBlockIndex++,
                id: tc.id || `call_${idx}_${Date.now()}`,
                name: tc.function?.name || '',
                args: '',
              }
              toolAcc.set(idx, acc)
              queue.push({ type: 'block-start', index: acc.blockIndex, blockType: 'tool-call' })
            }
            if (tc.id) acc.id = tc.id
            if (tc.function?.name) acc.name = tc.function.name
            const argDelta = tc.function?.arguments ?? ''
            acc.args += argDelta
            queue.push({
              type: 'tool-call-delta',
              index: acc.blockIndex,
              id: acc.id,
              ...(tc.function?.name ? { name: tc.function.name } : {}),
              argumentsDelta: argDelta,
            })
          }
        }
      } catch {
        // Ignore malformed SSE chunk
      }
    })
      .then(() => {
        splitter.flush((kind, piece) => {
          if (kind === 'thought') pushReasoning(piece)
          else pushText(piece)
        })
        closeReasoning()
        closeText()
        for (const acc of toolAcc.values()) {
          queue.push({
            type: 'block-end',
            index: acc.blockIndex,
            block: { type: 'tool-call', id: acc.id, name: acc.name, arguments: acc.args || '{}' },
          })
        }
        queue.push({
          type: 'usage',
          usage: {
            inputTokens,
            outputTokens,
            ...(cacheReadTokens ? { cacheReadTokens } : {}),
          },
        })
        queue.push({
          type: 'finish',
          reason: { kind: toolAcc.size > 0 ? 'tool-calls' : 'stop' },
        })
        queue.close()
      })
      .catch((err) => {
        queue.push({
          type: 'finish',
          reason: {
            kind: options.signal?.aborted ? 'aborted' : 'error',
            failure: {
              message: err instanceof Error ? err.message : String(err),
              code: options.signal?.aborted ? 'ABORTED' : 'TRANSPORT',
            },
          },
        })
        queue.close()
      })

    for await (const chunk of queue) {
      yield chunk
    }
  }

  private async *streamAnthropicApi(
    options: DshGenerateOptions,
    provider: ConfiguredProvider,
    apiKey: string,
  ): AsyncGenerator<DshStreamChunk> {
    const base = provider.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
    const url = `${base}/v1/messages`

    const systemParts: string[] = []
    if (options.system) systemParts.push(options.system)
    const wireMessages: Array<Record<string, unknown>> = []

    for (const m of options.messages) {
      if (m.role === 'system' || m.role === 'developer') {
        const text = extractTextFromBlocks(m.content)
        if (text) systemParts.push(text)
      } else if (m.role === 'user') {
        wireMessages.push({ role: 'user', content: extractTextFromBlocks(m.content) || '' })
      } else if (m.role === 'assistant') {
        const blocks: Array<Record<string, unknown>> = []
        for (const b of m.content) {
          if (b?.type === 'text' && typeof b.text === 'string' && b.text) {
            blocks.push({ type: 'text', text: b.text })
          } else if (b?.type === 'tool-call') {
            let inputObj: unknown = {}
            try {
              inputObj = JSON.parse(String(b.arguments ?? '{}'))
            } catch {
              inputObj = {}
            }
            blocks.push({ type: 'tool_use', id: String(b.id ?? ''), name: String(b.name ?? ''), input: inputObj })
          }
        }
        wireMessages.push({ role: 'assistant', content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }] })
      } else if (m.role === 'tool') {
        wireMessages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: String(m.source?.callId ?? ''),
              content: extractTextFromBlocks(m.content) || '',
            },
          ],
        })
      }
    }

    const body: Record<string, unknown> = {
      model: options.model,
      max_tokens: options.maxTokens ?? 8192,
      stream: true,
      ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
      messages: wireMessages,
      ...(options.tools && options.tools.length > 0
        ? {
            tools: options.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
          }
        : {}),
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => resp.statusText)
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: `${provider.displayName} HTTP ${resp.status}: ${errText.slice(0, 300)}`, code: 'TRANSPORT' },
        },
      }
      return
    }

    const queue = createAsyncQueue<DshStreamChunk>()
    let inputTokens = 0
    let outputTokens = 0
    let hasToolCalls = false
    const activeBlocks = new Map<
      number,
      { kind: 'text' | 'reasoning' | 'tool-call'; text: string; id?: string; name?: string }
    >()

    void readSseLines(resp.body, (eventType, data) => {
      try {
        const parsed = JSON.parse(data) as Record<string, unknown>
        const ev = eventType || String(parsed.type ?? '')
        if (ev === 'message_start') {
          const usage = (parsed.message as { usage?: { input_tokens?: number } } | undefined)?.usage
          if (usage?.input_tokens) inputTokens = usage.input_tokens
        } else if (ev === 'message_delta') {
          const usage = parsed.usage as { output_tokens?: number } | undefined
          if (usage?.output_tokens) outputTokens = usage.output_tokens
        } else if (ev === 'content_block_start') {
          const idx = Number(parsed.index ?? 0)
          const cb = parsed.content_block as { type?: string; id?: string; name?: string } | undefined
          if (cb?.type === 'thinking') {
            activeBlocks.set(idx, { kind: 'reasoning', text: '' })
            queue.push({ type: 'block-start', index: idx, blockType: 'reasoning' })
          } else if (cb?.type === 'tool_use') {
            hasToolCalls = true
            activeBlocks.set(idx, { kind: 'tool-call', text: '', id: cb.id || `call_${idx}`, name: cb.name || '' })
            queue.push({ type: 'block-start', index: idx, blockType: 'tool-call' })
          } else {
            activeBlocks.set(idx, { kind: 'text', text: '' })
            queue.push({ type: 'block-start', index: idx, blockType: 'text' })
          }
        } else if (ev === 'content_block_delta') {
          const idx = Number(parsed.index ?? 0)
          const block = activeBlocks.get(idx)
          const delta = parsed.delta as { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined
          if (!block || !delta) return
          if (delta.type === 'thinking_delta' && delta.thinking) {
            block.text += delta.thinking
            queue.push({ type: 'reasoning-delta', index: idx, text: delta.thinking })
          } else if (delta.type === 'text_delta' && delta.text) {
            block.text += delta.text
            queue.push({ type: 'text-delta', index: idx, text: delta.text })
          } else if (delta.type === 'input_json_delta' && delta.partial_json) {
            block.text += delta.partial_json
            queue.push({
              type: 'tool-call-delta',
              index: idx,
              id: block.id || `call_${idx}`,
              name: block.name,
              argumentsDelta: delta.partial_json,
            })
          }
        } else if (ev === 'content_block_stop') {
          const idx = Number(parsed.index ?? 0)
          const block = activeBlocks.get(idx)
          if (!block) return
          if (block.kind === 'tool-call') {
            queue.push({
              type: 'block-end',
              index: idx,
              block: { type: 'tool-call', id: block.id || `call_${idx}`, name: block.name || '', arguments: block.text || '{}' },
            })
          } else {
            queue.push({
              type: 'block-end',
              index: idx,
              block: { type: block.kind, text: block.text },
            })
          }
          activeBlocks.delete(idx)
        }
      } catch {
        // Ignore malformed SSE chunk
      }
    })
      .then(() => {
        queue.push({ type: 'usage', usage: { inputTokens, outputTokens } })
        queue.push({ type: 'finish', reason: { kind: hasToolCalls ? 'tool-calls' : 'stop' } })
        queue.close()
      })
      .catch((err) => {
        queue.push({
          type: 'finish',
          reason: {
            kind: options.signal?.aborted ? 'aborted' : 'error',
            failure: {
              message: err instanceof Error ? err.message : String(err),
              code: options.signal?.aborted ? 'ABORTED' : 'TRANSPORT',
            },
          },
        })
        queue.close()
      })

    for await (const chunk of queue) {
      yield chunk
    }
  }
}
