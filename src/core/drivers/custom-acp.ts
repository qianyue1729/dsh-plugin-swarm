/**
 * Generic Custom ACP Driver (`custom-acp`):
 * Allows any user to connect ANY ACP-compliant coding agent or Coding Plan bridge
 * (via UI config persisted in `~/.dsh/swarm/custom-acp.json` or env vars
 * `DSH_SWARM_CUSTOM_ACP_CMD`, `DSH_SWARM_CUSTOM_ACP_ARGS`, `DSH_SWARM_CUSTOM_ACP_MODELS`).
 *
 * Implements full persistent JSON-RPC ACP:
 *   initialize -> session/new (or session/load) -> session/set_model -> session/prompt
 * with MCP Bridge injection, live CoT/text/tool streaming, readOnly write denial, and 0-RAM hibernation.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import type { CustomAcpConfig, PilotDetectionStatus, SwarmModelOption } from '../../shared/types.ts'
import { enrichQuota } from '../quota-probes.ts'
import { classifyModel } from '../router.ts'
import { resolveExecutableOnPath } from './external-pilots.ts'
import type { DriverTurnRequest, DriverTurnResult, SwarmExecutionDriver } from './types.ts'

interface LiveCustomAcp {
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
}

export class CustomAcpDriver implements SwarmExecutionDriver {
  readonly backend = 'custom-acp' as const
  readonly category = 'acp' as const
  readonly supportsResume = true

  private readonly configPath: string
  private readonly live = new Map<string, LiveCustomAcp>()

  constructor(configPath?: string) {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    this.configPath = configPath || path.join(dshHome, 'swarm', 'custom-acp.json')
  }

  get displayName(): string {
    return this.getConfig()?.displayName || 'Custom ACP Agent'
  }

  get readOnlySupported(): boolean {
    return this.getConfig()?.readOnlySupported !== false
  }

  getConfig(): CustomAcpConfig | null {
    if (existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<CustomAcpConfig>
        if (parsed.command && typeof parsed.command === 'string') {
          return {
            enabled: parsed.enabled !== false,
            displayName: parsed.displayName?.trim() || 'Custom ACP Agent',
            command: parsed.command.trim(),
            args: Array.isArray(parsed.args) ? parsed.args.map(String) : [],
            models: Array.isArray(parsed.models) && parsed.models.length > 0 ? parsed.models.map(String) : ['default'],
            readOnlySupported: parsed.readOnlySupported !== false,
          }
        }
      } catch {
        // Fall through to env config
      }
    }

    const envCmd = (process.env.DSH_SWARM_CUSTOM_ACP_CMD || '').trim()
    if (!envCmd) return null
    const envArgs = (process.env.DSH_SWARM_CUSTOM_ACP_ARGS || '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean)
    const envModels = (process.env.DSH_SWARM_CUSTOM_ACP_MODELS || 'default')
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
    return {
      enabled: true,
      displayName: (process.env.DSH_SWARM_CUSTOM_ACP_NAME || 'Custom ACP Agent').trim(),
      command: envCmd,
      args: envArgs,
      models: envModels.length > 0 ? envModels : ['default'],
      readOnlySupported: true,
    }
  }

  saveConfig(cfg: CustomAcpConfig | null): CustomAcpConfig | null {
    mkdirSync(path.dirname(this.configPath), { recursive: true })
    if (!cfg || !cfg.command.trim()) {
      const disabled: CustomAcpConfig = {
        enabled: false,
        displayName: 'Custom ACP Agent',
        command: '',
        args: [],
        models: [],
        readOnlySupported: true,
      }
      writeFileSync(this.configPath, JSON.stringify(disabled, null, 2), 'utf8')
      return null
    }
    const clean: CustomAcpConfig = {
      enabled: cfg.enabled !== false,
      displayName: cfg.displayName.trim() || 'Custom ACP Agent',
      command: cfg.command.trim(),
      args: (cfg.args ?? []).map((s) => String(s).trim()).filter(Boolean),
      models: (cfg.models ?? []).map((s) => String(s).trim()).filter(Boolean),
      readOnlySupported: cfg.readOnlySupported !== false,
    }
    if (clean.models.length === 0) clean.models = ['default']
    writeFileSync(this.configPath, JSON.stringify(clean, null, 2), 'utf8')
    return clean
  }

  private resolveBin(cfg: CustomAcpConfig | null): string | null {
    if (!cfg || !cfg.enabled || !cfg.command) return null
    if (path.isAbsolute(cfg.command) && existsSync(cfg.command)) return cfg.command
    return resolveExecutableOnPath([cfg.command]) ?? (existsSync(cfg.command) ? cfg.command : null)
  }

  async detect(): Promise<PilotDetectionStatus> {
    const cfg = this.getConfig()
    const bin = this.resolveBin(cfg)
    const active = Boolean(cfg?.enabled && bin)
    return {
      backend: this.backend,
      displayName: cfg?.displayName || 'Custom ACP Agent (自定义 ACP)',
      category: 'acp',
      installed: active,
      loggedIn: active,
      binaryPath: bin,
      version: active ? 'acp-custom' : null,
      installHint: '在下方「自定义 ACP 接入」表单或通过环境变量 DSH_SWARM_CUSTOM_ACP_CMD 配置任意支持 ACP 协议的编程智能体。',
      loginHint: '确保所配置的 ACP 命令支持标准 JSON-RPC stdio 协议（initialize / session/new / session/prompt）。',
      readOnlySupported: cfg?.readOnlySupported !== false,
      supportsResume: true,
      quota: enrichQuota({
        state: active ? 'ok' : 'unknown',
        label: active ? '自定义 ACP 已就绪' : '未配置',
      }),
      modelsCount: active ? cfg!.models.length : 0,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    const cfg = this.getConfig()
    const bin = this.resolveBin(cfg)
    if (!cfg || !cfg.enabled || !bin) return []
    return cfg.models.map((id) => ({
      target: `${this.backend}::custom::${id}`,
      backend: this.backend,
      providerId: 'custom',
      providerLabel: cfg.displayName,
      modelId: id,
      modelLabel: `${id} (${cfg.displayName})`,
      efforts: ['low', 'medium', 'high'],
      readOnlySupported: cfg.readOnlySupported !== false,
      profile: classifyModel({
        backend: this.backend,
        modelId: id,
        codingPlan: true,
      }),
      quota: { state: 'ok', label: cfg.displayName },
    }))
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const t0 = Date.now()
    const cfg = this.getConfig()
    const bin = this.resolveBin(cfg)
    if (!cfg || !cfg.enabled || !bin) {
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: 1,
        error: 'Custom ACP Agent 未配置或可执行文件不存在。',
      }
    }

    const key = `${req.swarmId}:${req.memberName}`
    try {
      let handle = this.live.get(key)
      if (!handle || handle.proc.killed || handle.proc.exitCode !== null) {
        const proc = spawn(bin, cfg.args, {
          cwd: req.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, PYTHONUNBUFFERED: '1' },
        })
        handle = {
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
          onEvent: req.onEvent,
        }
        const h = handle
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
            if (typeof msg.id === 'number' && !msg.method) {
              const wait = h.pending.get(msg.id)
              if (wait) {
                h.pending.delete(msg.id)
                if (msg.error) wait.reject(new Error(msg.error.message || 'Custom ACP error'))
                else wait.resolve(msg.result)
              }
              return
            }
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
                if (!h.thoughtStreamId) {
                  h.thoughtStreamId = `cacp-cot-${h.turnSeq}-${Date.now()}`
                  h.thoughtStartedAt = Date.now()
                }
                h.onEvent?.({
                  kind: 'thought',
                  title: `${cfg.displayName} 思考`,
                  text: update.content.text,
                  delta: true,
                  streamId: h.thoughtStreamId,
                  status: 'streaming',
                })
              } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text) {
                if (h.thoughtStreamId) {
                  h.onEvent?.({
                    kind: 'thought',
                    title: `${cfg.displayName} 思考`,
                    text: '',
                    delta: true,
                    streamId: h.thoughtStreamId,
                    status: 'done',
                    durationMs: Math.max(1, Date.now() - h.thoughtStartedAt),
                  })
                  h.thoughtStreamId = null
                }
                if (!h.assistantStreamId) {
                  h.assistantStreamId = `cacp-out-${h.turnSeq}-${Date.now()}`
                  h.assistantStartedAt = Date.now()
                }
                h.textChunks.push(update.content.text)
                h.onEvent?.({
                  kind: 'assistant',
                  text: update.content.text,
                  delta: true,
                  streamId: h.assistantStreamId,
                  status: 'streaming',
                })
              } else if (update?.sessionUpdate === 'tool_call') {
                h.onEvent?.({
                  kind: 'tool_call',
                  title: update.title || 'tool',
                  text: update.rawInput ? JSON.stringify(update.rawInput).slice(0, 1200) : update.title || 'invoked',
                  toolCallId: update.toolCallId ?? null,
                  status: 'streaming',
                })
              } else if (update?.sessionUpdate === 'tool_call_update') {
                h.onEvent?.({
                  kind: 'tool_result',
                  title: update.title || 'tool',
                  text: update.content?.text || update.status || 'updated',
                  toolCallId: update.toolCallId ?? null,
                  status: update.status === 'failed' ? 'error' : 'done',
                })
              }
              return
            }
            if (msg.method === 'session/request_permission' && msg.id !== undefined) {
              const toolCall = msg.params?.toolCall as { title?: string } | undefined
              const toolName = String(toolCall?.title ?? 'tool').toLowerCase()
              const isWrite = /(write|edit|delete|patch|rm|mkdir|bash|shell|exec)/i.test(toolName)
              const options = (msg.params?.options ?? []) as Array<{ optionId?: string; kind?: string }>
              const deny = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
              const allow = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
              const chosen = h.readOnly && isWrite ? deny : allow
              proc.stdin.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } },
                })}\n`,
              )
            }
          } catch {
            // Ignore non-JSON stderr/stdout chatter
          }
        })
        proc.on('exit', () => {
          for (const wait of h.pending.values()) wait.reject(new Error(`${cfg.displayName} exited`))
          h.pending.clear()
        })
        await this.rpc(h, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'dsh-plugin-swarm', version: '1.0.0' },
        })
        this.live.set(key, h)
      }

      handle.readOnly = req.capability === 'readOnly'
      handle.textChunks = []
      handle.thoughtStreamId = null
      handle.assistantStreamId = null
      handle.turnSeq += 1
      handle.onEvent = req.onEvent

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
            await this.rpc(handle, 'session/load', { sessionId: req.sessionId, cwd: req.cwd, mcpServers })
            handle.sessionId = req.sessionId
          } catch {
            const created = (await this.rpc(handle, 'session/new', { cwd: req.cwd, mcpServers })) as { sessionId?: string }
            handle.sessionId = created.sessionId ?? null
          }
        } else {
          const created = (await this.rpc(handle, 'session/new', { cwd: req.cwd, mcpServers })) as { sessionId?: string }
          handle.sessionId = created.sessionId ?? null
        }
      }
      if (!handle.sessionId) throw new Error(`${cfg.displayName} 未返回 sessionId`)

      if (req.modelId && req.modelId !== 'default') {
        await this.rpc(handle, 'session/set_model', { sessionId: handle.sessionId, modelId: req.modelId }).catch(() => {})
      }

      const res = (await this.rpc(handle, 'session/prompt', {
        sessionId: handle.sessionId,
        prompt: [{ type: 'text', text: req.prompt }],
      })) as { usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } }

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

  private rpc(h: LiveCustomAcp, method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = h.nextId++
    return new Promise((resolve, reject) => {
      h.pending.set(id, { resolve, reject })
      h.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async hibernate(swarmId: string, memberName: string): Promise<void> {
    const key = `${swarmId}:${memberName}`
    const h = this.live.get(key)
    if (!h) return
    this.live.delete(key)
    try {
      h.proc.stdin.end()
      h.proc.kill()
    } catch {
      // Ignore
    }
  }

  async stop(swarmId: string, memberName: string): Promise<void> {
    await this.hibernate(swarmId, memberName)
  }

  activeSubprocessCount(): number {
    return this.live.size
  }
}
