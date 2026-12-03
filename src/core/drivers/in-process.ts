/**
 * Track 1 Execution Driver: DSH Native In-Process Continuable Agent Driver (`v0.5.0`).
 *
 * Capabilities:
 *  - Discovers ALL models registered on DSH's `ctx.llm` (`dsh-llm-deepseek` + `dsh-llm-pi-ai` Coding Plans)
 *    PLUS any user-configured OpenAI/Anthropic Coding Plans stored in `SwarmStore`!
 *  - When DSH's `ctx.subagents` + `ctx.agents` are live, runs durable continuable in-process child
 *    agents (`startContinuable` / `sendMessage`) with live `agent/assistant-stream` CoT & text streaming,
 *    ZERO OS subprocess overhead, native `readOnly` tool filtering, and cold-resume from DSH session logs!
 *  - Direct multi-vendor API engine (`openai-completions`, `openai-responses`, `anthropic-messages`):
 *      * TRUE SSE streaming (`stream: true`) with real-time Chain-of-Thought (`reasoning_content`,
 *        `thinking_delta`, `reasoning_summary_text.delta`, and inline `<think>...</think>` tag splitting)
 *      * REAL Multi-Turn Agentic Tool Loop (when `executeSwarmTool` is attached): workspace-jailed
 *        `list_files`, `read_file`, `write_file`, `edit_file`, `run_command` (enforcing `readOnly`),
 *        plus `board_post`, `board_read`, `swarm_control`, `swarm_park` — turning ANY OpenAI/Anthropic
 *        API endpoint into a full autonomous Swarm coding worker with live streaming CoT & Tool Cards!
 */
import { exec } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  ConfiguredProvider,
  PilotDetectionStatus,
  SwarmModelOption,
} from '../../shared/types.ts'
import { classifyModel } from '../router.ts'
import type { SwarmSecretStore } from '../providers.ts'
import type { DriverTurnRequest, DriverTurnResult, SwarmExecutionDriver } from './types.ts'

const execAsync = promisify(exec)

export interface DshRuntimeHostBridge {
  /** Discover live models from DSH's `ctx.llm` if mounted. */
  listLlmModels?: () => Promise<
    Array<{
      providerId: string
      providerLabel: string
      modelId: string
      modelLabel: string
      efforts?: string[]
      vision?: boolean
    }>
  >
  /** Delegate a continuable turn to DSH's `ctx.subagents` (`spawn` provider) if mounted. */
  runInProcessSubagent?: (input: {
    swarmId: string
    memberName: string
    parentSessionId: string
    childSessionId: string | null
    providerId: string
    modelId: string
    effort: string | null
    cwd: string
    readOnly: boolean
    prompt: string
    onEvent?: DriverTurnRequest['onEvent']
  }) => Promise<DriverTurnResult>
}

/**
 * Incremental parser that splits inline `<think>...</think>` reasoning tags inside streaming
 * `content` chunks into separate `thought` and `assistant` deltas, safely handling tags split
 * across arbitrary SSE chunk boundaries (e.g. `<th` + `ink>`).
 */
export class ThinkTagStreamSplitter {
  private inThink = false
  private pending = ''

  push(chunk: string, emit: (kind: 'thought' | 'assistant', text: string) => void): void {
    if (!chunk) return
    let buf = this.pending + chunk
    this.pending = ''

    while (buf.length > 0) {
      const tag = this.inThink ? '</think>' : '<think>'
      const idx = buf.indexOf(tag)
      if (idx !== -1) {
        if (idx > 0) emit(this.inThink ? 'thought' : 'assistant', buf.slice(0, idx))
        this.inThink = !this.inThink
        buf = buf.slice(idx + tag.length)
        continue
      }

      let keep = 0
      const maxCheck = Math.min(tag.length - 1, buf.length)
      for (let len = maxCheck; len >= 1; len--) {
        if (buf.endsWith(tag.slice(0, len))) {
          keep = len
          break
        }
      }
      if (keep > 0) {
        const safe = buf.slice(0, buf.length - keep)
        if (safe) emit(this.inThink ? 'thought' : 'assistant', safe)
        this.pending = buf.slice(buf.length - keep)
        return
      }

      emit(this.inThink ? 'thought' : 'assistant', buf)
      return
    }
  }

  flush(emit: (kind: 'thought' | 'assistant', text: string) => void): void {
    if (this.pending) {
      emit(this.inThink ? 'thought' : 'assistant', this.pending)
      this.pending = ''
    }
  }
}

/** Iterate `data:` payloads from a Web `ReadableStream<Uint8Array>` SSE response. */
async function readSseLines(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventType: string | null, data: string) => void,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let currentEvent: string | null = null
  let dataLines: string[] = []

  const flushEvent = () => {
    if (dataLines.length === 0) return
    const payload = dataLines.join('\n')
    const evType = currentEvent
    currentEvent = null
    dataLines = []
    onEvent(evType, payload)
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (rawLine === '') {
          flushEvent()
          continue
        }
        if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice(6).trim()
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart())
        }
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith('event:')) currentEvent = rawLine.slice(6).trim()
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart())
      }
    }
    flushEvent()
  } finally {
    reader.releaseLock()
  }
}

// ============================================================================
// Workspace-Jailed Agentic Tool Set for Direct Multi-Vendor API Workers
// ============================================================================

function resolveWorkspacePath(cwd: string, relOrAbs: string): string {
  const root = path.resolve(cwd)
  const resolved = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(root, relOrAbs)
  const rel = path.relative(root, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Security violation: path "${relOrAbs}" escapes workspace "${root}"`)
  }
  return resolved
}

interface ToolSchemaSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function buildAgentToolSchemas(readOnly: boolean, includeSwarmTools: boolean): ToolSchemaSpec[] {
  const tools: ToolSchemaSpec[] = [
    {
      name: 'list_files',
      description: 'List files and subdirectories inside the assigned git worktree directory.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Optional relative directory path (defaults to ".")' },
        },
      },
    },
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace' },
          startLine: { type: 'number', description: 'Optional 1-based start line' },
          endLine: { type: 'number', description: 'Optional 1-based inclusive end line' },
        },
        required: ['path'],
      },
    },
  ]

  const isWin = process.platform === 'win32'
  const shellHint = isWin
    ? 'Runs in Windows cmd.exe (do NOT use POSIX `ls`/`pwd`; use `dir`/`cd`/`python`/native commands; put any temporary files in %TEMP%, NEVER in forbidden project directories).'
    : 'Runs in POSIX sh (put any temporary files in /tmp, NEVER in forbidden project directories).'

  if (!readOnly) {
    tools.push(
      {
        name: 'write_file',
        description: 'Create or overwrite a UTF-8 file inside your assigned workspace directory.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path to write' },
            content: { type: 'string', description: 'Full file content' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'edit_file',
        description:
          'Replace an exact target snippet inside an existing workspace file. Prefer incremental edit_file patches over rewriting large files (>300 lines) with write_file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path' },
            target: { type: 'string', description: 'Exact existing text to replace' },
            replacement: { type: 'string', description: 'Replacement text' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
    )
  }

  tools.push({
    name: 'run_command',
    description: readOnly
      ? `Execute a read-only verification/test shell command (e.g. test runner, linter, git status/diff, app verifier) inside your workspace. ${shellHint}`
      : `Execute a verification or build shell command (e.g. node --check, test suite, git status) inside your workspace. ${shellHint}`,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        timeoutSec: { type: 'number', description: 'Optional timeout in seconds (default 180, max 300)' },
      },
      required: ['command'],
    },
  })

  if (includeSwarmTools) {
    tools.push(
      {
        name: 'board_post',
        description: 'Post a concise progress or [done] delivery update to your Swarm channel with @mentions.',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Markdown message with explicit @mentions' },
            channel: { type: 'string', description: 'Optional target channel' },
          },
          required: ['text'],
        },
      },
      {
        name: 'board_read',
        description: 'Read recent messages from your permitted Swarm channels.',
        parameters: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Optional channel filter' },
            limit: { type: 'number', description: 'Max posts to return' },
          },
        },
      },
      {
        name: 'swarm_park',
        description: 'Enter 0-Token hibernation once your work is delivered and posted.',
        parameters: {
          type: 'object',
          properties: {
            mentionsOnly: { type: 'boolean', description: 'Wake only on direct @mentions (default true)' },
          },
        },
      },
    )

    if (!readOnly) {
      tools.push({
        name: 'swarm_control',
        description:
          'Manage adaptive fractal expansion and native Swarm execution inside your sector (actions: create_squad, add, models, route, memory_read, memory_write, plan, model, respawn, retro, status, kill). Only split into sub-squads or extra workers when separate clean context windows or genuine parallel/cross-model swarm synergy clearly outperforms single-agent execution.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description:
                'One of: create_squad | add | models | route | memory_read | memory_write | plan | model | respawn | retro | status | kill',
            },
            squadId: { type: 'string', description: 'Squad id (for create_squad, add, memory_*, retro)' },
            parentSquadId: { type: 'string', description: 'Optional parent squad id (auto-inferred from caller sector)' },
            title: { type: 'string', description: 'Title for squad or swarm' },
            goal: { type: 'string', description: 'Clear goal & done criteria for new sub-squad' },
            name: { type: 'string', description: 'Member name (for add, model, respawn, kill)' },
            brief: { type: 'string', description: 'Public assignment brief posted to your sector board' },
            role: { type: 'string', description: 'worker | verifier | squad_lead' },
            workspace: { type: 'string', description: 'share (isolated git worktree for writers) | inherit (for readers/verifiers)' },
            capability: { type: 'string', description: 'develop | readOnly' },
            autoRoute: { type: 'boolean', description: 'Auto-route optimal cross-vendor model (default true)' },
            target: { type: 'string', description: 'Optional explicit <backend>::<providerId>::<modelId>' },
            tasks: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional homogeneous parallel shard targets (<name>-1..<name>-k)',
            },
            scope: { type: 'string', description: 'Memory scope: global | squad' },
            content: { type: 'string', description: 'Markdown content for memory_write' },
            handoff: { type: 'string', description: 'Concise handoff summary for respawn' },
            escalate: { type: 'boolean', description: 'Escalate model tier on model switch or respawn' },
            reason: { type: 'string', description: 'Reason for retro or model switch' },
            plan: {
              type: 'object',
              description: 'Structured plan payload for action="plan" ({ goal, groups: [{ id, title, status, owners, summary }] })',
            },
          },
          required: ['action'],
        },
      })
    }
  }

  return tools
}

async function executeLocalAgentTool(
  req: DriverTurnRequest,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; output: string }> {
  const readOnly = req.capability === 'readOnly'
  try {
    if (name === 'list_files') {
      const targetDir = resolveWorkspacePath(req.cwd, String(args.dir || '.'))
      if (!existsSync(targetDir)) return { ok: false, output: `Directory not found: ${String(args.dir || '.')}` }
      const entries = readdirSync(targetDir, { withFileTypes: true })
        .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      return { ok: true, output: entries.join('\n') || '(empty directory)' }
    }

    if (name === 'read_file') {
      const filePath = resolveWorkspacePath(req.cwd, String(args.path || ''))
      if (!existsSync(filePath)) return { ok: false, output: `File not found: ${String(args.path)}` }
      const lines = readFileSync(filePath, 'utf8').split(/\r?\n/)
      const start = Math.max(1, Number(args.startLine || 1))
      const end = Math.min(lines.length, Number(args.endLine || lines.length))
      const slice = lines.slice(start - 1, end).join('\n')
      return { ok: true, output: slice.slice(0, 18_000) }
    }

    if (name === 'write_file') {
      if (readOnly) return { ok: false, output: 'Permission denied: readOnly member cannot write_file' }
      const rawPath = String(args.path || '')
      if (/^%[A-Z0-9_]+%/i.test(rawPath) || /^\$[A-Z0-9_]+/i.test(rawPath)) {
        return {
          ok: false,
          output: `Do not pass unexpanded env var path "${rawPath}" to write_file (write_file is jailed inside the workspace); use run_command for OS temp files.`,
        }
      }
      const filePath = resolveWorkspacePath(req.cwd, rawPath)
      mkdirSync(path.dirname(filePath), { recursive: true })
      const content = String(args.content ?? '')
      writeFileSync(filePath, content, 'utf8')
      return { ok: true, output: `Wrote ${content.length} bytes to ${path.relative(req.cwd, filePath)}` }
    }

    if (name === 'edit_file') {
      if (readOnly) return { ok: false, output: 'Permission denied: readOnly member cannot edit_file' }
      const rawPath = String(args.path || '')
      if (/^%[A-Z0-9_]+%/i.test(rawPath) || /^\$[A-Z0-9_]+/i.test(rawPath)) {
        return { ok: false, output: `Do not pass unexpanded env var path "${rawPath}" to edit_file.` }
      }
      const filePath = resolveWorkspacePath(req.cwd, rawPath)
      if (!existsSync(filePath)) return { ok: false, output: `File not found: ${rawPath}` }
      const raw = readFileSync(filePath, 'utf8')
      const target = String(args.target ?? '')
      if (!target || !raw.includes(target)) {
        return { ok: false, output: 'Target snippet not found in file' }
      }
      const next = raw.replace(target, String(args.replacement ?? ''))
      writeFileSync(filePath, next, 'utf8')
      return { ok: true, output: `Edited ${path.relative(req.cwd, filePath)} (${next.length} bytes)` }
    }

    if (name === 'run_command') {
      const cmd = String(args.command || '').trim()
      if (!cmd) return { ok: false, output: 'Empty command' }
      if (
        readOnly &&
        /\b(?:git\s+(?:commit|push|reset|checkout|clean|rebase|merge|add|rm|apply|stash)|rm\s+-|del\s+|erase\s+|rmdir\s+|rd\s+|mv\s+|move\s+|remove-item|set-content|out-file)\b/i.test(
          cmd,
        )
      ) {
        return { ok: false, output: 'Permission denied: readOnly verifier cannot run mutating commands' }
      }
      const timeoutMs = Math.min(300_000, Math.max(15_000, Number(args.timeoutSec || 180) * 1000))
      try {
        const { stdout, stderr } = await execAsync(cmd, {
          cwd: req.cwd,
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        })
        const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n--- stderr ---\n')
        return { ok: true, output: (combined || '(exit 0, no output)').slice(0, 10_000) }
      } catch (cmdErr) {
        const e = cmdErr as Error & { stdout?: string; stderr?: string; code?: number | string; killed?: boolean; signal?: string }
        const header = e.killed
          ? `[TIMED OUT after ${Math.round(timeoutMs / 1000)}s${e.signal ? ` (${e.signal})` : ''}] ${cmd}`
          : `[EXIT ${e.code ?? 'error'}] ${e.message?.split(/\r?\n/)[0] || cmd}`
        const out = String(e.stdout || '').trim()
        const errOut = String(e.stderr || '').trim()
        const parts = [header]
        if (out) parts.push(`--- stdout ---\n${out.slice(-5000)}`)
        if (errOut) parts.push(`--- stderr ---\n${errOut.slice(-3000)}`)
        return { ok: false, output: parts.join('\n').slice(0, 10_000) }
      }
    }

    if ((name === 'board_post' || name === 'board_read' || name === 'swarm_control' || name === 'swarm_park') && req.executeSwarmTool) {
      const res = await req.executeSwarmTool(name, args)
      return { ok: true, output: JSON.stringify(res).slice(0, 12_000) }
    }

    return { ok: false, output: `Unknown tool: ${name}` }
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) }
  }
}

function trimRollingMessages(
  api: 'anthropic-messages' | 'openai-completions',
  messages: Array<Record<string, unknown>>,
  maxMessages = 48,
): Array<Record<string, unknown>> {
  // Strip historical reasoning_content from older turns before starting a new user turn (DeepSeek multi-turn spec + saves tokens)
  const sanitized = messages.map((m) => {
    if (api === 'openai-completions' && m.role === 'assistant' && 'reasoning_content' in m) {
      const copy = { ...m }
      delete copy.reasoning_content
      return copy
    }
    return m
  })
  if (sanitized.length <= maxMessages) return sanitized

  const first = sanitized[0]!
  let start = Math.max(1, sanitized.length - (maxMessages - 1))
  if (api === 'anthropic-messages') {
    // Keep messages[0] (user) followed directly by an assistant message to preserve strict user/assistant alternation
    while (start < sanitized.length && sanitized[start]!.role !== 'assistant') start += 1
  } else {
    // Never start the retained suffix on an orphaned `role: "tool"` message
    while (start < sanitized.length && sanitized[start]!.role === 'tool') start += 1
  }
  return [first, ...sanitized.slice(start)]
}

export class DshInProcessDriver implements SwarmExecutionDriver {
  readonly backend = 'dsh-in-process' as const
  readonly displayName = 'DSH 进程内多厂商引擎 (ctx.llm + Coding Plans)'
  readonly category = 'in-process' as const
  readonly readOnlySupported = true
  readonly supportsResume = true

  private readonly getProviders: () => ConfiguredProvider[]
  private readonly secrets: SwarmSecretStore
  private readonly bridge: DshRuntimeHostBridge
  private readonly fetchFn: typeof fetch
  private readonly maxToolSteps: number
  private readonly chatHistory = new Map<
    string,
    { sessionId: string; api: 'anthropic-messages' | 'openai-completions'; messages: Array<Record<string, unknown>> }
  >()

  constructor(options: {
    getProviders: () => ConfiguredProvider[]
    secrets: SwarmSecretStore
    bridge?: DshRuntimeHostBridge
    fetchFn?: typeof fetch
    maxToolSteps?: number
  }) {
    this.getProviders = options.getProviders
    this.secrets = options.secrets
    this.bridge = options.bridge ?? {}
    this.fetchFn = options.fetchFn ?? fetch
    this.maxToolSteps = Math.max(2, options.maxToolSteps ?? 44)
  }

  async detect(): Promise<PilotDetectionStatus> {
    const models = await this.listModels()
    const enabledCount = this.getProviders().filter((p) => p.enabled).length
    return {
      backend: this.backend,
      displayName: this.displayName,
      category: 'in-process',
      installed: true,
      loggedIn: models.length > 0,
      binaryPath: 'in-process (DSH Host)',
      version: 'native',
      installHint: '内置于 DeepSeek Harness，零子进程开销，支持所有 llm-pi-ai 与自定义 Coding Plan。',
      loginHint: '在「接入与额度」标签页一键添加任意厂商 API Key / Coding Plan，或配置 DSH 默认模型。',
      readOnlySupported: true,
      supportsResume: true,
      quota: {
        state: models.length > 0 ? 'ok' : 'unknown',
        label: enabledCount > 0 ? `${enabledCount} 个 API 套餐已就绪` : 'DSH 原生引擎',
      },
      modelsCount: models.length,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    const out: SwarmModelOption[] = []
    const seen = new Set<string>()

    if (this.bridge.listLlmModels) {
      try {
        const hostModels = await this.bridge.listLlmModels()
        for (const m of hostModels) {
          const target = `${this.backend}::${m.providerId}::${m.modelId}`
          if (seen.has(target)) continue
          seen.add(target)
          out.push({
            target,
            backend: this.backend,
            providerId: m.providerId,
            providerLabel: m.providerLabel,
            modelId: m.modelId,
            modelLabel: m.modelLabel,
            efforts: m.efforts ?? [],
            readOnlySupported: true,
            profile: classifyModel({
              backend: this.backend,
              modelId: m.modelId,
              vision: m.vision,
              codingPlan: true,
              efforts: m.efforts,
            }),
            quota: { state: 'ok', label: 'DSH LLM' },
          })
        }
      } catch {
        // Host ctx.llm may not be ready in unit/standalone mode
      }
    }

    for (const p of this.getProviders()) {
      if (!p.enabled) continue
      const hasKey = Boolean(this.secrets.get(p.id, p.apiKeyEnv))
      for (const m of p.models) {
        const target = `${this.backend}::${p.id}::${m.id}`
        if (seen.has(target)) continue
        seen.add(target)
        out.push({
          target,
          backend: this.backend,
          providerId: p.id,
          providerLabel: p.displayName,
          modelId: m.id,
          modelLabel: m.name || m.id,
          efforts: m.efforts ?? [],
          readOnlySupported: true,
          profile: classifyModel({
            backend: this.backend,
            modelId: m.id,
            vision: m.vision,
            codingPlan: p.codingPlan,
            efforts: m.efforts,
          }),
          quota: hasKey ? p.quota : { state: 'unknown', label: '待填 API Key' },
        })
      }
    }

    return out
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const t0 = Date.now()
    req.onEvent?.({ kind: 'status', title: 'DSH In-Process', text: `执行模型 ${req.providerId}/${req.modelId}` })

    // Prefer native DSH continuable subagent when attached to a live DSH session AND provider isn't SwarmStore-only
    const configuredLocal = this.getProviders().find((p) => p.id === req.providerId && p.enabled)
    if (this.bridge.runInProcessSubagent && req.parentSessionId && !configuredLocal) {
      try {
        return await this.bridge.runInProcessSubagent({
          swarmId: req.swarmId,
          memberName: req.memberName,
          parentSessionId: req.parentSessionId,
          childSessionId: req.sessionId,
          providerId: req.providerId,
          modelId: req.modelId,
          effort: req.effort,
          cwd: req.cwd,
          readOnly: req.capability === 'readOnly',
          prompt: req.prompt,
          onEvent: req.onEvent,
        })
      } catch (err) {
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

    // Direct API execution for configured Coding Plan / OpenAI / Anthropic provider
    const provider = configuredLocal
    const apiKey = req.providerOverride?.apiKey ?? (provider ? this.secrets.get(provider.id, provider.apiKeyEnv) : null)
    const baseUrl = req.providerOverride?.baseUrl ?? provider?.baseUrl
    const api = req.providerOverride?.api ?? provider?.api ?? 'openai-completions'

    if (!baseUrl || !apiKey) {
      return {
        ok: false,
        sessionId: req.sessionId ?? `inproc-${randomUUID().slice(0, 8)}`,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: Math.max(1, Date.now() - t0),
        error: `Provider "${req.providerId}" 尚未配置有效 API Key 或 Base URL。`,
      }
    }

    try {
      return await this.callDirectApiLoop(api, baseUrl, apiKey, req, t0)
    } catch (err) {
      return {
        ok: false,
        sessionId: req.sessionId ?? `inproc-${randomUUID().slice(0, 8)}`,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: Math.max(1, Date.now() - t0),
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private async callDirectApiLoop(
    api: 'openai-completions' | 'openai-responses' | 'anthropic-messages',
    baseUrl: string,
    apiKey: string,
    req: DriverTurnRequest,
    t0: number,
  ): Promise<DriverTurnResult> {
    const cleanBase = baseUrl.replace(/\/+$/, '')
    const sessionId = req.sessionId ?? `inproc-${randomUUID().slice(0, 8)}`
    const memberKey = `${req.swarmId}:${req.memberName}`
    const enableTools = Boolean(req.executeSwarmTool) && api !== 'openai-responses'
    const toolSchemas = enableTools ? buildAgentToolSchemas(req.capability === 'readOnly', Boolean(req.executeSwarmTool)) : []
    const maxSteps = enableTools ? this.maxToolSteps : 1
    const nudgeStep = maxSteps >= 12 ? maxSteps - 6 : -1
    const useLiveTimeout = this.fetchFn === fetch
    const fetchWithTransientRetry = async (url: string, init: RequestInit): Promise<Response> => {
      try {
        return await this.fetchFn(url, init)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (useLiveTimeout && /fetch failed|ECONNRESET|socket|other side closed/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 1500))
          return await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(180_000) })
        }
        throw e
      }
    }

    let totalInputTokens = 0
    let totalOutputTokens = 0
    let totalCacheReadTokens = 0
    const finalOutputs: string[] = []
    let truncatedByStepLimit = false

    const isEventStream = (resp: Response): boolean => {
      const ct = (resp.headers?.get?.('content-type') ?? '').toLowerCase()
      return ct.includes('text/event-stream')
    }

    // ---- 1. Anthropic Messages API (Multi-Turn Streaming CoT + Tool Loop!) ----
    if (api === 'anthropic-messages') {
      const prev = this.chatHistory.get(memberKey)
      const messages: Array<Record<string, unknown>> =
        prev && prev.sessionId === sessionId && prev.api === 'anthropic-messages'
          ? trimRollingMessages('anthropic-messages', prev.messages)
          : []
      if (messages.length > 0 && messages[messages.length - 1]!.role === 'user') {
        messages.push({ role: 'assistant', content: [{ type: 'text', text: '(上一轮工具调用已完成)' }] })
      }
      messages.push({ role: 'user', content: req.prompt })
      const anthropicTools = toolSchemas.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }))
      let anthropicMaxTokens = 32768
      let lengthRetries = 0

      for (let step = 0; step < maxSteps; step += 1) {
        const turnTag = `${randomUUID().slice(0, 5)}-s${step}`
        let thoughtStreamId: string | null = null
        let thoughtStartAt = 0
        let assistantStreamId: string | null = null
        let assistantStartAt = 0
        let stopReason: string | null = null
        const stepTextChunks: string[] = []
        const completedTools: Array<{ id: string; name: string; input: Record<string, unknown>; rawInput: string }> = []

        const closeThought = () => {
          if (!thoughtStreamId) return
          req.onEvent?.({
            kind: 'thought',
            title: '深度思考 (Chain of Thought)',
            text: '',
            delta: true,
            streamId: thoughtStreamId,
            status: 'done',
            durationMs: Math.max(1, Date.now() - thoughtStartAt),
          })
          thoughtStreamId = null
        }

        const emitThoughtDelta = (text: string) => {
          if (!text) return
          if (!thoughtStreamId) {
            thoughtStreamId = `cot-${turnTag}-${Date.now()}`
            thoughtStartAt = Date.now()
          }
          req.onEvent?.({
            kind: 'thought',
            title: '深度思考 (Chain of Thought)',
            text,
            delta: true,
            streamId: thoughtStreamId,
            status: 'streaming',
          })
        }

        const emitAssistantDelta = (text: string) => {
          if (!text) return
          closeThought()
          if (!assistantStreamId) {
            assistantStreamId = `out-${turnTag}-${Date.now()}`
            assistantStartAt = Date.now()
          }
          stepTextChunks.push(text)
          req.onEvent?.({
            kind: 'assistant',
            title: req.modelId,
            text,
            delta: true,
            streamId: assistantStreamId,
            status: 'streaming',
          })
        }

        const closeAll = () => {
          closeThought()
          if (assistantStreamId) {
            req.onEvent?.({
              kind: 'assistant',
              title: req.modelId,
              text: '',
              delta: true,
              streamId: assistantStreamId,
              status: 'done',
              durationMs: Math.max(1, Date.now() - assistantStartAt),
            })
            assistantStreamId = null
          }
        }

        const buildAnthropicBody = (maxTok: number) => {
          const obj: Record<string, unknown> = {
            model: req.modelId,
            max_tokens: maxTok,
            stream: true,
            messages,
          }
          if (anthropicTools.length > 0) obj.tools = anthropicTools
          return obj
        }

        let resp = await fetchWithTransientRetry(`${cleanBase.replace(/\/v1$/, '')}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(buildAnthropicBody(anthropicMaxTokens)),
          ...(useLiveTimeout ? { signal: AbortSignal.timeout(180_000) } : {}),
        })
        if (resp.status === 400 && anthropicMaxTokens > 16384) {
          anthropicMaxTokens = 16384
          resp = await this.fetchFn(`${cleanBase.replace(/\/v1$/, '')}/v1/messages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream, application/json',
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(buildAnthropicBody(anthropicMaxTokens)),
            ...(useLiveTimeout ? { signal: AbortSignal.timeout(180_000) } : {}),
          })
        }
        if (!resp.ok) throw new Error(`Anthropic API HTTP ${resp.status}: ${await resp.text()}`)

        if (isEventStream(resp) && resp.body) {
          const toolBlocks = new Map<number, { id: string; name: string; input: string }>()
          await readSseLines(resp.body, (evType, raw) => {
            if (!raw || raw === '[DONE]') return
            try {
              const ev = JSON.parse(raw) as {
                type?: string
                index?: number
                message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number } }
                usage?: { output_tokens?: number }
                content_block?: { type?: string; id?: string; name?: string; thinking?: string; text?: string }
                delta?: { type?: string; thinking?: string; text?: string; partial_json?: string; stop_reason?: string }
              }
              const t = ev.type ?? evType
              if (t === 'message_start' && ev.message?.usage) {
                totalInputTokens += ev.message.usage.input_tokens ?? 0
                totalCacheReadTokens += ev.message.usage.cache_read_input_tokens ?? 0
              } else if (t === 'message_delta') {
                if (ev.usage) totalOutputTokens += ev.usage.output_tokens ?? 0
                if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason
              } else if (t === 'content_block_start' && ev.content_block) {
                if (ev.content_block.type === 'thinking' && ev.content_block.thinking) {
                  emitThoughtDelta(ev.content_block.thinking)
                } else if (ev.content_block.type === 'text' && ev.content_block.text) {
                  emitAssistantDelta(ev.content_block.text)
                } else if (ev.content_block.type === 'tool_use' && typeof ev.index === 'number') {
                  closeThought()
                  toolBlocks.set(ev.index, {
                    id: ev.content_block.id || `tool-${turnTag}-${ev.index}`,
                    name: ev.content_block.name || 'tool',
                    input: '',
                  })
                }
              } else if (t === 'content_block_delta' && ev.delta) {
                if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
                  emitThoughtDelta(ev.delta.thinking)
                } else if (ev.delta.type === 'text_delta' && ev.delta.text) {
                  emitAssistantDelta(ev.delta.text)
                } else if (ev.delta.type === 'input_json_delta' && typeof ev.index === 'number' && ev.delta.partial_json) {
                  const tb = toolBlocks.get(ev.index)
                  if (tb) tb.input += ev.delta.partial_json
                }
              } else if (t === 'content_block_stop' && typeof ev.index === 'number') {
                const tb = toolBlocks.get(ev.index)
                if (tb) {
                  let parsed: Record<string, unknown> = {}
                  try {
                    parsed = tb.input ? (JSON.parse(tb.input) as Record<string, unknown>) : {}
                  } catch {
                    parsed = {}
                  }
                  completedTools.push({ id: tb.id, name: tb.name, input: parsed, rawInput: tb.input || '{}' })
                  req.onEvent?.({
                    kind: 'tool_call',
                    title: tb.name,
                    text: (tb.input || '{}').slice(0, 1200),
                    toolCallId: tb.id,
                    status: enableTools ? 'streaming' : 'done',
                  })
                  toolBlocks.delete(ev.index)
                }
              }
            } catch {
              // Ignore malformed SSE event
            }
          })
          closeAll()
        } else {
          const data = (await resp.json()) as {
            content?: Array<{ type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown }>
            usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
          }
          totalInputTokens += data.usage?.input_tokens ?? 0
          totalOutputTokens += data.usage?.output_tokens ?? 0
          totalCacheReadTokens += data.usage?.cache_read_input_tokens ?? 0
          for (const b of data.content ?? []) {
            if (b.type === 'thinking' && b.thinking) emitThoughtDelta(b.thinking)
            else if (b.type === 'tool_use' && b.name) {
              closeThought()
              const rawIn = JSON.stringify(b.input ?? {})
              completedTools.push({
                id: b.id || `tool-${turnTag}`,
                name: b.name,
                input: (b.input as Record<string, unknown>) ?? {},
                rawInput: rawIn,
              })
              req.onEvent?.({
                kind: 'tool_call',
                title: b.name,
                text: rawIn.slice(0, 1200),
                toolCallId: b.id ?? null,
                status: enableTools ? 'streaming' : 'done',
              })
            } else if (b.text) {
              emitAssistantDelta(b.text)
            }
          }
          closeAll()
        }

        const stepText = stepTextChunks.join('').trim()
        if (stepText) finalOutputs.push(stepText)
        if (enableTools && completedTools.length === 0 && !stepText && stopReason === 'max_tokens' && lengthRetries < 2) {
          lengthRetries += 1
          messages.push({ role: 'assistant', content: [{ type: 'text', text: '(思考过长被 max_tokens 截断)' }] })
          messages.push({
            role: 'user',
            content:
              '[系统提醒] 上一步思考过长触发 max_tokens 截断、未能发出工具调用。请大幅精简思考，立刻调用 edit_file 分块修改目标文件（避免在思考中逐行草拟整份代码），完成验证后 board_post 并 swarm_park！',
          })
          continue
        }
        if (!enableTools || completedTools.length === 0) {
          if (stepText) messages.push({ role: 'assistant', content: [{ type: 'text', text: stepText }] })
          break
        }

        // Execute tools locally and continue Anthropic conversation
        const assistantBlocks: Array<Record<string, unknown>> = []
        if (stepText) assistantBlocks.push({ type: 'text', text: stepText })
        for (const tc of completedTools) {
          assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
        }
        messages.push({ role: 'assistant', content: assistantBlocks })

        const toolResults: Array<Record<string, unknown>> = []
        let parked = false
        for (const tc of completedTools) {
          const toolT0 = Date.now()
          const result = await executeLocalAgentTool(req, tc.name, tc.input)
          if (tc.name === 'swarm_park') parked = true
          req.onEvent?.({
            kind: 'tool_result',
            title: tc.name,
            text: result.output.slice(0, 2400),
            toolCallId: tc.id,
            status: result.ok ? 'done' : 'error',
            durationMs: Math.max(1, Date.now() - toolT0),
          })
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tc.id,
            content: result.output,
            ...(result.ok ? {} : { is_error: true }),
          })
        }
        if (!parked && step === nudgeStep) {
          toolResults.push({
            type: 'text',
            text: '[Swarm 步数提醒] 本轮剩余工具步数不多，请立刻停止纯探索，立即执行派发小队/修改目标文件/验证命令，并调用 board_post 与 swarm_park！',
          })
        }
        messages.push({ role: 'user', content: toolResults })
        if (parked) break
        if (step === maxSteps - 1) truncatedByStepLimit = true
      }

      this.chatHistory.set(memberKey, {
        sessionId,
        api: 'anthropic-messages',
        messages: trimRollingMessages('anthropic-messages', messages),
      })

      return {
        ok: true,
        sessionId,
        output: finalOutputs.join('\n\n').trim(),
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cacheReadTokens: totalCacheReadTokens,
        durationMs: Math.max(1, Date.now() - t0),
        truncatedByStepLimit,
      }
    }

    // ---- 2. OpenAI Responses & OpenAI-Compatible Chat Completions (Multi-Turn Streaming CoT + Tool Loop!) ----
    const endpoint = api === 'openai-responses' ? `${cleanBase}/responses` : `${cleanBase}/chat/completions`
    const oaiTools = toolSchemas.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }))
    const prevOai = this.chatHistory.get(memberKey)
    const messages: Array<Record<string, unknown>> =
      api === 'openai-completions' && prevOai && prevOai.sessionId === sessionId && prevOai.api === 'openai-completions'
        ? [...trimRollingMessages('openai-completions', prevOai.messages), { role: 'user', content: req.prompt }]
        : [{ role: 'user', content: req.prompt }]
    let allowToolsParam = oaiTools.length > 0

    for (let step = 0; step < maxSteps; step += 1) {
      const turnTag = `${randomUUID().slice(0, 5)}-s${step}`
      let thoughtStreamId: string | null = null
      let thoughtStartAt = 0
      let assistantStreamId: string | null = null
      let assistantStartAt = 0
      const stepTextChunks: string[] = []
      const stepThoughtChunks: string[] = []
      const toolCalls = new Map<number, { id: string; name: string; args: string }>()

      const closeThought = () => {
        if (!thoughtStreamId) return
        req.onEvent?.({
          kind: 'thought',
          title: '深度思考 (Chain of Thought)',
          text: '',
          delta: true,
          streamId: thoughtStreamId,
          status: 'done',
          durationMs: Math.max(1, Date.now() - thoughtStartAt),
        })
        thoughtStreamId = null
      }

      const emitThoughtDelta = (text: string) => {
        if (!text) return
        stepThoughtChunks.push(text)
        if (!thoughtStreamId) {
          thoughtStreamId = `cot-${turnTag}-${Date.now()}`
          thoughtStartAt = Date.now()
        }
        req.onEvent?.({
          kind: 'thought',
          title: '深度思考 (Chain of Thought)',
          text,
          delta: true,
          streamId: thoughtStreamId,
          status: 'streaming',
        })
      }

      const emitAssistantDelta = (text: string) => {
        if (!text) return
        closeThought()
        if (!assistantStreamId) {
          assistantStreamId = `out-${turnTag}-${Date.now()}`
          assistantStartAt = Date.now()
        }
        stepTextChunks.push(text)
        req.onEvent?.({
          kind: 'assistant',
          title: req.modelId,
          text,
          delta: true,
          streamId: assistantStreamId,
          status: 'streaming',
        })
      }

      const closeAll = () => {
        closeThought()
        if (assistantStreamId) {
          req.onEvent?.({
            kind: 'assistant',
            title: req.modelId,
            text: '',
            delta: true,
            streamId: assistantStreamId,
            status: 'done',
            durationMs: Math.max(1, Date.now() - assistantStartAt),
          })
          assistantStreamId = null
        }
      }

      const buildPayload = (withTools: boolean): Record<string, unknown> =>
        api === 'openai-responses'
          ? { model: req.modelId, input: req.prompt, stream: true }
          : {
              model: req.modelId,
              messages,
              stream: true,
              stream_options: { include_usage: true },
              ...(withTools ? { tools: oaiTools, tool_choice: 'auto' } : {}),
            }

      let resp = await fetchWithTransientRetry(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(buildPayload(allowToolsParam)),
        ...(useLiveTimeout ? { signal: AbortSignal.timeout(150_000) } : {}),
      })

      // Graceful downgrade if an OpenAI-compatible gateway rejects `tools` or `stream_options`
      if (resp.status === 400 && allowToolsParam) {
        allowToolsParam = false
        resp = await this.fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ model: req.modelId, messages, stream: true }),
          ...(useLiveTimeout ? { signal: AbortSignal.timeout(150_000) } : {}),
        })
      }

      if (!resp.ok) throw new Error(`LLM API HTTP ${resp.status}: ${await resp.text()}`)

      if (isEventStream(resp) && resp.body) {
        const splitter = new ThinkTagStreamSplitter()
        let stepInputTokens = 0
        let stepOutputTokens = 0
        let stepCacheReadTokens = 0
        const emitSplit = (kind: 'thought' | 'assistant', text: string) => {
          if (kind === 'thought') emitThoughtDelta(text)
          else emitAssistantDelta(text)
        }

        await readSseLines(resp.body, (evType, raw) => {
          if (!raw || raw === '[DONE]') return
          try {
            const ev = JSON.parse(raw) as {
              type?: string
              delta?: string
              response?: { usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } } }
              choices?: Array<{
                delta?: {
                  content?: string | null
                  reasoning_content?: string | null
                  reasoning?: string | null
                  thinking?: string | null
                  tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>
                }
              }>
              usage?: {
                prompt_tokens?: number
                completion_tokens?: number
                input_tokens?: number
                output_tokens?: number
                prompt_tokens_details?: { cached_tokens?: number }
              }
            }

            const t = ev.type ?? evType
            if (t === 'response.reasoning_summary_text.delta' || t === 'response.reasoning_text.delta') {
              if (typeof ev.delta === 'string') emitThoughtDelta(ev.delta)
              return
            }
            if (t === 'response.output_text.delta') {
              if (typeof ev.delta === 'string') emitAssistantDelta(ev.delta)
              return
            }
            if (t === 'response.completed' && ev.response?.usage) {
              stepInputTokens = Math.max(stepInputTokens, ev.response.usage.input_tokens ?? 0)
              stepOutputTokens = Math.max(stepOutputTokens, ev.response.usage.output_tokens ?? 0)
              stepCacheReadTokens = Math.max(stepCacheReadTokens, ev.response.usage.input_tokens_details?.cached_tokens ?? 0)
              return
            }

            const delta = ev.choices?.[0]?.delta
            if (delta) {
              const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking
              if (reasoning) emitThoughtDelta(reasoning)
              if (delta.content) splitter.push(delta.content, emitSplit)
              for (const tc of delta.tool_calls ?? []) {
                const idx = tc.index ?? 0
                const cur = toolCalls.get(idx) ?? { id: tc.id || `tc-${turnTag}-${idx}`, name: '', args: '' }
                if (tc.id) cur.id = tc.id
                if (tc.function?.name) cur.name += tc.function.name
                if (tc.function?.arguments) cur.args += tc.function.arguments
                toolCalls.set(idx, cur)
              }
            }
            if (ev.usage) {
              // Providers may emit cumulative usage on every SSE chunk; take per-step max and add once at stream end.
              stepInputTokens = Math.max(stepInputTokens, ev.usage.prompt_tokens ?? ev.usage.input_tokens ?? 0)
              stepOutputTokens = Math.max(stepOutputTokens, ev.usage.completion_tokens ?? ev.usage.output_tokens ?? 0)
              stepCacheReadTokens = Math.max(stepCacheReadTokens, ev.usage.prompt_tokens_details?.cached_tokens ?? 0)
            }
          } catch {
            // Ignore malformed chunk
          }
        })

        totalInputTokens += stepInputTokens
        totalOutputTokens += stepOutputTokens
        totalCacheReadTokens += stepCacheReadTokens
        splitter.flush(emitSplit)
        closeAll()
      } else {
        const data = (await resp.json()) as {
          output_text?: string
          choices?: Array<{
            message?: {
              content?: string
              reasoning_content?: string
              reasoning?: string
              tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
            }
          }>
          usage?: {
            prompt_tokens?: number
            completion_tokens?: number
            input_tokens?: number
            output_tokens?: number
            prompt_tokens_details?: { cached_tokens?: number }
          }
        }
        const msg = data.choices?.[0]?.message
        const reasoning = msg?.reasoning_content ?? msg?.reasoning
        if (reasoning) emitThoughtDelta(reasoning)

        const rawContent = (data.output_text ?? msg?.content ?? '').trim()
        if (rawContent) {
          const splitter = new ThinkTagStreamSplitter()
          splitter.push(rawContent, (k, txt) => (k === 'thought' ? emitThoughtDelta(txt) : emitAssistantDelta(txt)))
          splitter.flush((k, txt) => (k === 'thought' ? emitThoughtDelta(txt) : emitAssistantDelta(txt)))
        }
        ;(msg?.tool_calls ?? []).forEach((tc, idx) => {
          toolCalls.set(idx, {
            id: tc.id || `tc-${turnTag}-${idx}`,
            name: tc.function?.name || 'tool',
            args: tc.function?.arguments || '{}',
          })
        })
        totalInputTokens += data.usage?.prompt_tokens ?? data.usage?.input_tokens ?? 0
        totalOutputTokens += data.usage?.completion_tokens ?? data.usage?.output_tokens ?? 0
        totalCacheReadTokens += data.usage?.prompt_tokens_details?.cached_tokens ?? 0
        closeAll()
      }

      const stepText = stepTextChunks.join('').trim()
      if (stepText) finalOutputs.push(stepText)

      const orderedTools = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc)
      for (const tc of orderedTools) {
        req.onEvent?.({
          kind: 'tool_call',
          title: tc.name || 'tool_call',
          text: (tc.args || '{}').slice(0, 1200),
          toolCallId: tc.id,
          status: enableTools ? 'streaming' : 'done',
        })
      }

      if (!enableTools || orderedTools.length === 0) {
        if (stepText) messages.push({ role: 'assistant', content: stepText })
        break
      }

      // Append assistant message with tool_calls (preserving reasoning_content for DeepSeek R1/V4 multi-turn!)
      const assistantMsg: Record<string, unknown> = {
        role: 'assistant',
        content: stepText || null,
        tool_calls: orderedTools.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.args || '{}' },
        })),
      }
      if (stepThoughtChunks.length > 0) {
        assistantMsg.reasoning_content = stepThoughtChunks.join('')
      }
      messages.push(assistantMsg)

      let parked = false
      for (const tc of orderedTools) {
        const toolT0 = Date.now()
        let parsedArgs: Record<string, unknown> = {}
        let parseError: string | null = null
        if (tc.args) {
          try {
            parsedArgs = JSON.parse(tc.args) as Record<string, unknown>
          } catch (e) {
            parseError = `Invalid JSON arguments for ${tc.name}: ${e instanceof Error ? e.message : String(e)}`
          }
        }
        const result = parseError
          ? { ok: false, output: parseError }
          : await executeLocalAgentTool(req, tc.name, parsedArgs)
        if (tc.name === 'swarm_park') parked = true
        req.onEvent?.({
          kind: 'tool_result',
          title: tc.name,
          text: result.output.slice(0, 2400),
          toolCallId: tc.id,
          status: result.ok ? 'done' : 'error',
          durationMs: Math.max(1, Date.now() - toolT0),
        })
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: result.output,
        })
      }
      if (!parked && step === nudgeStep) {
        messages.push({
          role: 'user',
          content:
            '[Swarm 步数提醒] 本轮剩余工具步数不多，请立刻停止纯探索，立即执行派发小队/修改目标文件/验证命令，并调用 board_post 与 swarm_park！',
        })
      }
      if (parked) break
      if (step === maxSteps - 1) truncatedByStepLimit = true
    }

    if (api === 'openai-completions') {
      this.chatHistory.set(memberKey, {
        sessionId,
        api: 'openai-completions',
        messages: trimRollingMessages('openai-completions', messages),
      })
    }

    return {
      ok: true,
      sessionId,
      output: finalOutputs.join('\n\n').trim(),
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      durationMs: Math.max(1, Date.now() - t0),
      truncatedByStepLimit,
    }
  }

  async hibernate(): Promise<void> {
    // In-process continuable agents hold 0 OS subprocesses; nothing to evict!
  }

  async stop(swarmId: string, memberName: string): Promise<void> {
    this.chatHistory.delete(`${swarmId}:${memberName}`)
  }

  activeSubprocessCount(): number {
    return 0
  }
}
