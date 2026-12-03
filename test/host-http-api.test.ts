import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../src/host/index.ts'
import { formatLatexToUnicode } from '../src/client/math-markdown.tsx'

const dirs: string[] = []
const servers: http.Server[] = []

function makeDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('Host Cordis Plugin + Authenticated HTTP/SSE API', () => {
  it('mounts Cordis tools (strict DSH schema), /swarm command, prompt section, REST endpoints, SSE events, and preview', async () => {
    const dir = makeDir('dsh-swarm-host-')
    const registeredTools: Array<Record<string, unknown>> = []
    const registeredCommands: Array<Record<string, unknown>> = []
    const registeredPrompts: Array<{ name: string; text: (c: { agent?: { session?: { id?: string } } }) => string }> = []
    let mountedHandler: ((req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>) | null = null
    const disposers: Array<() => void | Promise<void>> = []

    const srv = http.createServer((req, res) => {
      if (mountedHandler && req.url?.startsWith('/api/dsh-swarm')) {
        void mountedHandler(req, res)
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    servers.push(srv)
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const port = (srv.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}/api/dsh-swarm`

    const mockCtx: Record<string, unknown> = {
      effect: (cb: () => void | (() => void | Promise<void>)) => {
        const ret = cb()
        if (typeof ret === 'function') disposers.push(ret)
      },
      provide: (key: string, val: unknown) => {
        mockCtx[key] = val
      },
      tools: {
        register: (tool: Record<string, unknown>) => {
          registeredTools.push(tool)
          return () => {}
        },
      },
      commands: {
        register: (cmd: Record<string, unknown>) => {
          registeredCommands.push(cmd)
          return () => {}
        },
      },
      systemPrompt: {
        getSectionOrder: () => 420,
        section: (spec: { name: string; order: number; text: (c: { agent?: { session?: { id?: string } } }) => string }) => {
          registeredPrompts.push(spec)
          return () => {}
        },
      },
      webServer: {
        port,
        register: (route: { handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void> }) => {
          mountedHandler = route.handler
          return () => {
            mountedHandler = null
          }
        },
      },
      connection: {
        requestRejection: (req: http.IncomingMessage) => {
          if (req.headers['x-reject-test'] === '1') return 403
          return undefined
        },
      },
    }

    apply(mockCtx as never, {
      dbPath: path.join(dir, 'swarm.sqlite'),
      worktreesRoot: path.join(dir, 'wt'),
    })
    const service = mockCtx.swarm as { internalAuthToken: string }

    try {
      // 1. Verify strict DSH ToolDefinition JSON Schema contract on all 4 tools
      expect(registeredTools.map((t) => t.name)).toEqual(['swarm_control', 'board_post', 'board_read', 'swarm_park'])
      for (const tool of registeredTools) {
        const params = tool.parameters as { type?: string; properties?: Record<string, unknown> }
        const output = tool.output as { schema?: Record<string, unknown>; render?: unknown }
        expect(params.type).toBe('object')
        expect(params.properties).toBeDefined()
        expect(output.schema).toEqual({})
        expect(typeof output.render).toBe('function')
      }

      // 2. Verify /swarm command triggers swarm creation & agent.followup
      expect(registeredCommands).toHaveLength(1)
      const followups: unknown[] = []
      const cmdHandler = registeredCommands[0]!.handler as (inv: unknown) => Promise<{ kind: string; text: string }>
      const cmdRes = await cmdHandler({
        rawInput: '构建跨厂商测试任务',
        agent: {
          session: { id: 'sess_main_1' },
          cwd: dir,
          followup: (msg: unknown) => followups.push(msg),
        },
      })
      expect(cmdRes.kind).toBe('success')
      expect(followups).toHaveLength(1)

      // 2b. Verify `/swarm models` & `/swarm` direct autonomous Coordinator launch when pinned (bypassing DSH chat followup!)
      const swarmSvc = mockCtx.swarm as {
        setRoutingPolicy: (patch: { coordinatorTarget?: string | null }) => unknown
        dispatchTurn: (swarmId: string, memberName: string, prompt: string) => Promise<void>
      }
      const dispatchedCalls: Array<{ swarmId: string; memberName: string }> = []
      const origDispatch = swarmSvc.dispatchTurn.bind(swarmSvc)
      swarmSvc.dispatchTurn = async (sid: string, memberName: string) => {
        dispatchedCalls.push({ swarmId: sid, memberName })
      }
      try {
        swarmSvc.setRoutingPolicy({ coordinatorTarget: 'antigravity::google::gemini-4-carbon' })
        const pinnedCmdRes = await cmdHandler({
          rawInput: '直接用旗舰总控启动蜂群',
          agent: {
            session: { id: 'sess_main_2' },
            cwd: dir,
            followup: (msg: unknown) => followups.push(msg),
          },
        })
        expect(pinnedCmdRes.kind).toBe('success')
        expect(pinnedCmdRes.text).toMatch(/gemini[- ]4[- ]carbon/i)
        expect(followups).toHaveLength(1)
        expect(dispatchedCalls).toHaveLength(1)
        expect(dispatchedCalls[0]!.memberName).toBe('coordinator')

        const modelsRes = await cmdHandler({ rawInput: 'models', agent: { session: { id: 'sess_main_2' }, cwd: dir } })
        expect(modelsRes.kind).toBe('success')
        expect(modelsRes.text).toContain('L0 总控策略：antigravity::google::gemini-4-carbon')

        swarmSvc.setRoutingPolicy({ coordinatorTarget: null })
      } finally {
        swarmSvc.dispatchTurn = origDispatch
      }

      // 3. System prompt section activates for sess_main_1
      expect(registeredPrompts[0]!.text({ agent: { session: { id: 'sess_main_1' } } })).toContain('DSH Swarm')
      expect(registeredPrompts[0]!.text({ agent: { session: { id: 'unrelated_sess' } } })).toBe('')

      // 4. Auth rejection blocks untrusted requests, while internal token bypasses browser cookie gate
      const rejected = await fetch(`${baseUrl}/swarms`, { headers: { 'x-reject-test': '1' } })
      expect(rejected.status).toBe(403)
      const allowedInternal = await fetch(`${baseUrl}/swarms`, {
        headers: { 'x-reject-test': '1', 'x-dsh-swarm-token': service.internalAuthToken },
      })
      expect(allowedInternal.status).toBe(200)

      // 5. REST endpoints: list swarms, post message, memory read/write, catalog, patch yaml, preview HTML
      const listRes = (await (await fetch(`${baseUrl}/swarms`)).json()) as { swarms: Array<{ id: string }> }
      expect(listRes.swarms.length).toBeGreaterThanOrEqual(2)
      const swarmId = listRes.swarms[listRes.swarms.length - 1]!.id

      // Subscribe to SSE before posting to verify live event push
      const sseController = new AbortController()
      const sseRes = await fetch(`${baseUrl}/events`, { signal: sseController.signal })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      const firstChunk = await reader.read()
      expect(decoder.decode(firstChunk.value)).toContain('"type":"ready"')

      const postRes = await fetch(`${baseUrl}/swarms/${swarmId}/post`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: 'human', channel: 'exec', text: '@coordinator check status' }),
      })
      expect(postRes.status).toBe(200)

      const secondChunk = await reader.read()
      expect(decoder.decode(secondChunk.value)).toContain('"type":"swarm.post"')
      sseController.abort()

      // Memory write + read
      const memWrite = await fetch(`${baseUrl}/swarms/${swarmId}/memory`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', content: '# L0 Spec\n- Verified' }),
      })
      expect(memWrite.status).toBe(200)
      const memRead = (await (await fetch(`${baseUrl}/swarms/${swarmId}/memory?scope=global`)).json()) as { content: string }
      expect(memRead.content).toContain('# L0 Spec')

      // Save provider + export DSH YAML patch
      const saveProv = await fetch(`${baseUrl}/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'deepseek-official',
          presetId: 'deepseek-official',
          displayName: 'DeepSeek Official',
          api: 'openai-completions',
          baseUrl: 'https://api.deepseek.com/v1',
          models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', tier: 'reasoning' }],
        }),
      })
      expect(saveProv.status).toBe(200)
      const patchText = await (await fetch(`${baseUrl}/providers/patch`)).text()
      expect(patchText).toContain('deepseek-official')

      // Standalone Preview HTML
      const previewHtml = await (await fetch(`${baseUrl}/preview`)).text()
      expect(previewHtml).toContain('DSH Swarm Dashboard')

      // Nested-brace LaTeX rendering verification
      const renderedMath = formatLatexToUnicode('T_{\\text{recover}} = \\frac{S_{\\text{wal}}}{B_{\\text{seq}}} + \\mathcal{O}(N \\log N)')
      expect(renderedMath).toBe('T_recover = (S_wal) / (B_seq) + 𝒪(N log N)')
    } finally {
      for (const d of disposers) await d()
    }
  })
})
