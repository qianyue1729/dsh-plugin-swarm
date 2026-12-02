/**
 * v0.4.0 Streaming CoT, Multi-Swarm Workbench & DSH Host Stream Bridge verification tests:
 *   1. `ThinkTagStreamSplitter` safely splits `<think>...</think>` across arbitrary chunk boundaries
 *   2. `DshInProcessDriver` OpenAI SSE streaming (`reasoning_content` + `content` + `usage`) coalesces into 1 thought + 1 assistant row while emitting live `swarm.transcript_delta` SSE frames
 *   3. `DshInProcessDriver` Anthropic Messages SSE streaming (`thinking_delta` + `text_delta` + `tool_use`)
 *   4. DSH Host `apply()` live `'agent/assistant-stream'` (`reasoning-delta` + `text-delta`) + `'session/event'` (`tool/result`) bridge for `@coordinator`
 *   5. Direct model steering API (`POST /members/:name/message`) + client `mergeTranscriptLists` coalescing
 */
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DshInProcessDriver, ThinkTagStreamSplitter } from '../src/core/drivers/in-process.ts'
import { SwarmSecretStore } from '../src/core/providers.ts'
import { SwarmRouter } from '../src/core/router.ts'
import { SwarmService } from '../src/core/service.ts'
import { SwarmStore } from '../src/core/store.ts'
import { SwarmWorkspaceManager } from '../src/core/workspace.ts'
import { createSwarmHttpHandler } from '../src/host/http-api.ts'
import { apply as applyHostPlugin } from '../src/host/index.ts'
import { mergeTranscriptLists } from '../src/client/ModelExecutionStream.tsx'
import type { SwarmSseEvent, SwarmTranscriptEvent } from '../src/shared/types.ts'

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })
}

describe('v0.4.0 true streaming CoT & DSH Workbench', () => {
  it('ThinkTagStreamSplitter splits <think>...</think> accurately across fragmented chunks', () => {
    const splitter = new ThinkTagStreamSplitter()
    const thoughts: string[] = []
    const answers: string[] = []
    const emit = (k: 'thought' | 'assistant', txt: string) => {
      if (k === 'thought') thoughts.push(txt)
      else answers.push(txt)
    }

    for (const piece of ['<th', 'ink>先分析', '复杂度 O(n)', '</th', 'ink>最终结论：', '通过！']) {
      splitter.push(piece, emit)
    }
    splitter.flush(emit)

    expect(thoughts.join('')).toBe('先分析复杂度 O(n)')
    expect(answers.join('')).toBe('最终结论：通过！')
  })

  it('DshInProcessDriver streams OpenAI reasoning_content + content SSE & coalesces rows in SQLite', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-v040-oai-'))
    const store = new SwarmStore(path.join(tmp, 'swarms.sqlite'))
    const secrets = new SwarmSecretStore(path.join(tmp, 'secrets.json'))
    secrets.set('deepseek-stream', 'sk-test-stream')
    store.upsertProvider({
      id: 'deepseek-stream',
      presetId: 'deepseek',
      displayName: 'DeepSeek Direct',
      api: 'openai-completions',
      baseUrl: 'https://api.example.test/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      hasApiKey: true,
      enabled: true,
      codingPlan: true,
      quota: { state: 'ok', label: 'ok' },
      models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', tier: 'reasoning' }],
    })

    const mockFetch: typeof fetch = async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"Step 1: check lock-free ring buffer. "}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"Step 2: verify memory ordering."}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"已验证无锁队列。"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"公式：\\\\(P = 1 - e^{-k}\\\\)"}}]}\n\n',
        'data: {"usage":{"prompt_tokens":120,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":60}}}\n\n',
        'data: [DONE]\n\n',
      ])

    const driver = new DshInProcessDriver({
      getProviders: () => store.listProviders(),
      secrets,
      fetchFn: mockFetch,
    })
    const service = new SwarmService({
      store,
      workspaces: new SwarmWorkspaceManager(path.join(tmp, 'wt')),
      router: new SwarmRouter({ endpoints: [] }),
      secrets,
      drivers: [driver],
      hibernateAfterIdleMs: 0,
    })

    const sseDeltas: Extract<SwarmSseEvent, { type: 'swarm.transcript_delta' }>[] = []
    service.subscribe((ev) => {
      if (ev.type === 'swarm.transcript_delta') sseDeltas.push(ev)
    })

    try {
      const { swarm } = await service.startSwarm({ task: 'Verify streaming CoT', workspacePath: tmp })
      await service.addMembers({
        swarmId: swarm.id,
        callerName: 'coordinator',
        name: 'reasoner',
        brief: 'Analyze ABA safety',
        workspace: 'inherit',
        target: 'dsh-in-process::deepseek-stream::deepseek-reasoner',
        dispatch: false,
      })

      await service.dispatchTurn(swarm.id, 'reasoner', 'Analyze ABA safety')

      // Verify live SSE delta frames arrived separately for thought & assistant
      expect(sseDeltas.some((d) => d.kind === 'thought' && d.delta.includes('Step 1'))).toBe(true)
      expect(sseDeltas.some((d) => d.kind === 'thought' && d.delta.includes('Step 2'))).toBe(true)
      expect(sseDeltas.some((d) => d.kind === 'assistant' && d.delta.includes('已验证无锁队列'))).toBe(true)

      // Verify SQLite coalesced streaming deltas into ONE thought row + ONE assistant row (both status='done')!
      const rows = service.listTranscript(swarm.id, 'reasoner')
      const thoughtRows = rows.filter((r) => r.kind === 'thought')
      const assistantRows = rows.filter((r) => r.kind === 'assistant')
      expect(thoughtRows).toHaveLength(1)
      expect(thoughtRows[0]!.text).toBe('Step 1: check lock-free ring buffer. Step 2: verify memory ordering.')
      expect(thoughtRows[0]!.status).toBe('done')
      expect(assistantRows).toHaveLength(1)
      expect(assistantRows[0]!.text).toContain('已验证无锁队列。')
      expect(assistantRows[0]!.status).toBe('done')

      // Verify member brief & tokens persisted
      const snap = service.getSnapshot(swarm.id)!
      const m = snap.members.find((x) => x.name === 'reasoner')!
      expect(m.brief).toBe('Analyze ABA safety')
      expect(m.inputTokens).toBe(120)
      expect(m.outputTokens).toBe(45)
      expect(m.cacheReadTokens).toBe(60)
    } finally {
      await service.dispose()
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('DshInProcessDriver streams Anthropic thinking_delta + text_delta + tool_use SSE', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-v040-anth-'))
    const store = new SwarmStore(path.join(tmp, 'swarms.sqlite'))
    const secrets = new SwarmSecretStore(path.join(tmp, 'secrets.json'))
    secrets.set('claude-plan', 'sk-ant-test')
    store.upsertProvider({
      id: 'claude-plan',
      presetId: 'anthropic-custom',
      displayName: 'Anthropic Stream',
      api: 'anthropic-messages',
      baseUrl: 'https://anth.example.test',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      hasApiKey: true,
      enabled: true,
      codingPlan: true,
      quota: { state: 'ok', label: 'ok' },
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6', tier: 'architect' }],
    })

    const mockFetch: typeof fetch = async () =>
      makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":300,"cache_read_input_tokens":150}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Inspecting AST diff... "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"No regressions found."}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_01","name":"bash"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"cmd\\":\\"pnpm test\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"All 16 tests green."}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":88}}\n\n',
      ])

    const driver = new DshInProcessDriver({
      getProviders: () => store.listProviders(),
      secrets,
      fetchFn: mockFetch,
    })

    const events: Array<{ kind: string; text: string; toolCallId?: string | null }> = []
    try {
      const res = await driver.runTurn({
        swarmId: 'sw_anth',
        memberName: 'auditor',
        sessionId: null,
        cwd: tmp,
        providerId: 'claude-plan',
        modelId: 'claude-opus-4-6',
        effort: 'high',
        capability: 'readOnly',
        prompt: 'Audit diff',
        onEvent: (ev) => events.push(ev),
      })
      expect(res.ok).toBe(true)
      expect(res.output).toBe('All 16 tests green.')
      expect(res.inputTokens).toBe(300)
      expect(res.outputTokens).toBe(88)
      expect(res.cacheReadTokens).toBe(150)
      expect(events.filter((e) => e.kind === 'thought').map((e) => e.text).join('')).toBe(
        'Inspecting AST diff... No regressions found.',
      )
      expect(events.some((e) => e.kind === 'tool_call' && e.toolCallId === 'toolu_01')).toBe(true)
    } finally {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('Host plugin bridges DSH agent/assistant-stream + session/event tool_result into coordinator transcript', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-v040-host-'))
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const disposers: Array<() => void | Promise<void>> = []
    let providedService: SwarmService | null = null

    applyHostPlugin(
      {
        provide: (_name, val) => {
          providedService = val as SwarmService
        },
        effect: (cb) => {
          const cleanup = cb()
          if (typeof cleanup === 'function') disposers.push(cleanup)
        },
        on: (event, fn) => {
          const arr = listeners.get(event) ?? []
          arr.push(fn)
          listeners.set(event, arr)
          return () => {
            const cur = listeners.get(event) ?? []
            listeners.set(event, cur.filter((x) => x !== fn))
          }
        },
      },
      {
        dbPath: path.join(tmp, 'swarms.sqlite'),
        worktreesRoot: path.join(tmp, 'wt'),
        hibernateAfterIdleMs: 0,
      },
    )

    try {
      expect(providedService).not.toBeNull()
      const service = providedService!
      const { swarm } = await service.startSwarm({
        task: 'Coordinate release',
        workspacePath: tmp,
        rootSessionId: 'sess-root-42',
      })

      // Simulate DSH emitting live reasoning-delta, tool_use, tool/result, and text-delta for rootSessionId
      for (const fn of listeners.get('agent/assistant-stream') ?? []) {
        fn({
          agent: { session: { id: 'sess-root-42' } },
          frame: { type: 'chunk', attemptId: 'att-1', chunk: { type: 'reasoning-delta', text: '正在拆解任务并分配小组...' } },
        })
        fn({
          agent: { session: { id: 'sess-root-42' } },
          frame: {
            type: 'chunk',
            attemptId: 'att-1',
            chunk: { type: 'block-end', block: { type: 'tool_use', id: 'tc-9', name: 'swarm_control', input: { action: 'create_squad' } } },
          },
        })
        fn({
          agent: { session: { id: 'sess-root-42' } },
          frame: { type: 'chunk', attemptId: 'att-1', chunk: { type: 'text-delta', text: '已拉起核心小组并行研发。' } },
        })
        fn({
          agent: { session: { id: 'sess-root-42' } },
          frame: { type: 'end', attemptId: 'att-1' },
        })
      }
      for (const fn of listeners.get('session/event') ?? []) {
        fn({ id: 'sess-root-42' }, { type: 'tool/result', data: { toolCallId: 'tc-9', toolName: 'swarm_control', content: '{"ok":true}' } })
      }

      const events = service.listTranscript(swarm.id, 'coordinator')
      expect(events.some((e) => e.kind === 'thought' && e.text.includes('正在拆解任务'))).toBe(true)
      expect(events.some((e) => e.kind === 'tool_call' && e.toolCallId === 'tc-9')).toBe(true)
      expect(events.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc-9')).toBe(true)
      expect(events.some((e) => e.kind === 'assistant' && e.text.includes('已拉起核心小组'))).toBe(true)
    } finally {
      for (const d of disposers) await d()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports POST /members/:name/message direct steering API & mergeTranscriptLists client coalescing', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-v040-api-'))
    const store = new SwarmStore(path.join(tmp, 'swarms.sqlite'))
    const secrets = new SwarmSecretStore(path.join(tmp, 'secrets.json'))
    const service = new SwarmService({
      store,
      workspaces: new SwarmWorkspaceManager(path.join(tmp, 'wt')),
      router: new SwarmRouter({ endpoints: [] }),
      secrets,
      drivers: [],
      hibernateAfterIdleMs: 0,
    })

    const handler = createSwarmHttpHandler({ service, standaloneBundlePath: path.join(tmp, 'none.js') })
    const server = http.createServer((req, res) => void handler(req, res))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port

    try {
      const { swarm } = await service.startSwarm({ task: 'API steer test', workspacePath: tmp })
      await service.addMembers({
        swarmId: swarm.id,
        callerName: 'coordinator',
        name: 'coder',
        brief: 'Write parser',
        workspace: 'inherit',
        target: 'dsh-in-process::deepseek::deepseek-chat',
        dispatch: false,
      })

      const resp = await fetch(`http://127.0.0.1:${port}/api/dsh-swarm/swarms/${swarm.id}/members/coder/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '请先补充边界测试用例' }),
      })
      expect(resp.status).toBe(200)
      const json = (await resp.json()) as { post: { text: string; mentions: string[] } }
      expect(json.post.text).toContain('@coder')
      expect(json.post.mentions).toContain('coder')

      // Verify client mergeTranscriptLists coalesces streaming updates cleanly by streamId/id
      const base: SwarmTranscriptEvent[] = [
        { id: 1, swarmId: swarm.id, memberName: 'coder', kind: 'thought', title: 'CoT', text: 'Part 1', streamId: 's1', status: 'streaming', createdAt: 100 },
      ]
      const live: SwarmTranscriptEvent[] = [
        { id: 1, swarmId: swarm.id, memberName: 'coder', kind: 'thought', title: 'CoT', text: 'Part 1 + Part 2', streamId: 's1', status: 'done', durationMs: 900, createdAt: 100 },
        { id: 2, swarmId: swarm.id, memberName: 'coder', kind: 'assistant', title: 'out', text: 'Done', streamId: 's2', status: 'done', createdAt: 200 },
      ]
      const merged = mergeTranscriptLists(base, live)
      expect(merged).toHaveLength(2)
      expect(merged[0]!.text).toBe('Part 1 + Part 2')
      expect(merged[0]!.status).toBe('done')
    } finally {
      server.close()
      await service.dispose()
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
