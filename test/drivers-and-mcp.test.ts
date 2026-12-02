import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import { AntigravityAcpDriver } from '../src/core/drivers/antigravity.ts'
import {
  buildClaudeCodeLaunchSpec,
  buildCodexLaunchSpec,
  createEphemeralConfigDir,
} from '../src/core/drivers/external-pilots.ts'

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
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
    } catch {
      // Best effort on Windows
    }
  }
})

describe('External Pilot Launch Specs & Zero-Pollution 0700 Temp Configs', () => {
  it('builds isolated Claude Code and Codex launch specs with Coding Plan overrides and cleans up temp dirs', () => {
    const tmp = createEphemeralConfigDir('claude-test')
    expect(existsSync(tmp.dir)).toBe(true)

    const claudeSpec = buildClaudeCodeLaunchSpec(
      '/usr/bin/claude',
      {
        swarmId: 'sw_1',
        memberName: 'worker-c',
        sessionId: 'claude-sess-42',
        cwd: tmp.dir,
        providerId: 'zhipu-coding',
        modelId: 'glm-4.7',
        effort: 'high',
        capability: 'readOnly',
        prompt: 'Audit API schema',
        providerOverride: {
          api: 'anthropic-messages',
          baseUrl: 'https://open.bigmodel.cn/api/anthropic',
          apiKey: 'secret-xyz',
        },
      },
      path.join(tmp.dir, 'mcp.json'),
    )
    expect(claudeSpec.args).toContain('--resume')
    expect(claudeSpec.args).toContain('claude-sess-42')
    expect(claudeSpec.args).toContain('plan')
    expect(claudeSpec.args).toContain('--mcp-config')
    expect(claudeSpec.env.ANTHROPIC_BASE_URL).toBe('https://open.bigmodel.cn/api/anthropic')
    expect(claudeSpec.env.ANTHROPIC_API_KEY).toBe('secret-xyz')

    const codexSpec = buildCodexLaunchSpec('/usr/bin/codex', {
      swarmId: 'sw_1',
      memberName: 'worker-x',
      sessionId: 'codex-sess-7',
      cwd: tmp.dir,
      providerId: 'openai',
      modelId: 'gpt-5.3-codex',
      effort: 'high',
      capability: 'readOnly',
      prompt: 'Review PR diff',
      mcp: {
        bridgeScriptPath: '/opt/dsh/lib/mcp-bridge.js',
        apiUrl: 'http://127.0.0.1:4199/api/dsh-swarm',
        token: 'tok-99',
      },
    })
    expect(codexSpec.args).toContain('resume')
    expect(codexSpec.args).toContain('codex-sess-7')
    expect(codexSpec.args).toContain('read-only')
    expect(codexSpec.args.some((a) => a.startsWith('mcp_servers.dsh_swarm='))).toBe(true)

    tmp.cleanup()
    expect(existsSync(tmp.dir)).toBe(false)
  })
})

describe('AntigravityAcpDriver (Persistent ACP Handshake, ReadOnly Gate, 0-RAM Hibernate & Cold session/load)', () => {
  it('completes initialize -> session/new -> readOnly permission denial -> hibernate -> cold session/load', async () => {
    const dir = makeDir('dsh-swarm-agy-')
    const tokenDir = path.join(dir, '.gemini', 'antigravity-acp')
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(
      path.join(tokenDir, 'acp_token.json'),
      JSON.stringify({
        refresh_token: 'mock-refresh',
        client_id: 'mock-client',
        project_id: 'mock-project',
      }),
      'utf8',
    )

    // Write a tiny real Node ACP server script
    const mockAcpPath = path.join(dir, 'mock-acp.mjs')
    writeFileSync(
      mockAcpPath,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let lastPermissionDecision = null;
let loadedSession = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
    return;
  }
  if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-sess-100' } }));
    return;
  }
  if (msg.method === 'session/load') {
    loadedSession = msg.params?.sessionId || null;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    return;
  }
  if (msg.method === 'session/set_model') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    return;
  }
  if (msg.method === 'session/prompt') {
    // Request a write permission first to test readOnly rejection!
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: 901,
      method: 'session/request_permission',
      params: {
        toolCall: { title: 'write_file', kind: 'edit' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      },
    }));
    // Wait briefly for permission response, then emit chunk + prompt result
    setTimeout(() => {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'perm=' + lastPermissionDecision + ';loaded=' + String(loadedSession) },
          },
        },
      }));
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 120, cacheReadTokens: 300 } },
      }));
    }, 30);
    return;
  }
  // Client response to our permission prompt
  if (msg.id === 901 && msg.result) {
    lastPermissionDecision = msg.result.outcome?.optionId || msg.result.outcome?.outcome || 'unknown';
  }
});
`,
      'utf8',
    )

    const mockFetch: typeof fetch = async (input) => {
      const urlStr = String(input)
      if (urlStr.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'mock-access-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          buckets: [
            { window: '5h', bucketId: 'primary-5h', remainingFraction: 0.72 },
            { window: 'weekly', bucketId: 'weekly-cap', remainingFraction: 0.85 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const driver = new AntigravityAcpDriver({
      home: dir,
      fetchFn: mockFetch,
      binaryPath: process.execPath,
      binaryArgs: [mockAcpPath],
    })

    const det = await driver.detect()
    expect(det.installed).toBe(true)
    expect(det.loggedIn).toBe(true)
    expect(det.quota.usedPercent).toBe(28)
    expect(det.quota.weeklyUsedPercent).toBe(15)

    // Turn 1 (readOnly): permission request for write_file MUST be rejected!
    const r1 = await driver.runTurn({
      swarmId: 'sw_acp',
      memberName: 'verifier-1',
      sessionId: null,
      cwd: dir,
      providerId: 'google',
      modelId: 'gemini-2.5-flash',
      effort: 'medium',
      capability: 'readOnly',
      prompt: 'Audit security',
    })
    expect(r1.ok).toBe(true)
    expect(r1.sessionId).toBe('agy-sess-100')
    expect(r1.output).toContain('perm=reject_once')
    expect(driver.activeSubprocessCount()).toBe(1)

    // Hibernate -> 0 active OS subprocesses!
    await driver.hibernate('sw_acp', 'verifier-1')
    expect(driver.activeSubprocessCount()).toBe(0)

    // Turn 2 (develop): cold resumes via `session/load` with sessionId 'agy-sess-100' and approves edit!
    const r2 = await driver.runTurn({
      swarmId: 'sw_acp',
      memberName: 'verifier-1',
      sessionId: r1.sessionId,
      cwd: dir,
      providerId: 'google',
      modelId: 'gemini-2.5-flash',
      effort: 'medium',
      capability: 'develop',
      prompt: 'Apply fix',
    })
    expect(r2.ok).toBe(true)
    expect(r2.output).toContain('loaded=agy-sess-100')
    expect(r2.output).toContain('perm=allow_once')

    await driver.stop('sw_acp', 'verifier-1')
    expect(driver.activeSubprocessCount()).toBe(0)
  })
})

describe('Built Stdio MCP Bridge (`lib/mcp-bridge.js`)', () => {
  it('handles initialize, tools/list, and forwards tools/call with internal auth header', async () => {
    let receivedCall: { tool?: string; memberName?: string; token?: string } = {}
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tool?: string; memberName?: string }
      receivedCall = {
        tool: body.tool,
        memberName: body.memberName,
        token: String(req.headers['x-dsh-swarm-token'] ?? ''),
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ posted: true, seq: 7 }))
    })
    servers.push(srv)
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const port = (srv.address() as { port: number }).port

    const bridgePath = path.resolve(process.cwd(), 'lib/mcp-bridge.js')
    const proc = spawn(process.execPath, [bridgePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        DSH_SWARM_API_URL: `http://127.0.0.1:${port}/api/dsh-swarm`,
        DSH_SWARM_ID: 'sw_mcp',
        DSH_SWARM_MEMBER: 'worker-mcp',
        DSH_SWARM_TOKEN: 'bridge-secret-1',
      },
    })

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
    const responses: Array<Record<string, unknown>> = []
    const waitForCount = (n: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${n} MCP responses`)), 5000)
        const check = () => {
          if (responses.length >= n) {
            clearTimeout(timer)
            resolve()
          }
        }
        rl.on('line', (line) => {
          if (!line.trim()) return
          responses.push(JSON.parse(line) as Record<string, unknown>)
          check()
        })
        check()
      })

    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
    proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'board_post', arguments: { text: '@coordinator done' } },
      })}\n`,
    )

    await waitForCount(3)
    proc.kill()

    expect((responses[0]!.result as { serverInfo: { name: string } }).serverInfo.name).toBe('dsh-plugin-swarm-mcp')
    const toolNames = ((responses[1]!.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)
    expect(toolNames).toEqual(['swarm_control', 'board_post', 'board_read', 'swarm_park'])
    expect(receivedCall).toEqual({
      tool: 'board_post',
      memberName: 'worker-mcp',
      token: 'bridge-secret-1',
    })
  })
})
