/**
 * Track 2 External Coding Pilot Driver: ZCode (`zcode-executor` / `zcode` CLI).
 *
 * Capabilities:
 *  - Auto-detects `zcode-executor` (preferred structured bridge) or `zcode` CLI on PATH
 *  - Discovers available models dynamically via `zcode-executor models --json` (strictly read-only, zero key leaks)
 *  - Executes durable isolated turns inside member Git worktrees via `zcode-executor new` + `send --wait --stream --json`
 *    (or `zcode -p --cwd --no-color`), streaming live Chain-of-Thought, tool calls, tool results, and text output!
 *  - Supports durable session resume (`x_...`) and clean cancellation on hibernate/stop.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import readline from 'node:readline'
import type { PilotDetectionStatus, SwarmModelOption } from '../../shared/types.ts'
import { enrichQuota } from '../quota-probes.ts'
import { classifyModel } from '../router.ts'
import { resolveExecutableOnPath } from './external-pilots.ts'
import type { DriverTurnRequest, DriverTurnResult, SwarmExecutionDriver } from './types.ts'

const execFileAsync = promisify(execFile)

/**
 * On Windows, npm-installed CLIs are `.cmd` shims invoking `node "%dp0%\node_modules\...\cli.js"`.
 * Resolving the underlying `.js` entry avoids `cmd.exe`'s 8191-char limit and metacharacter mangling.
 */
function resolveWindowsNodeShim(bin: string): string | null {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return null
  try {
    const content = readFileSync(bin, 'utf8')
    const match = content.match(/"%dp0%\\([^"]+\.(?:m?js|cjs))"/i)
    if (!match?.[1]) return null
    const resolved = path.join(path.dirname(bin), match[1])
    return existsSync(resolved) ? resolved : null
  } catch {
    return null
  }
}

function runExec(bin: string, args: string[], timeout = 10_000): Promise<{ stdout: string; stderr: string }> {
  const nodeShim = resolveWindowsNodeShim(bin)
  if (nodeShim) {
    return execFileAsync(process.execPath, [nodeShim, ...args], { timeout, windowsHide: true })
  }
  const isCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
  if (isCmd) {
    return execFileAsync('cmd.exe', ['/d', '/s', '/c', bin, ...args], { timeout, windowsHide: true })
  }
  return execFileAsync(bin, args, { timeout, windowsHide: true })
}

function spawnCompat(
  bin: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): ChildProcessWithoutNullStreams {
  const nodeShim = resolveWindowsNodeShim(bin)
  if (nodeShim) {
    return spawn(process.execPath, [nodeShim, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }
  const isCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
  if (isCmd) {
    return spawn('cmd.exe', ['/d', '/s', '/c', bin, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }
  return spawn(bin, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

const VALID_ZCODE_EFFORTS = new Set(['low', 'medium', 'high', 'max'])

function sanitizeZCodeEfforts(raw?: readonly string[] | null): string[] {
  if (!Array.isArray(raw)) return []
  return raw.map((x) => String(x).toLowerCase()).filter((x) => VALID_ZCODE_EFFORTS.has(x))
}

/**
 * Strip minified vendor bundle code dumps from zcode stderr so errors remain concise
 * and never falsely match quota/rate-limit regexes on unrelated source code tokens.
 */
function extractCleanZCodeError(rawStderr: string): string {
  const lines = rawStderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const explicitErr = lines.find((l) => /^Error:\s+/i.test(l) && l.length <= 400)
  if (explicitErr) return explicitErr
  const clean = lines.filter(
    (l) =>
      l.length <= 280 &&
      !/^ZCode Built-in skipped/i.test(l) &&
      !/\\vendor\\zcode\.cjs/i.test(l) &&
      !/^\s*at\s+/.test(l) &&
      !/^(?:error:\s*)?[\{\}\[\],]+$/i.test(l),
  )
  return clean.slice(0, 4).join(' | ').slice(0, 400)
}

interface ParsedZCodeJsonOutput {
  sessionId?: string
  response?: string
  reply?: string
  text?: string
  error?: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    prompt_tokens?: number
    completion_tokens?: number
  }
}

function parseZCodeJsonStdout(raw: string): ParsedZCodeJsonOutput | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as ParsedZCodeJsonOutput
  } catch {
    // Some versions print diagnostic lines before the final JSON object; scan backwards for a JSON object.
    const lines = trimmed.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines.slice(i).join('\n').trim()
      if (!candidate.startsWith('{')) continue
      try {
        return JSON.parse(candidate) as ParsedZCodeJsonOutput
      } catch {
        // Keep scanning
      }
    }
    return null
  }
}

export class ZCodeDriver implements SwarmExecutionDriver {
  readonly backend = 'zcode' as const
  readonly displayName = 'ZCode CLI (GLM Coding Harness)'
  readonly category = 'cli' as const
  readonly readOnlySupported = true
  readonly supportsResume = true

  private readonly active = new Map<string, ChildProcessWithoutNullStreams>()
  private cachedActiveProvider: { providerId: string | null; at: number } = { providerId: null, at: 0 }

  private findExecutor(): string | null {
    return resolveExecutableOnPath(['zcode-executor'])
  }

  private findCli(): string | null {
    return resolveExecutableOnPath(['zcode'])
  }

  private async discoverActiveProviderId(execBin: string | null): Promise<string | null> {
    if (!execBin) return null
    if (Date.now() - this.cachedActiveProvider.at < 60_000) {
      return this.cachedActiveProvider.providerId
    }
    try {
      const { stdout } = await runExec(execBin, ['models', '--json'], 6_000)
      const parsed = JSON.parse(stdout) as {
        selectedProvider?: string
        providers?: Array<{ providerId?: string; selected?: boolean }>
      }
      const activeProv =
        parsed.providers?.find((p) => p.selected || p.providerId === parsed.selectedProvider) ?? parsed.providers?.[0]
      const providerId = activeProv?.providerId ?? null
      this.cachedActiveProvider = { providerId, at: Date.now() }
      return providerId
    } catch {
      return this.cachedActiveProvider.providerId
    }
  }

  async detect(): Promise<PilotDetectionStatus> {
    const execBin = this.findExecutor()
    const cliBin = this.findCli()
    const bin = cliBin ?? execBin
    let version: string | null = null
    if (cliBin) {
      try {
        const { stdout } = await runExec(cliBin, ['--version'], 4_000)
        version = stdout.trim().split(/\r?\n/)[0]?.slice(0, 48) || null
      } catch {
        // Ignore version probe errors
      }
    }
    const models = bin ? await this.listModels() : []
    return {
      backend: this.backend,
      displayName: this.displayName,
      category: 'cli',
      installed: Boolean(bin),
      loggedIn: Boolean(bin && models.length > 0),
      binaryPath: bin,
      version: version ?? (execBin ? 'zcode-executor' : null),
      installHint: '安装 ZCode 客户端与 CLI（或将 zcode / zcode-executor 加入 PATH）。',
      loginHint: '打开 ZCode 完成登录或配置本地模型供应商，即可参与多厂商蜂群协作。',
      readOnlySupported: true,
      supportsResume: true,
      quota: enrichQuota({
        state: bin ? 'ok' : 'unknown',
        label: bin ? (cliBin ? 'ZCode CLI 就绪' : 'ZCode Bridge 就绪') : '未安装',
      }),
      modelsCount: models.length,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    const execBin = this.findExecutor()
    const cliBin = this.findCli()
    if (!execBin && !cliBin) return []

    const discovered: Array<{ providerId: string; id: string; label: string; efforts: string[] }> = []
    if (execBin) {
      try {
        const { stdout } = await runExec(execBin, ['models', '--json'], 6_000)
        const parsed = JSON.parse(stdout) as {
          selectedProvider?: string
          providers?: Array<{
            providerId?: string
            selected?: boolean
            models?: Array<{ modelId?: string; label?: string; thoughtLevels?: string[]; disabledReason?: string | null }>
          }>
        }
        const activeProv =
          parsed.providers?.find((p) => p.selected || p.providerId === parsed.selectedProvider) ?? parsed.providers?.[0]
        const dynamicProviderId = activeProv?.providerId || parsed.selectedProvider || 'zcode'
        this.cachedActiveProvider = { providerId: dynamicProviderId, at: Date.now() }
        for (const m of activeProv?.models ?? []) {
          if (!m.modelId || m.disabledReason) continue
          discovered.push({
            providerId: dynamicProviderId,
            id: m.modelId,
            label: `${m.label || m.modelId} (ZCode)`,
            efforts: sanitizeZCodeEfforts(m.thoughtLevels),
          })
          if (discovered.length >= 30) break
        }
      } catch {
        // Fall back to standard ZCode GLM coding models
      }
    }

    const defs =
      discovered.length > 0
        ? discovered
        : [
            { providerId: 'zcode', id: 'glm-coding-strong', label: 'ZCode Strong (GLM)', efforts: ['low', 'high', 'max'] },
            { providerId: 'zcode', id: 'glm-coding-fast', label: 'ZCode Fast (GLM)', efforts: ['low', 'high'] },
          ]

    return defs.map((m) => ({
      target: `${this.backend}::${m.providerId}::${m.id}`,
      backend: this.backend,
      providerId: m.providerId,
      providerLabel: 'ZCode Harness',
      modelId: m.id,
      modelLabel: m.label,
      efforts: m.efforts,
      readOnlySupported: true,
      profile: classifyModel({
        backend: this.backend,
        modelId: m.id,
        vision: false,
        codingPlan: true,
        efforts: m.efforts,
      }),
      quota: { state: 'ok', label: 'ZCode' },
    }))
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const t0 = Date.now()
    const execBin = this.findExecutor()
    const cliBin = this.findCli()
    if (!execBin && !cliBin) {
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: 1,
        error: '未检测到 zcode 或 zcode-executor CLI。',
      }
    }

    const key = `${req.swarmId}:${req.memberName}`

    // Preferred path: official `zcode -p --cwd <worktree> --model <provider>/<model> --json`
    // Works in any isolated Git worktree without `zcode-executor`'s fixed cwd whitelist!
    if (cliBin) {
      let modelSpec = req.modelId
      if (!modelSpec.includes('/')) {
        const provider =
          req.providerId && req.providerId !== 'zcode'
            ? req.providerId
            : await this.discoverActiveProviderId(execBin)
        if (provider && provider !== 'zcode') {
          modelSpec = `${provider}/${req.modelId}`
        }
      }

      const readOnly = req.capability === 'readOnly'
      const fullPrompt = readOnly
        ? `[READ-ONLY AUDIT MODE: DO NOT edit, write, or delete any files]\n\n${req.prompt}`
        : req.prompt

      let tempPromptFile: string | null = null
      let promptArg = fullPrompt
      // For very large prompts (>12KB), attach as a temp markdown file so CreateProcess arg limits are never hit.
      if (fullPrompt.length > 12_000) {
        tempPromptFile = path.join(
          os.tmpdir(),
          `dsh-zcode-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`,
        )
        writeFileSync(tempPromptFile, fullPrompt, 'utf8')
        promptArg = 'Read and execute the full task instructions in the attached markdown file directly in the current working directory.'
      }

      const args = [
        '-p',
        promptArg,
        '--cwd',
        req.cwd,
        '--model',
        modelSpec,
        '--mode',
        readOnly ? 'guarded' : 'yolo',
        '--json',
        '--no-color',
      ]
      if (tempPromptFile) args.push('--attach', tempPromptFile)
      if (readOnly) args.push('--disallowed-tools', 'Edit Write Bash')
      const cleanEffort = req.effort ? req.effort.toLowerCase() : null
      if (cleanEffort && VALID_ZCODE_EFFORTS.has(cleanEffort)) args.push('--effort', cleanEffort)
      if (req.sessionId && /^sess_/i.test(req.sessionId)) args.push('--resume', req.sessionId)

      req.onEvent?.({
        kind: 'status',
        title: 'ZCode CLI',
        text: `启动 ZCode 执行回合 (${modelSpec} · ${readOnly ? '只读审计' : '开发模式'})`,
      })

      return new Promise<DriverTurnResult>((resolve) => {
        const proc = spawnCompat(cliBin, args, { cwd: req.cwd })
        this.active.set(key, proc)
        proc.stdin.end()

        const outChunks: string[] = []
        const errChunks: string[] = []
        proc.stdout.on('data', (d) => {
          outChunks.push(String(d))
        })
        proc.stderr.on('data', (d) => {
          const s = String(d)
          errChunks.push(s)
          const cleaned = extractCleanZCodeError(s)
          if (cleaned && !/^\[?warn/i.test(cleaned)) {
            req.onEvent?.({ kind: 'stderr', title: 'ZCode', text: cleaned.slice(0, 400) })
          }
        })

        const cleanupTemp = () => {
          if (tempPromptFile) {
            try {
              unlinkSync(tempPromptFile)
            } catch {
              // Ignore cleanup errors
            }
            tempPromptFile = null
          }
        }

        proc.on('error', (err) => {
          this.active.delete(key)
          cleanupTemp()
          resolve({
            ok: false,
            sessionId: req.sessionId,
            output: '',
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            durationMs: Math.max(1, Date.now() - t0),
            error: err.message,
          })
        })

        proc.on('close', (code) => {
          this.active.delete(key)
          cleanupTemp()
          const rawStdout = outChunks.join('')
          const rawStderr = errChunks.join('').trim()
          const parsed = parseZCodeJsonStdout(rawStdout)
          const outputText = (parsed?.response ?? parsed?.reply ?? parsed?.text ?? rawStdout).trim()
          const sessionId = parsed?.sessionId ?? req.sessionId
          const inputTokens = parsed?.usage?.inputTokens ?? parsed?.usage?.prompt_tokens ?? 0
          const outputTokens = parsed?.usage?.outputTokens ?? parsed?.usage?.completion_tokens ?? 0
          const cacheReadTokens = parsed?.usage?.cacheReadTokens ?? 0
          const ok = code === 0 && !parsed?.error

          if (outputText) {
            const streamId = `zcode-cli-${Date.now()}`
            req.onEvent?.({
              kind: 'assistant',
              title: req.modelId,
              text: outputText,
              delta: true,
              streamId,
              status: 'done',
              durationMs: Math.max(1, Date.now() - t0),
            })
          }

          resolve({
            ok,
            sessionId,
            output: outputText,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            durationMs: Math.max(1, Date.now() - t0),
            ...(ok
              ? {}
              : {
                  error:
                    parsed?.error ||
                    extractCleanZCodeError(rawStderr) ||
                    (outputText.length < 400 ? outputText : '') ||
                    `zcode exited with code ${code}`,
                }),
          })
        })
      })
    }

    // Fallback path when only `zcode-executor` is installed on PATH
    if (execBin) {
      try {
        let sessionId = req.sessionId
        const tier = /flash|fast|mini|haiku/i.test(req.modelId) ? 'fast' : 'strong'
        if (!sessionId) {
          req.onEvent?.({ kind: 'status', title: 'ZCode', text: `创建 ZCode 执行会话 (${req.modelId} / ${tier})` })
          const { stdout } = await runExec(
            execBin,
            ['new', '--cwd', req.cwd, '--title', `swarm-${req.memberName}`, '--tier', tier, '--json'],
            15_000,
          )
          const created = JSON.parse(stdout) as { id?: string; sessionId?: string }
          sessionId = created.id ?? created.sessionId ?? null
        }
        if (!sessionId) throw new Error('zcode-executor 未返回 sessionId')

        const finalPrompt =
          req.capability === 'readOnly'
            ? `[READ-ONLY AUDIT MODE: DO NOT edit, write, or delete any files]\n\n${req.prompt}`
            : req.prompt

        return await new Promise<DriverTurnResult>((resolve) => {
          const proc = spawnCompat(
            execBin,
            ['send', sessionId!, '-', '--wait', '--timeout', '180', '--stream', '--json'],
            { cwd: req.cwd },
          )
          this.active.set(key, proc)

          const texts: string[] = []
          const stderrChunks: string[] = []
          let thoughtStreamId: string | null = null
          let thoughtStart = 0
          let outStreamId: string | null = null
          let outStart = 0

          const closeStreams = () => {
            if (thoughtStreamId) {
              req.onEvent?.({
                kind: 'thought',
                title: 'ZCode 深度思考',
                text: '',
                delta: true,
                streamId: thoughtStreamId,
                status: 'done',
                durationMs: Math.max(1, Date.now() - thoughtStart),
              })
              thoughtStreamId = null
            }
            if (outStreamId) {
              req.onEvent?.({
                kind: 'assistant',
                text: '',
                delta: true,
                streamId: outStreamId,
                status: 'done',
                durationMs: Math.max(1, Date.now() - outStart),
              })
              outStreamId = null
            }
          }

          proc.stderr.on('data', (d) => {
            const s = String(d)
            stderrChunks.push(s)
            if (s.trim()) req.onEvent?.({ kind: 'stderr', text: s.trim().slice(0, 800) })
          })

          const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
          rl.on('line', (line) => {
            const trimmed = line.trim()
            if (!trimmed) return
            try {
              const ev = JSON.parse(trimmed) as {
                type?: string
                event?: string
                text?: string
                delta?: string
                reasoning?: string
                thinking?: string
                reply?: string
                lastReply?: string
                tool?: string
                toolName?: string
                name?: string
                callId?: string
                input?: unknown
                output?: unknown
                error?: string
              }
              const evType = ev.type ?? ev.event ?? ''
              const thoughtChunk = ev.thinking ?? ev.reasoning ?? (evType.includes('thought') || evType.includes('reason') ? (ev.delta ?? ev.text) : undefined)
              if (thoughtChunk) {
                if (!thoughtStreamId) {
                  thoughtStreamId = `zcode-cot-${Date.now()}`
                  thoughtStart = Date.now()
                }
                req.onEvent?.({
                  kind: 'thought',
                  title: 'ZCode 深度思考',
                  text: thoughtChunk,
                  delta: true,
                  streamId: thoughtStreamId,
                  status: 'streaming',
                })
                return
              }
              if (evType.includes('tool_call') || evType === 'tool_start') {
                closeStreams()
                req.onEvent?.({
                  kind: 'tool_call',
                  title: ev.toolName ?? ev.tool ?? ev.name ?? 'tool',
                  text: typeof ev.input === 'string' ? ev.input : JSON.stringify(ev.input ?? {}).slice(0, 1200),
                  toolCallId: ev.callId ?? null,
                  status: 'streaming',
                })
                return
              }
              if (evType.includes('tool_result') || evType === 'tool_end') {
                req.onEvent?.({
                  kind: 'tool_result',
                  title: ev.toolName ?? ev.tool ?? ev.name ?? 'tool',
                  text: typeof ev.output === 'string' ? ev.output.slice(0, 2400) : JSON.stringify(ev.output ?? '').slice(0, 2400),
                  toolCallId: ev.callId ?? null,
                  status: ev.error ? 'error' : 'done',
                })
                return
              }
              const textChunk = ev.delta ?? ev.reply ?? ev.lastReply ?? (evType.includes('text') || evType.includes('message') ? ev.text : undefined)
              if (textChunk) {
                if (thoughtStreamId) closeStreams()
                if (!outStreamId) {
                  outStreamId = `zcode-out-${Date.now()}`
                  outStart = Date.now()
                }
                texts.push(textChunk)
                req.onEvent?.({
                  kind: 'assistant',
                  title: req.modelId,
                  text: textChunk,
                  delta: true,
                  streamId: outStreamId,
                  status: 'streaming',
                })
              }
            } catch {
              if (!outStreamId) {
                outStreamId = `zcode-out-${Date.now()}`
                outStart = Date.now()
              }
              texts.push(trimmed)
              req.onEvent?.({ kind: 'assistant', text: `${trimmed}\n`, delta: true, streamId: outStreamId, status: 'streaming' })
            }
          })

          proc.stdin.write(finalPrompt)
          proc.stdin.end()

          proc.on('close', (code) => {
            this.active.delete(key)
            closeStreams()
            resolve({
              ok: code === 0,
              sessionId,
              output: texts.join('').trim(),
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              durationMs: Math.max(1, Date.now() - t0),
              ...(code === 0 ? {} : { error: stderrChunks.join('').trim() || `zcode-executor exited with code ${code}` }),
            })
          })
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

    return {
      ok: false,
      sessionId: req.sessionId,
      output: '',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      durationMs: Math.max(1, Date.now() - t0),
      error: '未检测到可用的 ZCode 可执行文件。',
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
