/**
 * Track 2 (Phase 1) Persistent Antigravity ACP Driver:
 *  - Auto-discovers installed `agy_acp_server` across DSH/Antumi runtimes or PATH
 *  - Reads Google OAuth file storage (`~/.gemini/antigravity-acp/acp_token.json`) for login status
 *    and live 5h/weekly quota buckets (`v1internal:retrieveUserQuotaSummary`, in-memory only)
 *  - Spawns persistent ACP JSON-RPC stdio subprocess with:
 *      * `AGY_ACP_FORCE_FILE_STORAGE=1`
 *      * Isolated git worktree `cwd`
 *      * Injected `dsh-plugin-swarm` MCP server on `session/new` & `session/load`
 *      * Hard read-only denial on file-edit permission prompts when `capability === 'readOnly'`
 *      * Clean `hibernate()` subprocess eviction (0-RAM) + cold `session/load` resume on next `@mention` wake!
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import type { PilotDetectionStatus, SwarmModelOption, SwarmQuotaInfo } from '../../shared/types.ts'
import { enrichQuota } from '../quota-probes.ts'
import { classifyModel } from '../router.ts'
import type { DriverTurnRequest, DriverTurnResult, SwarmExecutionDriver } from './types.ts'

let cachedProxyEnv: { env: Record<string, string>; at: number } | null = null

/**
 * Forward active system proxy settings (`HTTP_PROXY` / `HTTPS_PROXY`, or Windows Internet Settings Registry)
 * to the Antigravity ACP subprocess so Google OAuth / Cloud Code endpoints route through the user's configured proxy,
 * while always bypassing localhost (`NO_PROXY=127.0.0.1,localhost,::1`) for DSH MCP callbacks.
 */
export function detectSystemProxyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const existingHttps = baseEnv.HTTPS_PROXY || baseEnv.https_proxy || baseEnv.ALL_PROXY || baseEnv.all_proxy
  const existingHttp = baseEnv.HTTP_PROXY || baseEnv.http_proxy || existingHttps
  if (existingHttps || existingHttp) {
    return {
      ...(existingHttp ? { HTTP_PROXY: existingHttp, http_proxy: existingHttp } : {}),
      ...(existingHttps ? { HTTPS_PROXY: existingHttps, https_proxy: existingHttps } : {}),
      NO_PROXY: baseEnv.NO_PROXY || baseEnv.no_proxy || '127.0.0.1,localhost,::1',
      no_proxy: baseEnv.no_proxy || baseEnv.NO_PROXY || '127.0.0.1,localhost,::1',
    }
  }
  if (process.platform !== 'win32') return {}
  if (cachedProxyEnv && Date.now() - cachedProxyEnv.at < 60_000) return cachedProxyEnv.env
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 1_500, windowsHide: true },
    )
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out)
    const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)
    const rawServer = serverMatch?.[1]?.trim()
    if (enabled && rawServer) {
      let proxyUrl = rawServer
      if (rawServer.includes('=')) {
        const httpsPart = rawServer.split(';').find((s) => s.toLowerCase().startsWith('https='))
        const httpPart = rawServer.split(';').find((s) => s.toLowerCase().startsWith('http='))
        proxyUrl = (httpsPart || httpPart || rawServer.split(';')[0] || '').replace(/^[a-z]+=/i, '')
      }
      if (proxyUrl && !/^[a-z]+:\/\//i.test(proxyUrl)) {
        proxyUrl = `http://${proxyUrl}`
      }
      const env: Record<string, string> = {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: '127.0.0.1,localhost,::1',
        no_proxy: '127.0.0.1,localhost,::1',
      }
      cachedProxyEnv = { env, at: Date.now() }
      return env
    }
  } catch {
    // Ignore registry read failures
  }
  cachedProxyEnv = { env: {}, at: Date.now() }
  return {}
}

export function findAgyCli(home = os.homedir(), envPath = process.env.PATH ?? ''): string | null {
  const exe = process.platform === 'win32' ? 'agy.exe' : 'agy'
  const candidates = [
    ...(process.platform === 'win32' ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', exe)] : []),
    path.join(home, '.local', 'bin', exe),
    ...envPath.split(path.delimiter).filter(Boolean).map((d) => path.join(d, exe)),
  ]
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return null
}

const ANTIGRAVITY_DEFAULT_MODELS: ReadonlyArray<{ id: string; label: string; efforts: string[] }> = [
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['medium', 'high', 'max'] },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high', 'max'] },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high'] },
  { id: 'claude-opus-5.5', label: 'Claude Opus 5.5 (AGY)', efforts: ['medium', 'high', 'max'] },
  { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5 (AGY)', efforts: ['medium', 'high'] },
]

export function findAntigravityBinary(home = os.homedir(), envPath = process.env.PATH ?? ''): string | null {
  const exe = process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server'
  const roots = [
    path.join(home, '.dsh', 'runtimes', 'antigravity-acp'),
    path.join(home, '.antumi', 'runtimes', 'antigravity-acp'),
    path.join(home, '.gemini', 'antigravity-acp'),
  ]
  for (const root of roots) {
    if (!existsSync(root)) continue
    const direct = path.join(root, exe)
    if (existsSync(direct)) return direct
    try {
      const subdirs = readdirSync(root).sort().reverse()
      for (const sub of subdirs) {
        if (sub.endsWith('.partial')) continue
        const cand = path.join(root, sub, exe)
        if (existsSync(cand)) return cand
      }
    } catch {
      // Ignore unreadable directories
    }
  }
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const cand = path.join(dir, exe)
    if (existsSync(cand)) return cand
  }
  return null
}

export function antigravityTokenPath(home = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-acp', 'acp_token.json')
}

interface LiveAcpProcess {
  proc: ChildProcessWithoutNullStreams
  nextId: number
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>
  sessionId: string | null
  readOnly: boolean
  textChunks: string[]
  thoughtStreamId: string | null
  thoughtStartedAt: number
  assistantStreamId: string | null
  assistantStartedAt: number
  turnSeq: number
  onEvent?: DriverTurnRequest['onEvent']
  onApprovalRequest?: DriverTurnRequest['onApprovalRequest']
}

export class AntigravityAcpDriver implements SwarmExecutionDriver {
  readonly backend = 'antigravity' as const
  readonly displayName = 'Antigravity (反重力 ACP)'
  readonly category = 'acp' as const
  readonly readOnlySupported = true
  readonly supportsResume = true

  private readonly live = new Map<string, LiveAcpProcess>()
  private readonly home: string
  private readonly fetchFn: typeof fetch
  private readonly binaryOverride?: string | null
  private readonly binaryArgs: string[]

  constructor(options: { home?: string; fetchFn?: typeof fetch; binaryPath?: string | null; binaryArgs?: string[] } = {}) {
    this.home = options.home ?? os.homedir()
    this.fetchFn = options.fetchFn ?? fetch
    this.binaryOverride = options.binaryPath
    this.binaryArgs = options.binaryArgs ?? []
  }

  private resolveBinary(): string | null {
    if (this.binaryOverride !== undefined) return this.binaryOverride
    return findAntigravityBinary(this.home)
  }

  async readQuota(): Promise<SwarmQuotaInfo> {
    const tokenFile = antigravityTokenPath(this.home)
    if (!existsSync(tokenFile)) return { state: 'unknown', label: '未登录 Google 账号' }
    try {
      const raw = JSON.parse(readFileSync(tokenFile, 'utf8')) as {
        refresh_token?: string
        client_id?: string
        client_secret?: string
        project_id?: string
      }
      if (!raw.refresh_token || !raw.client_id || !raw.project_id) {
        return { state: 'ok', label: '已登录 (OAuth)' }
      }
      // Refresh access token purely in memory (never rewrite token file!)
      const tokenResp = await this.fetchFn('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: raw.refresh_token,
          client_id: raw.client_id,
          ...(raw.client_secret ? { client_secret: raw.client_secret } : {}),
        }).toString(),
      })
      if (!tokenResp.ok) {
        return { state: 'unknown', label: 'OAuth 令牌需重新登录' }
      }
      const tokenJson = (await tokenResp.json()) as { access_token?: string }
      if (!tokenJson.access_token) return { state: 'ok', label: '已登录' }

      for (const host of ['https://daily-cloudcode-pa.googleapis.com', 'https://cloudcode-pa.googleapis.com']) {
        try {
          const qResp = await this.fetchFn(`${host}/v1internal:retrieveUserQuotaSummary`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${tokenJson.access_token}`,
              'User-Agent': 'antigravity-acp/1.4.1',
            },
            body: JSON.stringify({ project: raw.project_id }),
          })
          if (!qResp.ok) continue
          const qJson = (await qResp.json()) as {
            buckets?: Array<{ window?: string; bucketId?: string; remainingFraction?: number; resetTime?: string; disabled?: boolean }>
          }
          const activeBuckets = (qJson.buckets ?? []).filter((b) => !b.disabled && typeof b.remainingFraction === 'number')
          if (activeBuckets.length === 0) return enrichQuota({ state: 'ok', label: '额度正常' })
          const fiveH = activeBuckets.find((b) => /5h|hour/i.test(`${b.window ?? ''} ${b.bucketId ?? ''}`))
          const weekly = activeBuckets.find((b) => /week/i.test(`${b.window ?? ''} ${b.bucketId ?? ''}`))
          const used = fiveH ? Math.round((1 - (fiveH.remainingFraction ?? 1)) * 100) : null
          const weekUsed = weekly ? Math.round((1 - (weekly.remainingFraction ?? 1)) * 100) : null
          const maxUsed = Math.max(used ?? 0, weekUsed ?? 0)
          const state = maxUsed >= 98 ? 'exhausted' : maxUsed >= 85 ? 'tight' : 'ok'
          return enrichQuota({
            state,
            usedPercent: used,
            weeklyUsedPercent: weekUsed,
            resetAt: fiveH?.resetTime ?? null,
            weeklyResetAt: weekly?.resetTime ?? null,
            label: used !== null ? `5h ${used}%${weekUsed !== null ? ` · 周 ${weekUsed}%` : ''}` : '额度健康',
          })
        } catch {
          // Try next endpoint
        }
      }
      return { state: 'ok', label: '已登录 (OAuth)' }
    } catch {
      return { state: 'unknown', label: '已登录' }
    }
  }

  async detect(): Promise<PilotDetectionStatus> {
    const bin = this.resolveBinary()
    const agyCli = findAgyCli(this.home)
    const loggedIn = existsSync(antigravityTokenPath(this.home))
    const quota = bin && loggedIn ? await this.readQuota() : { state: 'unknown' as const, label: bin ? '待登录' : '未安装' }
    return {
      backend: this.backend,
      displayName: this.displayName,
      category: 'acp',
      installed: Boolean(bin || agyCli),
      loggedIn,
      binaryPath: bin ?? agyCli,
      version: bin ? (agyCli ? 'acp-1.4.x + agy CLI' : 'acp-1.4.x') : agyCli ? 'agy CLI' : null,
      installHint: '安装 Antigravity ACP 运行时至 ~/.dsh/runtimes/antigravity-acp 或安装 agy CLI 加入 PATH。',
      loginHint: '首次启动反重力会话时完成 Google OAuth 登录（若本机代理阻断 oauth2.googleapis.com TLS，请切换代理节点或在终端执行 `agy` 登录）。',
      readOnlySupported: true,
      supportsResume: true,
      quota,
      modelsCount: bin ? ANTIGRAVITY_DEFAULT_MODELS.length : 0,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    const bin = this.resolveBinary()
    if (!bin) return []
    const loggedIn = existsSync(antigravityTokenPath(this.home))
    const quota: SwarmQuotaInfo = loggedIn ? { state: 'ok', label: 'Antigravity OAuth' } : { state: 'unknown', label: '待登录' }
    return ANTIGRAVITY_DEFAULT_MODELS.map((m) => ({
      target: `${this.backend}::google::${m.id}`,
      backend: this.backend,
      providerId: 'google',
      providerLabel: 'Antigravity ACP',
      modelId: m.id,
      modelLabel: m.label,
      efforts: m.efforts,
      readOnlySupported: true,
      profile: classifyModel({
        backend: this.backend,
        modelId: m.id,
        vision: true,
        codingPlan: true,
        efforts: m.efforts,
      }),
      quota,
    }))
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const t0 = Date.now()
    const bin = this.resolveBinary()
    if (!bin) {
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: Math.max(1, Date.now() - t0),
        error: '未检测到 agy_acp_server，请先安装 Antigravity ACP 运行时。',
      }
    }

    const key = `${req.swarmId}:${req.memberName}`
    try {
      let handle = this.live.get(key)
      if (!handle || handle.proc.killed || handle.proc.exitCode !== null) {
        req.onEvent?.({ kind: 'status', title: 'Antigravity ACP', text: `正在启动 Antigravity ACP 运行时 (${req.modelId})...` })
        handle = await this.spawnAcp(bin, req)
        this.live.set(key, handle)
      }
      handle.readOnly = req.capability === 'readOnly'
      handle.textChunks = []
      handle.thoughtStreamId = null
      handle.thoughtStartedAt = 0
      handle.assistantStreamId = null
      handle.assistantStartedAt = 0
      handle.turnSeq += 1
      handle.onEvent = req.onEvent
      handle.onApprovalRequest = req.onApprovalRequest
      req.onEvent?.({ kind: 'status', title: 'Antigravity ACP', text: `启动/续接回合 (${req.modelId})` })

      if (!handle.sessionId) {
        const mcpServers = req.mcp
          ? [
              {
                name: 'dsh-swarm',
                command: process.execPath,
                args: [req.mcp.bridgeScriptPath],
                env: [
                  { name: 'DSH_SWARM_API_URL', value: req.mcp.apiUrl },
                  { name: 'DSH_SWARM_ID', value: req.swarmId },
                  { name: 'DSH_SWARM_MEMBER', value: req.memberName },
                  { name: 'DSH_SWARM_TOKEN', value: req.mcp.token },
                ],
              },
            ]
          : []

        if (req.sessionId) {
          try {
            await this.rpc(handle, 'session/load', { sessionId: req.sessionId, cwd: req.cwd, mcpServers }, 15_000)
            handle.sessionId = req.sessionId
          } catch {
            const created = (await this.rpc(handle, 'session/new', { cwd: req.cwd, mcpServers }, 15_000)) as { sessionId?: string }
            handle.sessionId = created.sessionId ?? null
          }
        } else {
          const created = (await this.rpc(handle, 'session/new', { cwd: req.cwd, mcpServers }, 15_000)) as { sessionId?: string }
          handle.sessionId = created.sessionId ?? null
        }
      }

      if (!handle.sessionId) throw new Error('Antigravity ACP 未返回 sessionId')

      // Best-effort model selection
      if (req.modelId) {
        await this.rpc(handle, 'session/set_model', { sessionId: handle.sessionId, modelId: req.modelId }).catch(() => {})
      }

      const res = (await this.rpc(handle, 'session/prompt', {
        sessionId: handle.sessionId,
        prompt: [{ type: 'text', text: req.prompt }],
      })) as { usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } }

      // Finalize any open thought / assistant streams so UI collapses thinking timer cleanly
      if (handle.thoughtStreamId) {
        handle.onEvent?.({
          kind: 'thought',
          title: '深度思考 (ACP)',
          text: '',
          delta: true,
          streamId: handle.thoughtStreamId,
          status: 'done',
          durationMs: Math.max(1, Date.now() - handle.thoughtStartedAt),
        })
        handle.thoughtStreamId = null
      }
      if (handle.assistantStreamId) {
        handle.onEvent?.({
          kind: 'assistant',
          title: req.modelId,
          text: '',
          delta: true,
          streamId: handle.assistantStreamId,
          status: 'done',
          durationMs: Math.max(1, Date.now() - handle.assistantStartedAt),
        })
        handle.assistantStreamId = null
      }

      return {
        ok: true,
        sessionId: handle.sessionId,
        output: handle.textChunks.join('').trim(),
        inputTokens: res?.usage?.inputTokens ?? 0,
        outputTokens: res?.usage?.outputTokens ?? 0,
        cacheReadTokens: res?.usage?.cacheReadTokens ?? 0,
        durationMs: Math.max(1, Date.now() - t0),
      }
    } catch (err) {
      await this.hibernate(req.swarmId, req.memberName)
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: Math.max(1, Date.now() - t0),
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private async spawnAcp(bin: string, req: DriverTurnRequest): Promise<LiveAcpProcess> {
    const proxyEnv = detectSystemProxyEnv(process.env)
    const proc = spawn(bin, this.binaryArgs, {
      cwd: req.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        ...proxyEnv,
        PYTHONUNBUFFERED: '1',
        AGY_ACP_FORCE_FILE_STORAGE: '1',
      },
    })
    const stderrBuf: string[] = []
    proc.stderr.on('data', (chunk) => {
      const text = String(chunk)
      stderrBuf.push(text)
      if (stderrBuf.length > 24) stderrBuf.shift()
    })
    const handle: LiveAcpProcess = {
      proc,
      nextId: 1,
      pending: new Map(),
      sessionId: null,
      readOnly: req.capability === 'readOnly',
      textChunks: [],
      thoughtStreamId: null,
      thoughtStartedAt: 0,
      assistantStreamId: null,
      assistantStartedAt: 0,
      turnSeq: 0,
    }

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        const msg = JSON.parse(trimmed) as {
          id?: number
          method?: string
          params?: Record<string, unknown>
          result?: unknown
          error?: { message?: string }
        }
        // Response to our RPC request
        if (typeof msg.id === 'number' && !msg.method) {
          const wait = handle.pending.get(msg.id)
          if (wait) {
            handle.pending.delete(msg.id)
            if (msg.error) {
              const stderrTail = stderrBuf.join('').trim()
              const rawMsg = msg.error.message || 'ACP error'
              const hint =
                /UNEXPECTED_EOF_WHILE_READING|SSLEOFError|oauth2\.googleapis\.com/i.test(stderrTail) ||
                /^Internal error$/i.test(rawMsg)
                  ? '（可能原因：本机代理访问 oauth2.googleapis.com:443 TLS 异常，请切换代理节点或在终端执行 `agy` 登录后重试）'
                  : ''
              wait.reject(new Error(`${rawMsg}${hint}`))
            } else {
              wait.resolve(msg.result)
            }
          }
          return
        }
        // Streaming agent text / thought / tool updates -> Coalesced Live Transcript!
        if (msg.method === 'session/update') {
          const update = (msg.params?.update ?? msg.params) as {
            sessionUpdate?: string
            toolCallId?: string
            title?: string
            status?: string
            content?: { text?: string }
            rawInput?: unknown
          } | undefined
          if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.text) {
            if (!handle.thoughtStreamId) {
              handle.thoughtStreamId = `acp-cot-${handle.turnSeq}-${Date.now()}`
              handle.thoughtStartedAt = Date.now()
            }
            handle.onEvent?.({
              kind: 'thought',
              title: '深度思考 (ACP)',
              text: update.content.text,
              delta: true,
              streamId: handle.thoughtStreamId,
              status: 'streaming',
            })
          } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text) {
            if (handle.thoughtStreamId) {
              handle.onEvent?.({
                kind: 'thought',
                title: '深度思考 (ACP)',
                text: '',
                delta: true,
                streamId: handle.thoughtStreamId,
                status: 'done',
                durationMs: Math.max(1, Date.now() - handle.thoughtStartedAt),
              })
              handle.thoughtStreamId = null
            }
            if (!handle.assistantStreamId) {
              handle.assistantStreamId = `acp-out-${handle.turnSeq}-${Date.now()}`
              handle.assistantStartedAt = Date.now()
            }
            handle.textChunks.push(update.content.text)
            handle.onEvent?.({
              kind: 'assistant',
              text: update.content.text,
              delta: true,
              streamId: handle.assistantStreamId,
              status: 'streaming',
            })
          } else if (update?.sessionUpdate === 'tool_call') {
            if (handle.thoughtStreamId) {
              handle.onEvent?.({
                kind: 'thought',
                title: '深度思考 (ACP)',
                text: '',
                delta: true,
                streamId: handle.thoughtStreamId,
                status: 'done',
                durationMs: Math.max(1, Date.now() - handle.thoughtStartedAt),
              })
              handle.thoughtStreamId = null
            }
            handle.assistantStreamId = null
            handle.onEvent?.({
              kind: 'tool_call',
              title: update.title || 'tool',
              text: update.rawInput ? JSON.stringify(update.rawInput).slice(0, 1200) : update.title || 'invoked',
              toolCallId: update.toolCallId ?? null,
              status: 'streaming',
            })
          } else if (update?.sessionUpdate === 'tool_call_update') {
            handle.onEvent?.({
              kind: 'tool_result',
              title: update.title || 'tool',
              text: update.content?.text || update.status || 'updated',
              toolCallId: update.toolCallId ?? null,
              status: update.status === 'failed' ? 'error' : 'done',
            })
          }
          return
        }
        // Permission request interception (Driver Gateway: hard-deny writes for readOnly; optional interactive approval gate!)
        if (msg.method === 'session/request_permission' && msg.id !== undefined) {
          const toolCall = msg.params?.toolCall as { title?: string; kind?: string; rawInput?: unknown } | undefined
          const toolName = String(toolCall?.title ?? 'tool').toLowerCase()
          const isWrite = /(write|edit|delete|patch|rm|mkdir|bash|shell|exec)/i.test(toolName)
          const options = (msg.params?.options ?? []) as Array<{ optionId?: string; kind?: string }>
          const deny = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
          const allow = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
          const reqId = msg.id

          const respondPerm = (chosen: { optionId?: string } | undefined) => {
            proc.stdin.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: reqId,
                result: chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } },
              })}\n`,
            )
          }

          if (handle.readOnly && isWrite) {
            handle.onEvent?.({ kind: 'approval', title: toolName, text: `ReadOnly 安全网关已自动拒绝写入操作 (${toolName})` })
            respondPerm(deny)
          } else if (isWrite && handle.onApprovalRequest) {
            const summary = `${toolCall?.title || toolName} ${toolCall?.rawInput ? JSON.stringify(toolCall.rawInput).slice(0, 240) : ''}`.trim()
            void handle
              .onApprovalRequest({ toolName: toolCall?.title || toolName, kind: toolCall?.kind || 'write', summary })
              .then((decision) => {
                handle.onEvent?.({ kind: 'approval', title: toolName, text: `审批结果：${decision === 'allow' ? '已放行' : '已拒绝'}` })
                respondPerm(decision === 'allow' ? allow : deny)
              })
              .catch(() => respondPerm(deny))
          } else {
            respondPerm(allow)
          }
        }
      } catch {
        // Ignore non-JSON log lines
      }
    })

    proc.on('exit', () => {
      const stderrTail = stderrBuf.join('').trim()
      const proxyHint = /UNEXPECTED_EOF_WHILE_READING|SSLEOFError|oauth2\.googleapis\.com/i.test(stderrTail)
        ? '（本机代理到 oauth2.googleapis.com:443 TLS 连接中断，请切换可访问 Google OAuth 的代理节点，或在终端运行 `agy` 登录）'
        : ''
      const detail = stderrTail ? `: ${stderrTail.slice(-260)}` : ''
      const err = new Error(`Antigravity ACP exited${proxyHint}${detail}`)
      for (const wait of handle.pending.values()) wait.reject(err)
      handle.pending.clear()
    })

    await this.rpc(
      handle,
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-plugin-swarm', version: '0.9.2' },
      },
      25_000,
    )

    return handle
  }

  private rpc(
    handle: LiveAcpProcess,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const id = handle.nextId++
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const wrappedResolve = (val: unknown) => {
        if (timer) clearTimeout(timer)
        resolve(val)
      }
      const wrappedReject = (err: Error) => {
        if (timer) clearTimeout(timer)
        reject(err)
      }
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          handle.pending.delete(id)
          reject(
            new Error(
              `Antigravity ACP ${method} 超时 (${Math.round(timeoutMs / 1000)}s，可能因本机代理无法访问 oauth2.googleapis.com:443 或 ACP 冷启动过慢)`,
            ),
          )
        }, timeoutMs)
        timer.unref?.()
      }
      handle.pending.set(id, { resolve: wrappedResolve, reject: wrappedReject })
      handle.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async hibernate(swarmId: string, memberName: string): Promise<void> {
    const key = `${swarmId}:${memberName}`
    const handle = this.live.get(key)
    if (!handle) return
    this.live.delete(key)
    await new Promise<void>((resolve) => {
      if (handle.proc.exitCode !== null || handle.proc.killed) {
        resolve()
        return
      }
      const timer = setTimeout(resolve, 250)
      timer.unref?.()
      handle.proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        handle.proc.stdin.end()
        handle.proc.kill()
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  async stop(swarmId: string, memberName: string): Promise<void> {
    await this.hibernate(swarmId, memberName)
  }

  activeSubprocessCount(): number {
    return this.live.size
  }
}
