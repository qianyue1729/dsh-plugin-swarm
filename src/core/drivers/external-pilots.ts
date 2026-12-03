/**
 * Track 2 (Phase 2) Full External Coding Pilot Persistent Drivers:
 *  - ClaudeCodeDriver (`claude -p --output-format stream-json --mcp-config <0700-tmp> [--resume <id>]`)
 *  - CodexDriver      (`codex exec --json -c mcp_servers.dsh_swarm=... [resume <id>]`)
 *  - OpenCodeDriver   (`opencode acp` persistent JSON-RPC ACP with `session/load`)
 *  - GeminiCliDriver  (`gemini --acp` persistent JSON-RPC ACP with MCP injection)
 *
 * Zero-Pollution Guarantee:
 *  - Every temporary MCP config / Coding Plan override directory is created with mode `0700` inside
 *    `os.tmpdir()` and cleaned up immediately when the turn/process ends — global `~/.claude`, `~/.codex`,
 *    `~/.config/opencode`, and `~/.gemini` user configs are NEVER mutated!
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { promisify } from 'node:util'
import type {
  PilotDetectionStatus,
  SwarmBackendKind,
  SwarmModelOption,
} from '../../shared/types.ts'
import { classifyModel } from '../router.ts'
import { enrichQuota, probeClaudeCodeQuota, probeCodexQuota, probeGeminiCliQuota } from '../quota-probes.ts'
import type { DriverTurnRequest, DriverTurnResult, SwarmExecutionDriver } from './types.ts'

const execFileAsync = promisify(execFile)

export function resolveExecutableOnPath(names: readonly string[], envPath = process.env.PATH ?? ''): string | null {
  const dirs = envPath.split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const cand = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`)
        if (existsSync(cand)) return cand
      }
    }
  }
  return null
}

async function probeVersion(bin: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 4_000, windowsHide: true })
    return stdout.trim().split(/\r?\n/)[0]?.slice(0, 48) || null
  } catch {
    return null
  }
}

export function createEphemeralConfigDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = path.join(os.tmpdir(), `dsh-swarm-${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Ignore cleanup races
      }
    },
  }
}

// ============================================================================
// 1. Claude Code CLI Driver (`claude -p --output-format stream-json`)
// ============================================================================

export function buildClaudeCodeLaunchSpec(
  bin: string,
  req: DriverTurnRequest,
  mcpConfigPath: string | null,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const args = ['-p', req.prompt, '--output-format', 'stream-json', '--verbose']
  if (req.sessionId) args.push('--resume', req.sessionId)
  if (req.modelId) args.push('--model', req.modelId)
  if (req.capability === 'readOnly') {
    args.push('--permission-mode', 'plan')
  } else {
    args.push('--permission-mode', 'acceptEdits')
  }
  if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath)

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (req.providerOverride) {
    env.ANTHROPIC_BASE_URL = req.providerOverride.baseUrl
    env.ANTHROPIC_API_KEY = req.providerOverride.apiKey
    env.ANTHROPIC_AUTH_TOKEN = req.providerOverride.apiKey
  }
  return { command: bin, args, env }
}

export class ClaudeCodeDriver implements SwarmExecutionDriver {
  readonly backend: SwarmBackendKind = 'claude-code'
  readonly displayName = 'Claude Code CLI'
  readonly category = 'cli' as const
  readonly readOnlySupported = true
  readonly supportsResume = true

  private readonly active = new Map<string, ChildProcessWithoutNullStreams>()

  async detect(): Promise<PilotDetectionStatus> {
    const bin = resolveExecutableOnPath(['claude'])
    const version = bin ? await probeVersion(bin) : null
    const loggedIn = Boolean(bin && (existsSync(path.join(os.homedir(), '.claude')) || process.env.ANTHROPIC_API_KEY))
    const quota = loggedIn ? await probeClaudeCodeQuota() : enrichQuota({ state: 'unknown', label: '待登录' })
    return {
      backend: this.backend,
      displayName: this.displayName,
      category: 'cli',
      installed: Boolean(bin),
      loggedIn,
      binaryPath: bin,
      version,
      installHint: 'npm install -g @anthropic-ai/claude-code',
      loginHint: '在终端运行 `claude` 完成登录，或在「接入与额度」配置 Anthropic 兼容 Coding Plan。',
      readOnlySupported: true,
      supportsResume: true,
      quota,
      modelsCount: bin ? 3 : 0,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    const bin = resolveExecutableOnPath(['claude'])
    if (!bin) return []
    const defs = [
      { id: 'claude-opus-5.5', label: 'Claude Opus 5.5 (CLI)', efforts: ['medium', 'high', 'max'] },
      { id: 'claude-fable-5.2', label: 'Claude Fable 5.2 (CLI)', efforts: ['medium', 'high', 'max'] },
      { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5 (CLI)', efforts: ['medium', 'high'] },
      { id: 'claude-haiku-5.5', label: 'Claude Haiku 5.5 (CLI)', efforts: ['low', 'medium'] },
    ]
    return defs.map((m) => ({
      target: `${this.backend}::anthropic::${m.id}`,
      backend: this.backend,
      providerId: 'anthropic',
      providerLabel: 'Claude Code',
      modelId: m.id,
      modelLabel: m.label,
      efforts: m.efforts,
      readOnlySupported: true,
      profile: classifyModel({ backend: this.backend, modelId: m.id, vision: true, codingPlan: true, efforts: m.efforts }),
      quota: { state: 'ok', label: 'Claude Code' },
    }))
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const t0 = Date.now()
    const bin = resolveExecutableOnPath(['claude'])
    if (!bin) {
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: 1,
        error: '未找到 claude CLI，请先安装 @anthropic-ai/claude-code。',
      }
    }

    const tmp = createEphemeralConfigDir('claude')
    let mcpPath: string | null = null
    if (req.mcp) {
      mcpPath = path.join(tmp.dir, 'mcp.json')
      writeFileSync(
        mcpPath,
        JSON.stringify({
          mcpServers: {
            'dsh-swarm': {
              command: process.execPath,
              args: [req.mcp.bridgeScriptPath],
              env: {
                DSH_SWARM_API_URL: req.mcp.apiUrl,
                DSH_SWARM_ID: req.swarmId,
                DSH_SWARM_MEMBER: req.memberName,
                DSH_SWARM_TOKEN: req.mcp.token,
              },
            },
          },
        }),
        { encoding: 'utf8', mode: 0o600 },
      )
    }

    const spec = buildClaudeCodeLaunchSpec(bin, req, mcpPath)
    const key = `${req.swarmId}:${req.memberName}`
    try {
      return await new Promise<DriverTurnResult>((resolve) => {
        const proc = spawn(spec.command, spec.args, {
          cwd: req.cwd,
          env: spec.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
        this.active.set(key, proc)
        proc.stdin.end()

        let sessionId = req.sessionId
        const texts: string[] = []
        let inputTokens = 0
        let outputTokens = 0
        let cacheReadTokens = 0
        const stderrChunks: string[] = []

        proc.stderr.on('data', (d) => {
          const text = String(d)
          stderrChunks.push(text)
          if (text.trim()) req.onEvent?.({ kind: 'stderr', text: text.trim().slice(0, 1000) })
        })
        const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
        let thoughtStreamId: string | null = null
        let thoughtStartedAt = 0
        let assistantStreamId: string | null = null
        let assistantStartedAt = 0
        const closeOpenStreams = () => {
          if (thoughtStreamId) {
            req.onEvent?.({
              kind: 'thought',
              title: 'Claude 深度思考',
              text: '',
              delta: true,
              streamId: thoughtStreamId,
              status: 'done',
              durationMs: Math.max(1, Date.now() - thoughtStartedAt),
            })
            thoughtStreamId = null
          }
          if (assistantStreamId) {
            req.onEvent?.({
              kind: 'assistant',
              text: '',
              delta: true,
              streamId: assistantStreamId,
              status: 'done',
              durationMs: Math.max(1, Date.now() - assistantStartedAt),
            })
            assistantStreamId = null
          }
        }
        rl.on('line', (line) => {
          try {
            const ev = JSON.parse(line) as {
              type?: string
              session_id?: string
              result?: string
              event?: {
                type?: string
                delta?: { type?: string; thinking?: string; text?: string }
              }
              message?: {
                content?: Array<{
                  type?: string
                  id?: string
                  tool_use_id?: string
                  text?: string
                  thinking?: string
                  name?: string
                  input?: unknown
                  content?: string | Array<{ type?: string; text?: string }>
                }>
              }
              usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
            }
            if (ev.session_id) sessionId = ev.session_id
            // Streaming partial deltas (when supported by Claude CLI)
            if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta) {
              if (ev.event.delta.type === 'thinking_delta' && ev.event.delta.thinking) {
                if (!thoughtStreamId) {
                  thoughtStreamId = `claude-cot-${Date.now()}`
                  thoughtStartedAt = Date.now()
                }
                req.onEvent?.({
                  kind: 'thought',
                  title: 'Claude 深度思考',
                  text: ev.event.delta.thinking,
                  delta: true,
                  streamId: thoughtStreamId,
                  status: 'streaming',
                })
              } else if (ev.event.delta.type === 'text_delta' && ev.event.delta.text) {
                if (thoughtStreamId) {
                  req.onEvent?.({
                    kind: 'thought',
                    title: 'Claude 深度思考',
                    text: '',
                    delta: true,
                    streamId: thoughtStreamId,
                    status: 'done',
                    durationMs: Math.max(1, Date.now() - thoughtStartedAt),
                  })
                  thoughtStreamId = null
                }
                if (!assistantStreamId) {
                  assistantStreamId = `claude-out-${Date.now()}`
                  assistantStartedAt = Date.now()
                }
                req.onEvent?.({
                  kind: 'assistant',
                  text: ev.event.delta.text,
                  delta: true,
                  streamId: assistantStreamId,
                  status: 'streaming',
                })
              }
              return
            }
            if (ev.type === 'assistant' && ev.message?.content) {
              for (const b of ev.message.content) {
                if (b.type === 'thinking' && b.thinking) {
                  if (!thoughtStreamId) {
                    req.onEvent?.({ kind: 'thought', title: 'Claude 深度思考', text: b.thinking, status: 'done' })
                  }
                } else if (b.type === 'tool_use' && b.name) {
                  closeOpenStreams()
                  req.onEvent?.({
                    kind: 'tool_call',
                    title: b.name,
                    text: JSON.stringify(b.input ?? {}).slice(0, 1200),
                    toolCallId: b.id ?? null,
                    status: 'streaming',
                  })
                } else if (b.text) {
                  texts.push(b.text)
                  if (!assistantStreamId) {
                    req.onEvent?.({ kind: 'assistant', text: b.text, status: 'done' })
                  }
                }
              }
            }
            if (ev.type === 'user' && ev.message?.content) {
              for (const b of ev.message.content) {
                if (b.type === 'tool_result') {
                  const body = typeof b.content === 'string'
                    ? b.content
                    : Array.isArray(b.content)
                      ? b.content.map((c) => c.text ?? '').join('\n')
                      : ''
                  req.onEvent?.({
                    kind: 'tool_result',
                    title: 'tool_result',
                    text: body.slice(0, 2400),
                    toolCallId: b.tool_use_id ?? null,
                    status: 'done',
                  })
                }
              }
            }
            if (ev.type === 'result') {
              closeOpenStreams()
              if (ev.result) texts.push(ev.result)
              if (ev.usage) {
                inputTokens = ev.usage.input_tokens ?? inputTokens
                outputTokens = ev.usage.output_tokens ?? outputTokens
                cacheReadTokens = ev.usage.cache_read_input_tokens ?? cacheReadTokens
              }
            }
          } catch {
            // Non-JSON stdout line
          }
        })

        proc.on('close', (code) => {
          closeOpenStreams()
          this.active.delete(key)
          tmp.cleanup()
          resolve({
            ok: code === 0,
            sessionId,
            output: texts.join('\n').trim(),
            inputTokens,
            outputTokens,
            cacheReadTokens,
            durationMs: Math.max(1, Date.now() - t0),
            ...(code === 0 ? {} : { error: stderrChunks.join('').trim() || `claude exited with code ${code}` }),
          })
        })
      })
    } catch (err) {
      this.active.delete(key)
      tmp.cleanup()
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

  async hibernate(swarmId: string, memberName: string): Promise<void> {
    const key = `${swarmId}:${memberName}`
    const proc = this.active.get(key)
    if (proc) {
      this.active.delete(key)
      try {
        proc.kill()
      } catch {
        // Ignore
      }
    }
  }

  async stop(swarmId: string, memberName: string): Promise<void> {
    await this.hibernate(swarmId, memberName)
  }

  activeSubprocessCount(): number {
    return this.active.size
  }
}

// ============================================================================
// 2. Codex CLI Driver (`codex exec --json` + `-c mcp_servers.dsh_swarm=...`)
// ============================================================================

export function buildCodexLaunchSpec(
  bin: string,
  req: DriverTurnRequest,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const args = ['exec', '--json', '--skip-git-repo-check']
  if (req.modelId) args.push('--model', req.modelId)
  args.push('--sandbox', req.capability === 'readOnly' ? 'read-only' : 'workspace-write')
  if (req.mcp) {
    const mcpInline = JSON.stringify({
      command: process.execPath,
      args: [req.mcp.bridgeScriptPath],
      env: {
        DSH_SWARM_API_URL: req.mcp.apiUrl,
        DSH_SWARM_ID: req.swarmId,
        DSH_SWARM_MEMBER: req.memberName,
        DSH_SWARM_TOKEN: req.mcp.token,
      },
    })
    args.push('-c', `mcp_servers.dsh_swarm=${mcpInline}`)
  }
  if (req.sessionId) args.push('resume', req.sessionId, req.prompt)
  else args.push(req.prompt)

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (req.providerOverride) {
    env.OPENAI_BASE_URL = req.providerOverride.baseUrl
    env.OPENAI_API_KEY = req.providerOverride.apiKey
  }
  return { command: bin, args, env }
}

export class CodexDriver implements SwarmExecutionDriver {
  readonly backend: SwarmBackendKind = 'codex'
  readonly displayName = 'OpenAI Codex CLI'
  readonly category = 'cli' as const
  readonly readOnlySupported = true
  readonly supportsResume = true

  private readonly active = new Map<string, ChildProcessWithoutNullStreams>()

  async detect(): Promise<PilotDetectionStatus> {
    const bin = resolveExecutableOnPath(['codex'])
    const version = bin ? await probeVersion(bin) : null
    const loggedIn = Boolean(bin && (existsSync(path.join(os.homedir(), '.codex')) || process.env.OPENAI_API_KEY))
    const quota = loggedIn ? await probeCodexQuota() : enrichQuota({ state: 'unknown', label: '待登录' })
    return {
      backend: this.backend,
      displayName: this.displayName,
      category: 'cli',
      installed: Boolean(bin),
      loggedIn,
      binaryPath: bin,
      version,
      installHint: 'npm install -g @openai/codex',
      loginHint: '在终端运行 `codex login`，或在「接入与额度」绑定 OpenAI Responses 兼容套餐。',
      readOnlySupported: true,
      supportsResume: true,
      quota,
      modelsCount: bin ? 3 : 0,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    const bin = resolveExecutableOnPath(['codex'])
    if (!bin) return []
    const defs = [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra (Codex)', efforts: ['medium', 'high', 'max'] },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (Codex)', efforts: ['low', 'medium', 'high'] },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna (Codex)', efforts: ['low', 'medium'] },
    ]
    return defs.map((m) => ({
      target: `${this.backend}::openai::${m.id}`,
      backend: this.backend,
      providerId: 'openai',
      providerLabel: 'Codex CLI',
      modelId: m.id,
      modelLabel: m.label,
      efforts: m.efforts,
      readOnlySupported: true,
      profile: classifyModel({ backend: this.backend, modelId: m.id, vision: true, codingPlan: true, efforts: m.efforts }),
      quota: { state: 'ok', label: 'Codex' },
    }))
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const t0 = Date.now()
    const bin = resolveExecutableOnPath(['codex'])
    if (!bin) {
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: 1,
        error: '未找到 codex CLI，请先安装 @openai/codex。',
      }
    }
    const spec = buildCodexLaunchSpec(bin, req)
    const key = `${req.swarmId}:${req.memberName}`
    return new Promise<DriverTurnResult>((resolve) => {
      const proc = spawn(spec.command, spec.args, {
        cwd: req.cwd,
        env: spec.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.active.set(key, proc)
      proc.stdin.end()

      let sessionId = req.sessionId
      const texts: string[] = []
      let inputTokens = 0
      let outputTokens = 0
      let cacheReadTokens = 0
      const stderrChunks: string[] = []
      proc.stderr.on('data', (d) => {
        const text = String(d)
        stderrChunks.push(text)
        if (text.trim()) req.onEvent?.({ kind: 'stderr', text: text.trim().slice(0, 1000) })
      })

      const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
      let codexThoughtId: string | null = null
      let codexThoughtStart = 0
      let codexOutId: string | null = null
      let codexOutStart = 0
      const closeCodexStreams = () => {
        if (codexThoughtId) {
          req.onEvent?.({
            kind: 'thought',
            title: 'Codex 深度思考',
            text: '',
            delta: true,
            streamId: codexThoughtId,
            status: 'done',
            durationMs: Math.max(1, Date.now() - codexThoughtStart),
          })
          codexThoughtId = null
        }
        if (codexOutId) {
          req.onEvent?.({
            kind: 'assistant',
            text: '',
            delta: true,
            streamId: codexOutId,
            status: 'done',
            durationMs: Math.max(1, Date.now() - codexOutStart),
          })
          codexOutId = null
        }
      }
      rl.on('line', (line) => {
        try {
          const ev = JSON.parse(line) as {
            type?: string
            thread_id?: string
            delta?: string
            item?: {
              id?: string
              text?: string
              summary?: string
              type?: string
              command?: string
              aggregated_output?: string
              tool?: string
              arguments?: unknown
              changes?: Array<{ path?: string; kind?: string }>
            }
            usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number }
          }
          if (ev.thread_id) sessionId = ev.thread_id
          if (ev.type?.includes('reasoning') && ev.delta) {
            if (!codexThoughtId) {
              codexThoughtId = `codex-cot-${Date.now()}`
              codexThoughtStart = Date.now()
            }
            req.onEvent?.({
              kind: 'thought',
              title: 'Codex 深度思考',
              text: ev.delta,
              delta: true,
              streamId: codexThoughtId,
              status: 'streaming',
            })
            return
          }
          if (ev.type?.includes('message') && ev.delta) {
            if (codexThoughtId) closeCodexStreams()
            if (!codexOutId) {
              codexOutId = `codex-out-${Date.now()}`
              codexOutStart = Date.now()
            }
            req.onEvent?.({
              kind: 'assistant',
              text: ev.delta,
              delta: true,
              streamId: codexOutId,
              status: 'streaming',
            })
            return
          }
          if (ev.item?.type === 'reasoning') {
            const thoughtText = ev.item.text || ev.item.summary || ''
            if (thoughtText) {
              req.onEvent?.({ kind: 'thought', title: 'Codex 推理链', text: thoughtText, status: 'done' })
            }
          } else if (ev.item?.type === 'command_execution') {
            closeCodexStreams()
            req.onEvent?.({
              kind: ev.type === 'item.completed' ? 'tool_result' : 'tool_call',
              title: 'shell',
              text: ev.item.aggregated_output || ev.item.command || '',
              toolCallId: ev.item.id ?? null,
              status: ev.type === 'item.completed' ? 'done' : 'streaming',
            })
          } else if (ev.item?.type === 'mcp_tool_call') {
            closeCodexStreams()
            req.onEvent?.({
              kind: ev.type === 'item.completed' ? 'tool_result' : 'tool_call',
              title: ev.item.tool || 'mcp_tool',
              text: ev.item.aggregated_output || JSON.stringify(ev.item.arguments ?? {}).slice(0, 1200),
              toolCallId: ev.item.id ?? null,
              status: ev.type === 'item.completed' ? 'done' : 'streaming',
            })
          } else if (ev.item?.type === 'file_change' && ev.item.changes) {
            req.onEvent?.({
              kind: 'tool_result',
              title: 'file_change',
              text: ev.item.changes.map((c) => `${c.kind ?? 'edit'} ${c.path ?? ''}`).join('\n'),
              toolCallId: ev.item.id ?? null,
              status: 'done',
            })
          } else if (ev.item?.text) {
            texts.push(ev.item.text)
            if (!codexOutId) req.onEvent?.({ kind: 'assistant', text: ev.item.text, status: 'done' })
          }
          if (ev.usage) {
            inputTokens = ev.usage.input_tokens ?? inputTokens
            outputTokens = ev.usage.output_tokens ?? outputTokens
            cacheReadTokens = ev.usage.cached_input_tokens ?? cacheReadTokens
          }
        } catch {
          // Non-JSON line
        }
      })

      proc.on('close', (code) => {
        closeCodexStreams()
        this.active.delete(key)
        resolve({
          ok: code === 0,
          sessionId,
          output: texts.join('\n').trim(),
          inputTokens,
          outputTokens,
          cacheReadTokens,
          durationMs: Math.max(1, Date.now() - t0),
          ...(code === 0 ? {} : { error: stderrChunks.join('').trim() || `codex exited with code ${code}` }),
        })
      })
    })
  }

  async hibernate(swarmId: string, memberName: string): Promise<void> {
    const key = `${swarmId}:${memberName}`
    const proc = this.active.get(key)
    if (proc) {
      this.active.delete(key)
      try {
        proc.kill()
      } catch {
        // Ignore
      }
    }
  }

  async stop(swarmId: string, memberName: string): Promise<void> {
    await this.hibernate(swarmId, memberName)
  }

  activeSubprocessCount(): number {
    return this.active.size
  }
}

// ============================================================================
// 3. Generic Persistent ACP Pilot Driver (OpenCode `opencode acp`, Gemini CLI `gemini --acp`, etc.)
// ============================================================================

interface GenericAcpConfig {
  backend: SwarmBackendKind
  displayName: string
  executables: string[]
  acpArgs: string[]
  installHint: string
  loginHint: string
  readOnlySupported: boolean
  defaultModels: Array<{ id: string; label: string; vision?: boolean; efforts?: string[] }>
}

export class GenericAcpPilotDriver implements SwarmExecutionDriver {
  readonly backend: SwarmBackendKind
  readonly displayName: string
  readonly category = 'acp' as const
  readonly readOnlySupported: boolean
  readonly supportsResume = true

  private readonly cfg: GenericAcpConfig
  private readonly live = new Map<
    string,
    {
      proc: ChildProcessWithoutNullStreams
      nextId: number
      pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>
      sessionId: string | null
      textChunks: string[]
      readOnly: boolean
      thoughtStreamId: string | null
      thoughtStartedAt: number
      assistantStreamId: string | null
      assistantStartedAt: number
      turnSeq: number
      onEvent?: DriverTurnRequest['onEvent']
    }
  >()

  constructor(cfg: GenericAcpConfig) {
    this.cfg = cfg
    this.backend = cfg.backend
    this.displayName = cfg.displayName
    this.readOnlySupported = cfg.readOnlySupported
  }

  async detect(): Promise<PilotDetectionStatus> {
    const bin = resolveExecutableOnPath(this.cfg.executables)
    const version = bin ? await probeVersion(bin) : null
    const quota =
      bin && this.backend === 'gemini-cli'
        ? await probeGeminiCliQuota()
        : enrichQuota({ state: bin ? 'ok' : 'unknown', label: bin ? 'ACP 已就绪' : '未安装' })
    return {
      backend: this.backend,
      displayName: this.displayName,
      category: 'acp',
      installed: Boolean(bin),
      loggedIn: Boolean(bin),
      binaryPath: bin,
      version,
      installHint: this.cfg.installHint,
      loginHint: this.cfg.loginHint,
      readOnlySupported: this.readOnlySupported,
      supportsResume: true,
      quota,
      modelsCount: bin ? this.cfg.defaultModels.length : 0,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    const bin = resolveExecutableOnPath(this.cfg.executables)
    if (!bin) return []
    return this.cfg.defaultModels.map((m) => ({
      target: `${this.backend}::acp::${m.id}`,
      backend: this.backend,
      providerId: 'acp',
      providerLabel: this.displayName,
      modelId: m.id,
      modelLabel: m.label,
      efforts: m.efforts ?? [],
      readOnlySupported: this.readOnlySupported,
      profile: classifyModel({
        backend: this.backend,
        modelId: m.id,
        vision: m.vision,
        codingPlan: true,
        efforts: m.efforts,
      }),
      quota: { state: 'ok', label: this.displayName },
    }))
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const t0 = Date.now()
    const bin = resolveExecutableOnPath(this.cfg.executables)
    if (!bin) {
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: 1,
        error: `未检测到 ${this.displayName} 可执行文件 (${this.cfg.executables.join(' / ')})。`,
      }
    }

    const key = `${req.swarmId}:${req.memberName}`
    try {
      let handle = this.live.get(key)
      if (!handle || handle.proc.killed || handle.proc.exitCode !== null) {
        const proc = spawn(bin, this.cfg.acpArgs, {
          cwd: req.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
        handle = {
          proc,
          nextId: 1,
          pending: new Map(),
          sessionId: null,
          textChunks: [],
          readOnly: req.capability === 'readOnly',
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
          try {
            const msg = JSON.parse(line) as {
              id?: number
              method?: string
              params?: Record<string, unknown>
              result?: unknown
              error?: { message?: string }
            }
            if (typeof msg.id === 'number' && !msg.method) {
              const w = h.pending.get(msg.id)
              if (w) {
                h.pending.delete(msg.id)
                if (msg.error) w.reject(new Error(msg.error.message || 'ACP error'))
                else w.resolve(msg.result)
              }
            } else if (msg.method === 'session/update') {
              const u = (msg.params?.update ?? msg.params) as {
                sessionUpdate?: string
                toolCallId?: string
                title?: string
                status?: string
                content?: { text?: string }
                rawInput?: unknown
              } | undefined
              if (u?.sessionUpdate === 'agent_thought_chunk' && u.content?.text) {
                if (!h.thoughtStreamId) {
                  h.thoughtStreamId = `gacp-cot-${h.turnSeq}-${Date.now()}`
                  h.thoughtStartedAt = Date.now()
                }
                h.onEvent?.({
                  kind: 'thought',
                  title: `${this.displayName} 思考`,
                  text: u.content.text,
                  delta: true,
                  streamId: h.thoughtStreamId,
                  status: 'streaming',
                })
              } else if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
                if (h.thoughtStreamId) {
                  h.onEvent?.({
                    kind: 'thought',
                    title: `${this.displayName} 思考`,
                    text: '',
                    delta: true,
                    streamId: h.thoughtStreamId,
                    status: 'done',
                    durationMs: Math.max(1, Date.now() - h.thoughtStartedAt),
                  })
                  h.thoughtStreamId = null
                }
                if (!h.assistantStreamId) {
                  h.assistantStreamId = `gacp-out-${h.turnSeq}-${Date.now()}`
                  h.assistantStartedAt = Date.now()
                }
                h.textChunks.push(u.content.text)
                h.onEvent?.({
                  kind: 'assistant',
                  text: u.content.text,
                  delta: true,
                  streamId: h.assistantStreamId,
                  status: 'streaming',
                })
              } else if (u?.sessionUpdate === 'tool_call') {
                h.assistantStreamId = null
                h.onEvent?.({
                  kind: 'tool_call',
                  title: u.title || 'tool',
                  text: u.rawInput ? JSON.stringify(u.rawInput).slice(0, 1200) : u.title || 'invoked',
                  toolCallId: u.toolCallId ?? null,
                  status: 'streaming',
                })
              } else if (u?.sessionUpdate === 'tool_call_update') {
                h.onEvent?.({
                  kind: 'tool_result',
                  title: u.title || 'tool',
                  text: u.content?.text || u.status || 'updated',
                  toolCallId: u.toolCallId ?? null,
                  status: u.status === 'failed' ? 'error' : 'done',
                })
              }
            } else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
              const title = String((msg.params?.toolCall as { title?: string } | undefined)?.title ?? '').toLowerCase()
              const isWrite = /(write|edit|delete|patch|bash|shell)/i.test(title)
              const opts = (msg.params?.options ?? []) as Array<{ optionId?: string; kind?: string }>
              const chosen = h.readOnly && isWrite
                ? opts.find((o) => o.kind?.startsWith('reject'))
                : opts.find((o) => o.kind?.startsWith('allow'))
              proc.stdin.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } },
                })}\n`,
              )
            }
          } catch {
            // Ignore non-JSON output
          }
        })
        proc.on('exit', () => {
          for (const w of h.pending.values()) w.reject(new Error(`${this.displayName} exited`))
          h.pending.clear()
        })
        await this.rpc(h, 'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-plugin-swarm', version: '0.2.0' } })
        this.live.set(key, h)
      }

      handle.readOnly = req.capability === 'readOnly'
      handle.textChunks = []
      handle.thoughtStreamId = null
      handle.thoughtStartedAt = 0
      handle.assistantStreamId = null
      handle.assistantStartedAt = 0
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
        const created = (await this.rpc(handle, 'session/new', { cwd: req.cwd, mcpServers })) as { sessionId?: string }
        handle.sessionId = created.sessionId ?? null
      }
      if (!handle.sessionId) throw new Error(`${this.displayName} 未返回 sessionId`)

      await this.rpc(handle, 'session/prompt', {
        sessionId: handle.sessionId,
        prompt: [{ type: 'text', text: req.prompt }],
      })

      if (handle.thoughtStreamId) {
        handle.onEvent?.({
          kind: 'thought',
          title: `${this.displayName} 思考`,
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
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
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

  private rpc(
    h: { proc: ChildProcessWithoutNullStreams; nextId: number; pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }> },
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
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

export function createOpenCodeDriver(): GenericAcpPilotDriver {
  return new GenericAcpPilotDriver({
    backend: 'opencode',
    displayName: 'OpenCode (ACP)',
    executables: ['opencode'],
    acpArgs: ['acp'],
    installHint: 'npm install -g opencode-ai',
    loginHint: '在终端配置 OpenCode 模型与 API Key，或直接使用 DSH 进程内多厂商套餐。',
    readOnlySupported: true,
    defaultModels: [
      { id: 'opencode-default', label: 'OpenCode Default', vision: true },
      { id: 'opencode-fast', label: 'OpenCode Fast' },
    ],
  })
}

export function createGeminiCliDriver(): GenericAcpPilotDriver {
  return new GenericAcpPilotDriver({
    backend: 'gemini-cli',
    displayName: 'Gemini CLI (ACP)',
    executables: ['gemini'],
    acpArgs: ['--acp'],
    installHint: 'npm install -g @google/gemini-cli',
    loginHint: '在终端运行 `gemini` 登录 Google 账号或配置 GEMINI_API_KEY。',
    readOnlySupported: false,
    defaultModels: [
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (CLI)', vision: true, efforts: ['medium', 'high', 'max'] },
      { id: 'gemini-4-argon', label: 'Gemini 4 Argon (CLI)', vision: true, efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (CLI)', vision: true, efforts: ['low', 'medium'] },
    ],
  })
}
