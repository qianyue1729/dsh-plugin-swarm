import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { renderKatexMathMl } from '../src/client/math-markdown.tsx'
import { computeMemberBirthSteps } from '../src/client/OrbitalGraph.tsx'
import type { DriverTurnRequest, DriverTurnResult, SwarmExecutionDriver } from '../src/core/drivers/types.ts'
import { SwarmSecretStore } from '../src/core/providers.ts'
import {
  computeQuotaForecast,
  formatResetCountdown,
  probeClaudeCodeQuota,
  probeCodexQuota,
  probeGeminiCliQuota,
} from '../src/core/quota-probes.ts'
import { SwarmRouter, classifyModel } from '../src/core/router.ts'
import { SwarmService } from '../src/core/service.ts'
import { SwarmStore } from '../src/core/store.ts'
import { SwarmWorkspaceManager } from '../src/core/workspace.ts'
import { createSwarmHttpHandler } from '../src/host/http-api.ts'
import type { PilotDetectionStatus, SwarmBackendKind, SwarmModelOption } from '../src/shared/types.ts'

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
      // Best effort
    }
  }
})

class ScriptedDriver implements SwarmExecutionDriver {
  readonly backend: SwarmBackendKind
  readonly displayName: string
  readonly category = 'acp' as const
  readonly readOnlySupported = true
  readonly supportsResume = true
  readonly models: SwarmModelOption[]
  readonly handler: (req: DriverTurnRequest) => Promise<DriverTurnResult>

  constructor(
    backend: SwarmBackendKind,
    modelIds: string[],
    handler: (req: DriverTurnRequest) => Promise<DriverTurnResult>,
  ) {
    this.backend = backend
    this.displayName = backend
    this.handler = handler
    this.models = modelIds.map((id) => ({
      target: `${backend}::${backend}::${id}`,
      backend,
      providerId: backend,
      providerLabel: backend.toUpperCase(),
      modelId: id,
      modelLabel: id,
      efforts: ['medium', 'high'],
      readOnlySupported: true,
      profile: classifyModel({ backend, modelId: id, codingPlan: true }),
      quota: { state: 'ok', usedPercent: 15, weeklyUsedPercent: 20 },
    }))
  }

  async detect(): Promise<PilotDetectionStatus> {
    return {
      backend: this.backend,
      displayName: this.displayName,
      category: 'acp',
      installed: true,
      loggedIn: true,
      binaryPath: '/mock',
      version: '1.0',
      installHint: '',
      loginHint: '',
      readOnlySupported: true,
      supportsResume: true,
      quota: { state: 'ok', usedPercent: 15 },
      modelsCount: this.models.length,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    return this.models
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    return this.handler(req)
  }

  async hibernate(): Promise<void> {}
  async stop(): Promise<void> {}
  activeSubprocessCount(): number {
    return 0
  }
}

describe('v0.3.0 P0: Coordinator Auto-Wake, 429 Auto-Failover, paused_quota & Interactive Approval Gate', () => {
  it('auto-wakes Coordinator via onCoordinatorWake, fails over on 429, pauses on full exhaustion, and gates interactive approvals', async () => {
    const dir = makeDir('dsh-swarm-v030-')
    const store = new SwarmStore(path.join(dir, 'swarm.sqlite'))
    const workspaces = new SwarmWorkspaceManager(path.join(dir, 'wt'))
    const router = new SwarmRouter()
    const secrets = new SwarmSecretStore(path.join(dir, 'secrets.json'))

    const coordWakes: Array<{ rootSessionId: string; prompt: string; unreadCount: number }> = []
    let failoverSuccessCount = 0
    let approvalDecisionSeen: string | null = null

    // Primary driver always returns HTTP 429 rate limit
    const rateLimitedDriver = new ScriptedDriver('claude-code', ['claude-sonnet-4-6'], async (req) => {
      req.onEvent?.({ kind: 'status', title: 'Claude', text: 'Attempting turn...' })
      return {
        ok: false,
        sessionId: req.sessionId,
        output: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationMs: 12,
        error: 'HTTP 429 rate_limit_exceeded: 5h quota exhausted',
      }
    })

    // Backup driver succeeds after emitting live transcript + interactive approval request!
    const backupDriver = new ScriptedDriver('antigravity', ['gemini-2.5-pro'], async (req) => {
      req.onEvent?.({ kind: 'thought', text: 'Analyzing payment state machine...' })
      req.onEvent?.({ kind: 'tool_call', title: 'write_file', text: '{"path":"fsm.ts"}' })
      if (req.onApprovalRequest) {
        approvalDecisionSeen = await req.onApprovalRequest({
          toolName: 'write_file',
          kind: 'edit',
          summary: 'write_file fsm.ts (+42/-3)',
        })
      }
      failoverSuccessCount += 1
      return {
        ok: true,
        sessionId: 'agy-backup-1',
        output: 'Failover succeeded after approval.',
        inputTokens: 900,
        outputTokens: 250,
        cacheReadTokens: 400,
        durationMs: 25,
      }
    })

    const service = new SwarmService({
      store,
      workspaces,
      router,
      secrets,
      drivers: [rateLimitedDriver, backupDriver],
      approvalMode: 'ask',
      hibernateAfterIdleMs: 60_000,
      onCoordinatorWake: (ev) => {
        coordWakes.push({ rootSessionId: ev.rootSessionId, prompt: ev.prompt, unreadCount: ev.unreadCount })
      },
    })

    try {
      const { swarm } = await service.startSwarm({
        title: 'Auto-Failover & Approval Test',
        task: 'Test unattended closed loop',
        workspacePath: dir,
        rootSessionId: 'dsh_coord_sess_99',
      })

      // Spawn worker explicitly on rateLimitedDriver -> triggers 429 -> auto-failover to backupDriver -> pauses in `awaiting`!
      await service.addMembers({
        swarmId: swarm.id,
        callerName: 'coordinator',
        name: 'worker-pay',
        brief: 'Implement payment FSM',
        workspace: 'inherit',
        target: 'claude-code::claude-code::claude-sonnet-4-6',
        dispatch: true,
      })

      // Wait briefly for 429 failover -> backupDriver -> awaiting approval
      for (let i = 0; i < 40; i += 1) {
        const m = store.getMember(swarm.id, 'worker-pay')
        if (m?.state === 'awaiting') break
        await new Promise((r) => setTimeout(r, 20))
      }

      const awaitingMember = store.getMember(swarm.id, 'worker-pay')!
      expect(awaitingMember.state).toBe('awaiting')
      expect(awaitingMember.backend).toBe('antigravity')
      expect(awaitingMember.lastRoute?.source).toBe('failover')
      expect(awaitingMember.pendingApproval?.toolName).toBe('write_file')

      // Approve interactively -> unblocks turn -> posts @coordinator -> triggers Coordinator Auto-Wake!
      service.resolveMemberApproval(swarm.id, 'worker-pay', 'allow')

      for (let i = 0; i < 40; i += 1) {
        if (coordWakes.length > 0 && failoverSuccessCount > 0) break
        await new Promise((r) => setTimeout(r, 20))
      }

      expect(approvalDecisionSeen).toBe('allow')
      expect(failoverSuccessCount).toBe(1)
      expect(coordWakes.length).toBeGreaterThanOrEqual(1)
      expect(coordWakes[0]!.rootSessionId).toBe('dsh_coord_sess_99')
      expect(coordWakes[0]!.prompt).toContain('Failover succeeded after approval.')

      // Verify live transcript events were captured across failover + approval
      const trace = service.listTranscript(swarm.id, 'worker-pay')
      expect(trace.some((e) => e.kind === 'thought')).toBe(true)
      expect(trace.some((e) => e.kind === 'tool_call' && e.title === 'write_file')).toBe(true)
      expect(trace.some((e) => e.kind === 'approval')).toBe(true)

      const snap = service.getSnapshot(swarm.id)!
      expect(snap.telemetry.failovers).toBeGreaterThanOrEqual(1)
      expect(snap.posts.some((p) => p.tags.includes('failover'))).toBe(true)
    } finally {
      await service.dispose()
      store.close()
    }
  })

  it('pauses in paused_quota when no alternate healthy model exists', async () => {
    const dir = makeDir('dsh-swarm-pq-')
    const store = new SwarmStore(path.join(dir, 'swarm.sqlite'))
    const workspaces = new SwarmWorkspaceManager(path.join(dir, 'wt'))
    const router = new SwarmRouter()
    const secrets = new SwarmSecretStore(path.join(dir, 'secrets.json'))

    const onlyLimited = new ScriptedDriver('codex', ['gpt-5-codex'], async () => ({
      ok: false,
      sessionId: null,
      output: '',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      durationMs: 10,
      error: '429 usage limit exhausted',
    }))

    const service = new SwarmService({ store, workspaces, router, secrets, drivers: [onlyLimited] })
    try {
      const { swarm } = await service.startSwarm({ task: 'Quota pause test', workspacePath: dir })
      await service.addMembers({
        swarmId: swarm.id,
        callerName: 'coordinator',
        name: 'worker-only',
        brief: 'Run build',
        workspace: 'inherit',
        target: 'codex::codex::gpt-5-codex',
        dispatch: true,
      })
      for (let i = 0; i < 30; i += 1) {
        if (store.getMember(swarm.id, 'worker-only')?.state === 'paused_quota') break
        await new Promise((r) => setTimeout(r, 20))
      }
      const m = store.getMember(swarm.id, 'worker-only')!
      expect(m.state).toBe('paused_quota')
      expect(m.quotaError).toContain('429')
    } finally {
      await service.dispose()
      store.close()
    }
  })
})

describe('v0.3.0 P1/P2: 5-Vendor Quota Probes, Pace Forecast, True KaTeX MathML, Organic Growth & Workspace-Jailed File API', () => {
  it('probes Claude Code, Codex, and Gemini CLI quotas + computes pace forecast & reset countdown', async () => {
    const home = makeDir('dsh-swarm-qhome-')
    mkdirSync(path.join(home, '.claude'), { recursive: true })
    mkdirSync(path.join(home, '.codex'), { recursive: true })
    mkdirSync(path.join(home, '.gemini'), { recursive: true })

    writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-c' } }))
    writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-x', account_id: 'acc-1' } }))
    writeFileSync(path.join(home, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: 'tok-g' }))

    const in2Hours = new Date(Date.now() + 2 * 3600_000 + 15 * 60_000).toISOString()

    const claudeQ = await probeClaudeCodeQuota(home, async () =>
      new Response(JSON.stringify({ five_hour: { utilization: 84, resets_at: in2Hours }, seven_day: { utilization: 40 } }), { status: 200 }),
    )
    expect(claudeQ.state).toBe('tight')
    expect(claudeQ.usedPercent).toBe(84)
    expect(claudeQ.weeklyUsedPercent).toBe(40)
    expect(claudeQ.forecast?.pace).toBe('elevated')
    expect(claudeQ.forecast?.resetInText).toContain('h')

    const codexQ = await probeCodexQuota(home, async () =>
      new Response(
        JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 32, reset_at: Math.floor(Date.now() / 1000) + 7200 },
            secondary_window: { used_percent: 18 },
          },
        }),
        { status: 200 },
      ),
    )
    expect(codexQ.state).toBe('ok')
    expect(codexQ.usedPercent).toBe(32)
    expect(codexQ.forecast?.pace).toBe('safe')

    const geminiQ = await probeGeminiCliQuota(home, async () =>
      new Response(JSON.stringify({ buckets: [{ remainingFraction: 0.04, resetTime: in2Hours }] }), { status: 200 }),
    )
    expect(geminiQ.usedPercent).toBe(96)
    expect(geminiQ.forecast?.pace).toBe('critical')
    expect(formatResetCountdown(in2Hours)).toContain('后重置')
    expect(computeQuotaForecast({ state: 'exhausted', usedPercent: 100 }).pace).toBe('critical')
  })

  it('renders complex LaTeX fractions & matrices via KaTeX MathML and computes monotonic organic growth birth steps', () => {
    const mathml = renderKatexMathMl(
      'T_{\\text{recover}} = \\frac{S_{\\text{wal}}}{B_{\\text{seq}}} + \\det\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
      true,
    )
    expect(mathml).not.toBeNull()
    expect(mathml).toContain('<math')
    expect(mathml).toContain('<mfrac>')
    expect(mathml).toContain('<mtable')

    const births = computeMemberBirthSteps(
      [
        { name: 'coordinator', role: 'coordinator', parentName: null, createdAt: 1000 } as never,
        { name: 'lead-a', role: 'squad_lead', parentName: 'coordinator', createdAt: 2000 } as never,
        { name: 'worker-1', role: 'worker', parentName: 'lead-a', createdAt: 3000 } as never,
      ],
      [
        { seq: 1, author: 'human', mentions: ['coordinator'], createdAt: 1000 } as never,
        { seq: 2, author: 'coordinator', mentions: ['lead-a'], createdAt: 2000 } as never,
        { seq: 3, author: 'lead-a', mentions: ['worker-1'], createdAt: 3000 } as never,
      ],
    )
    expect(births.coordinator).toBe(0)
    expect(births['lead-a']).toBe(1)
    expect(births['worker-1']).toBe(2)
  })

  it('serves workspace-jailed PNG screenshots while blocking path traversal and non-image files', async () => {
    const dir = makeDir('dsh-swarm-shot-')
    const store = new SwarmStore(path.join(dir, 'swarm.sqlite'))
    const workspaces = new SwarmWorkspaceManager(path.join(dir, 'wt'))
    const router = new SwarmRouter()
    const secrets = new SwarmSecretStore(path.join(dir, 'secrets.json'))
    const service = new SwarmService({ store, workspaces, router, secrets, drivers: [] })

    // Write a tiny valid 1x1 PNG + a non-image file inside workspace
    const pngPath = path.join(dir, 'qa-shot.png')
    writeFileSync(
      pngPath,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b0AAAAASUVORK5CYII=', 'base64'),
    )
    writeFileSync(path.join(dir, 'secret.ts'), 'export const k = 1', 'utf8')

    const handler = createSwarmHttpHandler({ service })
    const srv = http.createServer((req, res) => void handler(req, res))
    servers.push(srv)
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const port = (srv.address() as { port: number }).port

    try {
      const { swarm } = await service.startSwarm({ task: 'Screenshot API test', workspacePath: dir })

      // Valid workspace PNG -> 200 image/png
      const okRes = await fetch(`http://127.0.0.1:${port}/api/dsh-swarm/swarms/${swarm.id}/file?path=qa-shot.png`)
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('content-type')).toBe('image/png')

      // Traversal outside workspace -> 403
      const travRes = await fetch(`http://127.0.0.1:${port}/api/dsh-swarm/swarms/${swarm.id}/file?path=../../windows/win.ini`)
      expect(travRes.status).toBe(403)

      // Non-image source file inside workspace -> 415
      const tsRes = await fetch(`http://127.0.0.1:${port}/api/dsh-swarm/swarms/${swarm.id}/file?path=secret.ts`)
      expect(tsRes.status).toBe(415)

      // Retro endpoint creates `[retro-required]` post
      const retroRes = await fetch(`http://127.0.0.1:${port}/api/dsh-swarm/swarms/${swarm.id}/retro`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Check concurrency bottleneck' }),
      })
      expect(retroRes.status).toBe(200)
      const retroJson = (await retroRes.json()) as { post: { tags: string[] } }
      expect(retroJson.post.tags).toContain('retro-required')
    } finally {
      await service.dispose()
      store.close()
    }
  })
})
