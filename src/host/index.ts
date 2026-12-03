/**
 * DSH Host-Side Cordis Plugin Entry (`dsh-plugin-swarm`):
 *
 * Seamlessly integrates with DeepSeek Harness via Cordis dependency injection without modifying a single line
 * of DSH core:
 *   1. Provides `ctx.swarm` (`SwarmService`) backed by Node 22+ `node:sqlite`, 2-level Git Worktrees,
 *      Pareto Router, Track 1 (DSH in-process continuable agents + multi-vendor Coding Plans), and
 *      Track 2 (Antigravity ACP, Claude Code, Codex, OpenCode, Gemini CLI persistent drivers).
 *   2. Registers `swarm_control`, `board_post`, `board_read`, and `swarm_park` on `ctx.tools`.
 *   3. Registers `/swarm <task>` slash command on `ctx.commands`.
 *   4. Injects active Swarm Coordinator guidance into `ctx.systemPrompt`.
 *   5. Mounts authenticated `/api/dsh-swarm` REST + SSE endpoints on `ctx.webServer`.
 */
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SwarmBackendKind } from '../shared/types.ts'
import { AntigravityAcpDriver } from '../core/drivers/antigravity.ts'
import { ClaudeCodeDriver, CodexDriver, createGeminiCliDriver, createOpenCodeDriver } from '../core/drivers/external-pilots.ts'
import { DshInProcessDriver, type DshRuntimeHostBridge } from '../core/drivers/in-process.ts'
import { ZCodeDriver } from '../core/drivers/zcode.ts'
import {
  resolveSwarmTargetFromDshModel,
  SWARM_LLM_PROVIDER_PREFIX,
  SwarmDshLlmAdapter,
  type DshAdapterRegistrationHandle,
  type DshLlmRegistry,
} from '../core/dsh-llm-bridge.ts'
import { SwarmSecretStore } from '../core/providers.ts'
import { SwarmRouter } from '../core/router.ts'
import { SwarmService } from '../core/service.ts'
import { SwarmStore } from '../core/store.ts'
import { SwarmWorkspaceManager } from '../core/workspace.ts'
import { createSwarmHttpHandler, type ConnectionAuthChecker } from './http-api.ts'

export const name = 'dsh-plugin-swarm'
// Note: Optional DSH host services (`webServer`, `tools`, `commands`, `systemPrompt`) are injected
// dynamically via `ctx.inject(...)` inside `apply()` so the plugin activates cleanly across
// `web`, `tui`, `headless`, and `acp` profiles without blocking on web-only services.

export interface PluginConfig {
  dbPath?: string
  worktreesRoot?: string
  maxSquadDepth?: number
  hibernateAfterIdleMs?: number
  routerEndpoints?: string[]
  autoOpenDashboard?: boolean
}

// Minimal duck-typed Cordis Context surface so the plugin has zero hard version coupling to internal DSH RC types.
interface DshHostContext {
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
  effect?: (cb: () => void | (() => void | Promise<void>), label?: string) => void
  inject?: (deps: string[], cb: (subCtx: DshHostContext) => void) => void
  provide?: (name: string, value?: unknown, immediate?: boolean) => void
  get?: (key: string) => unknown
  on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void
  swarm?: SwarmService
  tools?: {
    register: (tool: Record<string, unknown>) => (() => void) | void
  }
  commands?: {
    register: (spec: Record<string, unknown>) => (() => void) | void
  }
  systemPrompt?: {
    section: (spec: { name: string; order: number; text: (c: { agent?: { session?: { id?: string } } }) => string }) => (() => void) | void
    getSectionOrder?: (key: string) => number
  }
  webServer?: {
    port?: number
    register: (route: { kind: 'exact' | 'prefix'; path: string; handler: (req: never, res: never) => void | Promise<void> }) => () => void
  }
  connection?: ConnectionAuthChecker
  llm?: DshLlmRegistry
  subagents?: {
    startContinuable?: (spec: Record<string, unknown>) => Promise<{ id: string }>
    sendMessage?: (spec: Record<string, unknown>) => Promise<unknown>
  }
  agents?: {
    get?: (sessionId: string) => { followup?: (msg: unknown) => void } | undefined
  }
  sessions?: {
    get?: (sessionId: string) => { header?: { cwd?: string } } | undefined
  }
}

export function apply(ctx: DshHostContext, config: PluginConfig = {}): void {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dbPath = config.dbPath || path.join(dshHome, 'swarm', 'swarms.sqlite')
  const worktreesRoot = config.worktreesRoot || path.join(dshHome, 'swarm-worktrees')
  const secretsPath = path.join(dshHome, 'swarm-secrets.json')

  const hereDir = path.dirname(fileURLToPath(import.meta.url))
  const mcpBridgePath = path.join(hereDir, 'mcp-bridge.js')
  const standaloneBundlePath = path.join(hereDir, 'standalone.js')

  const store = new SwarmStore(dbPath)
  const workspaces = new SwarmWorkspaceManager(worktreesRoot)
  const router = new SwarmRouter({ endpoints: config.routerEndpoints })
  const secrets = new SwarmSecretStore(secretsPath)

  // Live bridge into DSH's own ctx.llm + ctx.subagents (always use ctx.get() in Cordis so uninjected reads never throw!)
  const readOptional = <T>(c: DshHostContext, key: keyof DshHostContext): T | undefined => {
    if (typeof c.get === 'function') return c.get(String(key)) as T | undefined
    return c[key] as T | undefined
  }

  // Track live DSH child session ids -> swarm member ownership for real-time CoT & text streaming!
  const sessionMemberMap = new Map<string, { swarmId: string; memberName: string }>()
  const streamStateBySession = new Map<
    string,
    {
      thoughtId: string | null
      thoughtStartAt: number
      outId: string | null
      outStartAt: number
      toolCalls: Map<string, { name: string; args: string }>
    }
  >()

  const dshBridge: DshRuntimeHostBridge = {
    listLlmModels: async () => {
      const llm = readOptional<DshHostContext['llm']>(ctx, 'llm')
      if (!llm?.listProviders) return []
      const out: Array<{ providerId: string; providerLabel: string; modelId: string; modelLabel: string; efforts?: string[]; vision?: boolean }> = []
      for (const p of llm.listProviders()) {
        // Never re-import Swarm's own bridged providers registered on `ctx.llm` (prevents circular duplicates)
        if (p.id.startsWith(SWARM_LLM_PROVIDER_PREFIX)) continue
        const providerLabel = p.displayName || p.name || p.id
        if (Array.isArray(p.models) && p.models.length > 0) {
          for (const m of p.models) {
            out.push({
              providerId: p.id,
              providerLabel,
              modelId: m.id,
              modelLabel: m.name || m.id,
              efforts: m.efforts,
              vision: m.vision,
            })
          }
        } else if (typeof llm.listModels === 'function') {
          try {
            const listed = await llm.listModels(p.id)
            for (const m of listed) {
              out.push({
                providerId: p.id,
                providerLabel,
                modelId: m.id,
                modelLabel: m.name || m.id,
              })
            }
          } catch {
            // Skip unavailable provider
          }
        }
      }
      return out
    },
    runInProcessSubagent: async (input) => {
      const t0 = Date.now()
      const subagents = readOptional<DshHostContext['subagents']>(ctx, 'subagents')
      if (!subagents?.startContinuable) {
        throw new Error('DSH ctx.subagents continuable provider is not mounted')
      }
      if (!input.childSessionId) {
        const started = await subagents.startContinuable({
          provider: 'spawn',
          parentSessionId: input.parentSessionId,
          prompt: input.prompt,
          cwd: input.cwd,
          agentOptions: {
            provider: input.providerId,
            model: input.modelId,
            ...(input.effort ? { reasoningEffort: input.effort } : {}),
          },
          toolFilter: input.readOnly ? { deny: ['bash', 'pwsh', 'write_file', 'edit_file', 'delete_file'] } : undefined,
        })
        const childId = (started as { id?: string; childId?: string }).childId ?? started.id
        if (childId) {
          sessionMemberMap.set(childId, { swarmId: input.swarmId, memberName: input.memberName })
        }
        return {
          ok: true,
          sessionId: childId,
          output: '',
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          durationMs: Math.max(1, Date.now() - t0),
        }
      }
      sessionMemberMap.set(input.childSessionId, { swarmId: input.swarmId, memberName: input.memberName })
      if (subagents.sendMessage) {
        await subagents.sendMessage({
          targetSessionId: input.childSessionId,
          text: input.prompt,
        })
      }
      return {
        ok: true,
        sessionId: input.childSessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: Math.max(1, Date.now() - t0),
      }
    },
  }

  let webServerPort: number | null = null
  let discoveredApiOrigin: string | null = null

  const service = new SwarmService({
    store,
    workspaces,
    router,
    secrets,
    drivers: [
      new DshInProcessDriver({
        getProviders: () => store.listProviders(),
        secrets,
        bridge: dshBridge,
      }),
      new AntigravityAcpDriver(),
      new ZCodeDriver(),
      new ClaudeCodeDriver(),
      new CodexDriver(),
      createOpenCodeDriver(),
      createGeminiCliDriver(),
    ],
    maxSquadDepth: config.maxSquadDepth ?? 3,
    hibernateAfterIdleMs: config.hibernateAfterIdleMs ?? 60_000,
    mcpBridgeScriptPath: mcpBridgePath,
    internalApiUrl: () => {
      if (webServerPort) return `http://127.0.0.1:${webServerPort}/api/dsh-swarm`
      if (discoveredApiOrigin) return `${discoveredApiOrigin}/api/dsh-swarm`
      return null
    },
    onCoordinatorWake: ({ rootSessionId, prompt }) => {
      const agents = readOptional<DshHostContext['agents']>(ctx, 'agents')
      const liveAgent = agents?.get?.(rootSessionId)
      if (liveAgent?.followup) {
        liveAgent.followup({
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
          timestamp: Date.now(),
        })
      }
    },
    hasLiveHostSession: (sid) => Boolean(readOptional<DshHostContext['agents']>(ctx, 'agents')?.get?.(sid)),
  })

  if (ctx.provide) {
    ctx.provide('swarm', service, true)
  } else {
    ctx.swarm = service
  }

  // Lifecycle disposal
  ctx.effect?.(() => async () => {
    await service.dispose()
    store.close()
  }, 'dsh-plugin-swarm: dispose')

  // Live DSH Agent Stream Bridge: captures real-time CoT reasoning-delta, text-delta, tool calls, and tool results
  // from BOTH the active Swarm Coordinator session AND any DSH in-process continuable child agents!
  if (typeof ctx.on === 'function') {
    const resolveOwner = (sessionId: string | undefined): { swarmId: string; memberName: string } | null => {
      if (!sessionId) return null
      const mapped = sessionMemberMap.get(sessionId)
      if (mapped) return mapped
      const rootSwarm = store.findSwarmByRootSession(sessionId)
      if (rootSwarm) return { swarmId: rootSwarm, memberName: 'coordinator' }
      return null
    }

    const offStream = ctx.on('agent/assistant-stream', (payload: unknown) => {
      const p = payload as {
        agent?: { id?: string; session?: { id?: string } }
        frame?: {
          type?: 'start' | 'chunk' | 'end'
          attemptId?: string
          chunk?: {
            type?: string
            text?: string
            id?: string
            name?: string
            argumentsDelta?: string
            block?: { type?: string; id?: string; name?: string; input?: unknown }
          }
        }
      }
      const sid = p?.agent?.session?.id ?? p?.agent?.id
      const owner = resolveOwner(sid)
      if (!owner || !sid || !p?.frame) return

      let st = streamStateBySession.get(sid)
      if (!st) {
        st = { thoughtId: null, thoughtStartAt: 0, outId: null, outStartAt: 0, toolCalls: new Map() }
        streamStateBySession.set(sid, st)
      }

      const closeThought = () => {
        if (!st!.thoughtId) return
        service.recordTranscript({
          swarmId: owner.swarmId,
          memberName: owner.memberName,
          kind: 'thought',
          title: '深度思考 (DSH)',
          text: '',
          delta: true,
          streamId: st!.thoughtId,
          status: 'done',
          durationMs: Math.max(1, Date.now() - st!.thoughtStartAt),
        })
        st!.thoughtId = null
      }

      const closeOut = () => {
        if (!st!.outId) return
        service.recordTranscript({
          swarmId: owner.swarmId,
          memberName: owner.memberName,
          kind: 'assistant',
          text: '',
          delta: true,
          streamId: st!.outId,
          status: 'done',
          durationMs: Math.max(1, Date.now() - st!.outStartAt),
        })
        st!.outId = null
      }

      if (p.frame.type === 'end') {
        closeThought()
        closeOut()
        st.toolCalls.clear()
        return
      }

      if (p.frame.type === 'chunk' && p.frame.chunk) {
        const c = p.frame.chunk
        if (c.type === 'reasoning-delta' && c.text) {
          if (!st.thoughtId) {
            st.thoughtId = `dsh-cot-${p.frame.attemptId ?? Date.now()}`
            st.thoughtStartAt = Date.now()
          }
          service.recordTranscript({
            swarmId: owner.swarmId,
            memberName: owner.memberName,
            kind: 'thought',
            title: '深度思考 (DSH)',
            text: c.text,
            delta: true,
            streamId: st.thoughtId,
            status: 'streaming',
          })
        } else if (c.type === 'text-delta' && c.text) {
          closeThought()
          if (!st.outId) {
            st.outId = `dsh-out-${p.frame.attemptId ?? Date.now()}`
            st.outStartAt = Date.now()
          }
          service.recordTranscript({
            swarmId: owner.swarmId,
            memberName: owner.memberName,
            kind: 'assistant',
            text: c.text,
            delta: true,
            streamId: st.outId,
            status: 'streaming',
          })
        } else if (c.type === 'tool-call-delta' && c.id) {
          closeThought()
          const tc = st.toolCalls.get(c.id) ?? { name: c.name || 'tool', args: '' }
          if (c.name) tc.name = c.name
          if (c.argumentsDelta) tc.args += c.argumentsDelta
          st.toolCalls.set(c.id, tc)
        } else if (c.type === 'block-end' && c.block?.type === 'tool_use') {
          closeThought()
          const id = c.block.id ?? null
          const tracked = id ? st.toolCalls.get(id) : undefined
          service.recordTranscript({
            swarmId: owner.swarmId,
            memberName: owner.memberName,
            kind: 'tool_call',
            title: c.block.name || tracked?.name || 'tool',
            text: c.block.input ? JSON.stringify(c.block.input).slice(0, 1400) : tracked?.args.slice(0, 1400) || '{}',
            toolCallId: id,
            status: 'streaming',
          })
          if (id) st.toolCalls.delete(id)
        }
      }
    })

    const offSessionEvent = ctx.on('session/event', (session: unknown, event: unknown) => {
      const s = session as { id?: string }
      const ev = event as { type?: string; data?: { toolCallId?: string; toolName?: string; name?: string; isError?: boolean; content?: unknown } }
      const owner = resolveOwner(s?.id)
      if (!owner || ev?.type !== 'tool/result') return
      const content = ev.data?.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((b) => (typeof b === 'object' && b && 'text' in b ? String((b as { text?: unknown }).text ?? '') : JSON.stringify(b))).join('\n')
          : JSON.stringify(content ?? '')
      service.recordTranscript({
        swarmId: owner.swarmId,
        memberName: owner.memberName,
        kind: 'tool_result',
        title: ev.data?.toolName || ev.data?.name || 'tool_result',
        text: text.slice(0, 3000),
        toolCallId: ev.data?.toolCallId ?? null,
        status: ev.data?.isError ? 'error' : 'done',
      })
    })

    ctx.effect?.(() => () => {
      if (typeof offStream === 'function') offStream()
      if (typeof offSessionEvent === 'function') offSessionEvent()
    }, 'dsh-plugin-swarm: live stream bridge')
  }

  // Helper to resolve active swarmId for the calling DSH agent/session
  const resolveSwarmId = (args: Record<string, unknown>, exec?: { agent?: { session?: { id?: string } } }): string => {
    if (typeof args.swarmId === 'string' && args.swarmId.trim()) return args.swarmId.trim()
    const sessionId = exec?.agent?.session?.id
    if (sessionId) {
      const bound = store.findSwarmByRootSession(sessionId)
      if (bound) return bound
    }
    const latest = service.listSwarms()[0]
    if (latest) return latest.id
    throw new Error('当前会话尚未启动 Swarm，请先执行 /swarm <任务描述> 或在右侧 Swarm 看板中启动集群。')
  }

  // 1. Mount HTTP + SSE API on DSH's webServer (when running in `dsh web` or `dsh desktop`)
  const mountWeb = (webCtx: DshHostContext) => {
    const ws = webCtx.webServer
    if (!ws) return
    webServerPort = ws.port ?? null
    const handler = createSwarmHttpHandler({
      service,
      getConnection: () => readOptional<ConnectionAuthChecker>(webCtx, 'connection'),
      standaloneBundlePath,
      onHostDiscovered: (origin) => {
        if (!discoveredApiOrigin) discoveredApiOrigin = origin
      },
    })
    webCtx.effect?.(
      () => ws.register({ kind: 'prefix', path: '/api/dsh-swarm', handler: handler as never }),
      'dsh-plugin-swarm: webServer /api/dsh-swarm',
    )
    ctx.logger?.info?.('dsh-plugin-swarm: mounted /api/dsh-swarm (preview: /api/dsh-swarm/preview)')
  }
  if (ctx.inject) ctx.inject(['webServer'], mountWeb)
  else if (ctx.webServer) mountWeb(ctx)

  // 2. Register Swarm LLM tools on `ctx.tools` (strict DSH ToolDefinition JSON Schema contract)
  const mountTools = (toolCtx: DshHostContext) => {
    const tools = toolCtx.tools
    if (!tools) return
    const registerOne = (def: {
      name: string
      description: string
      properties: Record<string, Record<string, unknown>>
      required?: string[]
      execute: (args: Record<string, unknown>, exec?: { agent?: { session?: { id?: string } } }) => Promise<unknown>
    }) => {
      const dispose = tools.register({
        name: def.name,
        description: def.description,
        parameters: {
          type: 'object',
          properties: def.properties,
          ...(def.required && def.required.length > 0 ? { required: def.required } : {}),
        },
        output: {
          schema: {},
          render: (_args: unknown, val: unknown) => [{ type: 'text', text: JSON.stringify(val, null, 2) }],
        },
        execute: def.execute,
        presentCall: (a: unknown) => ({ card: 'generic', title: def.name, kind: 'other', rawInput: a }),
      })
      if (typeof dispose === 'function') toolCtx.effect?.(() => dispose, `dsh-plugin-swarm: tool ${def.name}`)
    }

    registerOne({
      name: 'swarm_control',
      description:
        'Control the cross-vendor DSH Swarm cluster (actions: models, route, add, create_squad, plan, memory_read, memory_write, retro, respawn, model, kill, status, telemetry).',
      properties: {
        action: { type: 'string', description: 'Swarm control action name' },
        swarmId: { type: 'string', description: 'Optional swarmId (defaults to active session swarm)' },
        name: { type: 'string', description: 'Member roster name' },
        brief: { type: 'string', description: 'Worker assignment brief' },
        role: { type: 'string', description: 'Member role: squad_lead | worker | verifier' },
        squadId: { type: 'string', description: 'Squad id' },
        parentSquadId: { type: 'string', description: 'Optional parent squad id for nested fractal sub-squads (auto-inferred when called by a squad lead)' },
        title: { type: 'string', description: 'Swarm or squad title' },
        goal: { type: 'string', description: 'Squad goal' },
        workspace: { type: 'string', description: 'inherit | share' },
        capability: { type: 'string', description: 'develop | readOnly' },
        autoRoute: { type: 'boolean', description: 'Auto-route via 4B/Pareto router' },
        target: { type: 'string', description: 'Explicit <backend>::<providerId>::<modelId> target' },
        tasks: { type: 'array', items: { type: 'string' }, description: 'Per-worker parallel shard targets' },
        scope: { type: 'string', description: 'Memory scope: global | squad' },
        content: { type: 'string', description: 'Memory markdown content' },
        handoff: { type: 'string', description: 'Concise handoff summary for respawn' },
        escalate: { type: 'boolean', description: 'Escalate model tier on switch/respawn' },
        plan: { type: 'object', description: 'Overview plan { goal, tasks, threads }', additionalProperties: true },
      },
      required: ['action'],
      execute: async (args, exec) => {
        const swarmId = resolveSwarmId(args, exec)
        const caller = typeof args.callerName === 'string' ? args.callerName : 'coordinator'
        return service.executeSwarmTool(swarmId, caller, 'swarm_control', args)
      },
    })

    registerOne({
      name: 'board_post',
      description: 'Post a message to the Swarm shared board with explicit @mentions and optional channel (#exec, #main, #squad-*).',
      properties: {
        text: { type: 'string', description: 'Message content with @mentions' },
        channel: { type: 'string', description: 'Target channel (default main / squad channel)' },
        swarmId: { type: 'string', description: 'Optional swarmId' },
      },
      required: ['text'],
      execute: async (args, exec) => {
        const swarmId = resolveSwarmId(args, exec)
        const caller = typeof args.callerName === 'string' ? args.callerName : 'coordinator'
        return service.executeSwarmTool(swarmId, caller, 'board_post', args)
      },
    })

    registerOne({
      name: 'board_read',
      description: 'Read Swarm board posts from permitted channels after a #seq cursor.',
      properties: {
        channel: { type: 'string', description: 'Optional channel filter' },
        afterSeq: { type: 'number', description: 'Read posts strictly after this #seq' },
        limit: { type: 'number', description: 'Maximum posts to return' },
        swarmId: { type: 'string', description: 'Optional swarmId' },
      },
      execute: async (args, exec) => {
        const swarmId = resolveSwarmId(args, exec)
        const caller = typeof args.callerName === 'string' ? args.callerName : 'coordinator'
        return service.executeSwarmTool(swarmId, caller, 'board_read', args)
      },
    })

    registerOne({
      name: 'swarm_park',
      description: 'Enter 0-Token hibernation after delivering your update; auto-wakes on next @mention.',
      properties: {
        mentionsOnly: { type: 'boolean', description: 'Wake only on direct @mentions (default true)' },
        swarmId: { type: 'string', description: 'Optional swarmId' },
      },
      execute: async (args, exec) => {
        const swarmId = resolveSwarmId(args, exec)
        const caller = typeof args.callerName === 'string' ? args.callerName : 'coordinator'
        return service.executeSwarmTool(swarmId, caller, 'swarm_park', args)
      },
    })
  }
  if (ctx.inject) ctx.inject(['tools'], mountTools)
  else if (ctx.tools) mountTools(ctx)

  // 3. Register `/swarm <task>` slash command on `ctx.commands`
  const parseSwarmArgs = (raw: string): { explicitModel: string | null; task: string } => {
    const m = /^(?:--model|-m)\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(raw.trim())
    if (m) {
      return { explicitModel: m[1]!.trim(), task: (m[2] ?? '').trim() }
    }
    return { explicitModel: null, task: raw.trim() }
  }

  const mountCommands = (cmdCtx: DshHostContext) => {
    const commands = cmdCtx.commands
    if (!commands) return
    const dispose = commands.register({
      definitionId: 'dsh-plugin-swarm/swarm',
      name: 'swarm',
      description: '直接启动跨厂商多 Agent 蜂群（自动使用策略锁定的旗舰总控模型，并展开右侧星轨看板）',
      input: { hint: '[--model <模型>] <任务目标> | status | models | stop', attachments: true },
      handler: async (inv: {
        agent?: {
          session?: { id?: string; header?: { cwd?: string } }
          cwd?: string
          model?: { provider?: string; model?: string }
          config?: { provider?: string; model?: string }
          followup?: (msg: unknown) => void
        }
        rawInput?: string
      }) => {
        const raw = (inv.rawInput ?? '').trim()
        const sessionId = inv.agent?.session?.id ?? null
        const cwd =
          inv.agent?.session?.header?.cwd ||
          (sessionId ? readOptional<DshHostContext['sessions']>(ctx, 'sessions')?.get?.(sessionId)?.header?.cwd : undefined) ||
          inv.agent?.cwd ||
          process.cwd()

        if (!raw || raw === 'status') {
          const list = service.listSwarms()
          const policy = service.getRoutingPolicy()
          const policyNote = `总控策略：${policy.coordinatorTarget ?? '跟随当前会话模型'} · 二级 MT：${policy.squadLeadTarget ?? '自动旗舰路由'}`
          if (list.length === 0) {
            return {
              kind: 'success',
              text: `当前尚无运行中的 Swarm（${policyNote}）。用法：\`/swarm <任务描述>\` 或 \`/swarm --model gemini-4-carbon <任务描述>\` 直接启动。`,
            }
          }
          const top = list[0]!
          return {
            kind: 'success',
            text: `活跃集群：${top.title} (${top.id}) · 状态 ${top.status} · 成员 ${top.memberCount} · 小组 ${top.squadCount} · 帖子 ${top.postCount} · 预估成本 $${top.estimatedCostUsd.toFixed(4)}（${policyNote}）`,
          }
        }
        if (raw === 'models') {
          const catalog = await service.getCatalog(false)
          const policy = catalog.routingPolicy
          const grouped = new Map<string, string[]>()
          for (const m of catalog.models) {
            const list = grouped.get(m.backend) ?? []
            list.push(m.modelId)
            grouped.set(m.backend, list)
          }
          const lines = [
            `当前已汇聚 ${catalog.models.length} 个就绪模型：`,
            `• L0 总控策略：${policy?.coordinatorTarget ?? '跟随当前会话模型'}`,
            `• L1/L2+ MT 策略：${policy?.squadLeadTarget ?? '自动旗舰路由'}`,
            ...Array.from(grouped.entries()).map(([b, ids]) => `• ${b} (${ids.length})：${ids.slice(0, 8).join(', ')}${ids.length > 8 ? ' ...' : ''}`),
            '可直接输入 `/swarm <任务>` 使用总控策略启动，或 `/swarm --model <模型ID> <任务>` 指定本次总控。',
          ]
          return { kind: 'success', text: lines.join('\n') }
        }
        if (raw === 'stop') {
          const activeId = (sessionId && store.findSwarmByRootSession(sessionId)) || service.listSwarms()[0]?.id
          if (!activeId) return { kind: 'error', text: '没有可停止的 Swarm。' }
          await service.stopSwarm(activeId)
          return { kind: 'success', text: `已停止集群 ${activeId} 并释放全部子进程。` }
        }

        const { explicitModel, task } = parseSwarmArgs(raw)
        if (!task) {
          return { kind: 'error', text: '请提供任务目标，例如：`/swarm 优化当前项目的性能` 或 `/swarm --model gemini-4-carbon 审查代码架构`。' }
        }

        const policy = service.getRoutingPolicy()
        const sessionModelTarget = resolveSwarmTargetFromDshModel(
          inv.agent?.model?.provider ?? inv.agent?.config?.provider,
          inv.agent?.model?.model ?? inv.agent?.config?.model,
        )
        const targetOverride = explicitModel || (!policy.coordinatorTarget ? sessionModelTarget : null)
        const shouldDispatchAutonomous = Boolean(targetOverride || policy.coordinatorTarget)

        try {
          const { swarm, coordinatorPrompt, coordinatorDispatched } = await service.startSwarm({
            task,
            workspacePath: cwd,
            rootSessionId: sessionId,
            coordinatorTarget: targetOverride,
            dispatchCoordinator: shouldDispatchAutonomous,
          })
          const coord = swarm.members.find((m) => m.role === 'coordinator')

          if (coordinatorDispatched) {
            const mtNote = policy.squadLeadTarget ? ` · 二级 MT：${policy.squadLeadTarget}` : ''
            return {
              kind: 'success',
              text: `已由总控「${coord?.modelLabel ?? 'Coordinator'} (${coord?.backend ?? 'external'})」直接启动蜂群「${swarm.title}」（${swarm.id}${mtNote}）。右侧 Swarm 看板将自动展开并实时直播总控思维链、工具调用与星轨协作图谱。`,
            }
          }

          if (inv.agent?.followup) {
            inv.agent.followup({
              role: 'user',
              content: [{ type: 'text', text: coordinatorPrompt }],
              source: { kind: 'user' },
              timestamp: Date.now(),
            })
          }
          return {
            kind: 'success',
            text: `已启动跨厂商蜂群「${swarm.title}」（${swarm.id}）。右侧 Swarm 看板可实时查看进度、消息板、成员与星轨协作图谱。`,
          }
        } catch (err) {
          return {
            kind: 'error',
            text: err instanceof Error ? err.message : String(err),
          }
        }
      },
    })
    if (typeof dispose === 'function') cmdCtx.effect?.(() => dispose, 'dsh-plugin-swarm: command /swarm')
  }
  if (ctx.inject) ctx.inject(['commands'], mountCommands)
  else if (ctx.commands) mountCommands(ctx)

  // 4. Inject dynamic Swarm coordinator prompt section when session has an active swarm
  const mountPrompt = (pCtx: DshHostContext) => {
    const sp = pCtx.systemPrompt
    if (!sp) return
    const order = sp.getSectionOrder?.('TOOL_GOAL') ?? 420
    const dispose = sp.section({
      name: 'plugin:dsh-swarm',
      order,
      text: (c) => {
        const sid = c.agent?.session?.id
        if (!sid) return ''
        const swarmId = store.findSwarmByRootSession(sid)
        if (!swarmId) return ''
        const snap = service.getSnapshot(swarmId)
        if (!snap || snap.status !== 'active') return ''
        return `当前会话已激活 DSH Swarm（swarmId: ${snap.id}，成员 ${snap.members.length}，扇区小组 ${snap.squads.length}）。请使用 swarm_control / board_post / board_read / swarm_park 按「上下文隔离需求 + 集群协同增益」原则按需自适应编排（各扇区负责人均可在需要独立上下文时递归 create_squad 或在扇区内原生 add 协同节点，切忌无必要扩张），完成安排后调用 swarm_park 进入 0-Token 休眠。`
      },
    })
    if (typeof dispose === 'function') pCtx.effect?.(() => dispose, 'dsh-plugin-swarm: prompt section')
  }
  if (ctx.inject) ctx.inject(['systemPrompt'], mountPrompt)
  else if (ctx.systemPrompt) mountPrompt(ctx)

  // 5. Register all ready Swarm Pilots (Google Antigravity, ZCode, CLI/ACP) & user-configured APIs directly into DSH's native Model Selector (`ctx.llm`)!
  const mountLlmBridge = (llmCtx: DshHostContext) => {
    const llm = llmCtx.llm
    if (!llm?.registerAdapter) return
    const llmAdapter = new SwarmDshLlmAdapter({
      getCatalog: (force) => service.getCatalog(force),
      getDriver: (backend) => service.getDriver(backend),
      listConfiguredProviders: () => store.listProviders(),
      secrets,
      resolveCwd: (sid) =>
        (sid ? readOptional<DshHostContext['sessions']>(ctx, 'sessions')?.get?.(sid)?.header?.cwd : undefined) ||
        process.cwd(),
    })
    let regHandle: DshAdapterRegistrationHandle | null = null
    let disposed = false
    let syncing = false
    let pendingResync = false

    const syncLlmRoutes = async () => {
      if (disposed) return
      if (syncing) {
        pendingResync = true
        return
      }
      syncing = true
      try {
        const routes = await llmAdapter.refreshRoutes(false)
        if (disposed) return
        if (regHandle) {
          regHandle.replace(routes)
        } else if (routes.length > 0) {
          regHandle = llm.registerAdapter!(routes, llmAdapter)
        }
      } catch (err) {
        llmCtx.logger?.warn?.('dsh-plugin-swarm: ctx.llm adapter bridge sync failed', err)
      } finally {
        syncing = false
        if (pendingResync && !disposed) {
          pendingResync = false
          void syncLlmRoutes()
        }
      }
    }

    void syncLlmRoutes()
    const unsubCatalog = service.subscribe((ev) => {
      if (ev.type === 'catalog.updated') void syncLlmRoutes()
    })
    llmCtx.effect?.(() => () => {
      disposed = true
      unsubCatalog()
      regHandle?.()
      regHandle = null
    }, 'dsh-plugin-swarm: native ctx.llm model bridge')
  }
  if (ctx.inject) ctx.inject(['llm'], mountLlmBridge)
  else if (ctx.llm) mountLlmBridge(ctx)

  // 6. Optional degraded-backend hints & clean boot recovery via env (`DSH_SWARM_DEGRADED_BACKENDS`, `DSH_SWARM_RESUME_SWARM`)
  const degradedList = (process.env.DSH_SWARM_DEGRADED_BACKENDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const b of degradedList) {
    service.markBackendDegraded(b as SwarmBackendKind, 30 * 60_000)
  }

  const resumeSwarmId = (process.env.DSH_SWARM_RESUME_SWARM || '').trim()
  if (resumeSwarmId) {
    const reactivate = process.env.DSH_SWARM_REACTIVATE === '1'
    const retryFailed = process.env.DSH_SWARM_RETRY_FAILED === '1'
    const promptFile = (process.env.DSH_SWARM_RESUME_PROMPT_FILE || '').trim()
    let resumePrompt = (process.env.DSH_SWARM_RESUME_PROMPT || '').trim()
    if (!resumePrompt && promptFile && existsSync(promptFile)) {
      try {
        resumePrompt = readFileSync(promptFile, 'utf8').trim()
      } catch {
        // Ignore unreadable prompt file
      }
    }
    const resumeTimer = setTimeout(() => {
      void (async () => {
        let snap = service.getSnapshot(resumeSwarmId)
        if (!snap) return
        if (reactivate && snap.status !== 'active') {
          store.updateSwarmMeta(resumeSwarmId, { status: 'active' })
          snap = service.getSnapshot(resumeSwarmId)
          if (!snap) return
        }
        if (snap.status !== 'active') return

        // Reset any stale `working` states left over from a prior process exit (nothing is running in-memory on boot)
        for (const m of snap.members) {
          if (m.state === 'working') {
            store.upsertMember(resumeSwarmId, { ...m, state: 'waiting', pendingWake: false, lastActiveAt: Date.now() })
          }
        }
        snap = service.getSnapshot(resumeSwarmId)
        if (!snap) return

        if (retryFailed) {
          // Sequentially failover & recover all errored / paused_quota members (or explicitly listed members) so load spreads cleanly
          const explicitList = (process.env.DSH_SWARM_RETRY_MEMBERS || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
          const targets =
            explicitList.length > 0
              ? snap.members.filter((m) => explicitList.includes(m.name))
              : snap.members
                  .filter((m) => m.name !== 'coordinator' && (m.state === 'error' || m.state === 'paused_quota'))
                  .sort((a, b) => (a.role === 'worker' ? 0 : 1) - (b.role === 'worker' ? 0 : 1))
          for (const m of targets) {
            try {
              const needsFailover = m.state === 'error' || m.state === 'paused_quota'
              await service.retryMember(resumeSwarmId, m.name, {
                failover: needsFailover,
                reason: needsFailover ? '原通道执行失败，自动切换健康模型并续跑当前 Brief' : '续跑当前任务',
              })
            } catch (err) {
              ctx.logger?.warn?.(`dsh-plugin-swarm: retryMember(${m.name}) failed`, err)
            }
          }
        }

        const coord = snap.members.find((m) => m.name === 'coordinator')
        if (!coord) return
        if (coord.state === 'error' || coord.state === 'paused_quota') {
          await service
            .retryMember(resumeSwarmId, 'coordinator', {
              failover: true,
              reason: '检测到原通道不可达，已自动热切换至健康旗舰并续跑',
              prompt: resumePrompt || undefined,
            })
            .catch((err) => ctx.logger?.warn?.('dsh-plugin-swarm: resumeSwarm failed', err))
        } else if ((coord.state === 'waiting' || coord.state === 'hibernated') && resumePrompt) {
          await service
            .retryMember(resumeSwarmId, 'coordinator', {
              failover: false,
              prompt: resumePrompt,
            })
            .catch((err) => ctx.logger?.warn?.('dsh-plugin-swarm: resumeSwarm waiting/hibernated wake failed', err))
        }
      })()
    }, 1_500)
    resumeTimer.unref?.()
  }
}

export { SwarmService, SwarmStore, SwarmWorkspaceManager, SwarmRouter, SwarmSecretStore, SwarmDshLlmAdapter }
export * from '../shared/types.ts'
