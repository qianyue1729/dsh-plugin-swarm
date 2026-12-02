import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CODING_PLAN_PRESETS,
  probeZhipuCodingQuota,
  renderDshPiAiPatchYaml,
  SwarmSecretStore,
  testProviderConnectivity,
} from '../src/core/providers.ts'
import { SwarmRouter, classifyModel } from '../src/core/router.ts'
import type { ConfiguredProvider, SwarmModelOption } from '../src/shared/types.ts'

const servers: http.Server[] = []
const dirs: string[] = []

function makeOption(overrides: Partial<SwarmModelOption> & { target: string; modelId: string }): SwarmModelOption {
  const [backend, providerId] = overrides.target.split('::')
  return {
    backend: (overrides.backend ?? backend ?? 'dsh-in-process') as SwarmModelOption['backend'],
    providerId: overrides.providerId ?? providerId ?? 'deepseek',
    providerLabel: overrides.providerLabel ?? 'Test Provider',
    modelLabel: overrides.modelLabel ?? overrides.modelId,
    efforts: overrides.efforts ?? ['medium', 'high'],
    readOnlySupported: overrides.readOnlySupported ?? true,
    profile:
      overrides.profile ??
      classifyModel({
        backend: (overrides.backend ?? backend ?? 'dsh-in-process') as SwarmModelOption['backend'],
        modelId: overrides.modelId,
        codingPlan: true,
      }),
    quota: overrides.quota ?? { state: 'ok', usedPercent: 10, weeklyUsedPercent: 15 },
    ...overrides,
  }
}

async function startMockServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  const srv = http.createServer(handler)
  servers.push(srv)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const addr = srv.address() as { port: number }
  return `http://127.0.0.1:${addr.port}`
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

describe('SwarmRouter (Local 4B + Pareto Fallback + Online EMA + Spillover)', () => {
  const catalog: SwarmModelOption[] = [
    makeOption({ target: 'antigravity::antigravity::claude-opus-4-1', modelId: 'claude-opus-4-1' }),
    makeOption({ target: 'dsh-in-process::deepseek::deepseek-reasoner', modelId: 'deepseek-reasoner' }),
    makeOption({ target: 'dsh-in-process::zhipu::glm-4.7', modelId: 'glm-4.7' }),
    makeOption({ target: 'dsh-in-process::zhipu::glm-4.5-air', modelId: 'glm-4.5-air' }),
    makeOption({
      target: 'antigravity::antigravity::gemini-2.5-flash',
      modelId: 'gemini-2.5-flash',
      profile: { tier: 'vision_qa', vision: true, codingPlan: false, strengths: ['vision'], bestFor: 'UI QA' },
    }),
  ]

  it('calls local 4B endpoint when healthy, caches for 60s, and respects vision/MT filters', async () => {
    let calls = 0
    const base = await startMockServer((req, res) => {
      calls += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ tier: 'reasoning', confidence: 0.91, reason: 'multi-module logic' }))
    })

    const router = new SwarmRouter({ endpoints: [base] })
    const d1 = await router.route({
      task: 'Implement consensus Raft log compaction',
      role: 'worker',
      models: catalog,
    })
    expect(d1.source).toBe('local-4b')
    expect(d1.tier).toBe('reasoning')
    expect(calls).toBe(1)

    // Identical query within 60s hits cache without another HTTP call
    const d2 = await router.route({
      task: 'Implement consensus Raft log compaction',
      role: 'worker',
      models: catalog,
    })
    expect(calls).toBe(1)
    expect(d2.target).toBe(d1.target)

    // Vision task forces vision-capable model
    const dv = await router.route({
      task: 'Inspect screenshot of layout alignment',
      requiresVision: true,
      models: catalog,
    })
    expect(dv.modelId).toBe('gemini-2.5-flash')

    // Squad Lead (MT) selects flagship architect/reasoning cohort
    const dLead = await router.route({
      task: 'Lead core runtime squad',
      role: 'squad_lead',
      models: catalog,
    })
    expect(['architect', 'reasoning']).toContain(dLead.tier)
  })

  it('falls back deterministically with 30s cooldown when local 4B is unreachable and applies spillover + EMA', async () => {
    const router = new SwarmRouter({ endpoints: ['http://127.0.0.1:1'] })
    const d1 = await router.route({
      task: 'Fix small typo in readme',
      models: catalog,
    })
    expect(d1.source).toBe('pareto-fallback')
    expect(router.status().cooldownUntil).not.toBeNull()

    // Penalize a target via Online EMA and verify score drops
    router.recordOutcome('dsh-in-process::zhipu::glm-4.5-air', false, 1500)
    router.recordOutcome('dsh-in-process::zhipu::glm-4.5-air', false, 1600)
    expect(router.calibrationSnapshot()['dsh-in-process::zhipu::glm-4.5-air']!.scoreDelta).toBeLessThan(0)

    // Saturate primary bucket and verify spillover triggers to another bucket
    const dSpill = await router.route({
      task: 'Write unit tests for parser',
      models: catalog,
      activeByBucket: { 'dsh-in-process:zhipu': 5 },
    })
    expect(dSpill.bucket).not.toBe('dsh-in-process:zhipu')
  })
})

describe('Multi-Vendor Coding Plan Presets, Secrets, Connectivity & Zhipu Quota Probe', () => {
  it('persists secrets cleanly, renders DSH llm-pi-ai YAML patch, and probes connectivity + quota', async () => {
    expect(CODING_PLAN_PRESETS.length).toBeGreaterThanOrEqual(8)

    const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-sec-'))
    dirs.push(dir)
    const secrets = new SwarmSecretStore(path.join(dir, 'secrets.json'))
    secrets.set('zhipu-coding', 'test-key-123')
    expect(secrets.get('zhipu-coding')).toBe('test-key-123')

    const mockUrl = await startMockServer((req, res) => {
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'glm-4.7' }, { id: 'glm-4.5-air' }] }))
        return
      }
      if (req.url?.includes('/monitor/usage/quota/limit')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            data: {
              limits: [
                { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 28 },
                { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 14 },
              ],
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    const provider: ConfiguredProvider = {
      id: 'zhipu-coding',
      presetId: 'zhipu-coding-plan',
      displayName: '智谱 GLM Coding Plan',
      api: 'openai-completions',
      baseUrl: `${mockUrl}/api/coding/paas/v4`,
      apiKeyEnv: 'ZHIPU_CODING_API_KEY',
      hasApiKey: true,
      models: [{ id: 'glm-4.7', name: 'GLM-4.7', tier: 'reasoning' }],
      enabled: true,
      codingPlan: true,
      quota: { state: 'provider' },
    }

    const conn = await testProviderConnectivity(provider, 'test-key-123')
    expect(conn.ok).toBe(true)
    expect(conn.discoveredModels).toContain('glm-4.7')

    const quota = await probeZhipuCodingQuota(
      'https://open.bigmodel.cn/api/coding/paas/v4',
      'test-key-123',
      async () =>
        new Response(
          JSON.stringify({
            data: {
              limits: [
                { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 28 },
                { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 14 },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    )
    expect(quota.state).toBe('ok')
    expect(quota.usedPercent).toBe(28)
    expect(quota.weeklyUsedPercent).toBe(14)

    const yaml = renderDshPiAiPatchYaml([provider])
    expect(yaml).toContain('@deepseek-ai/dsh-llm-pi-ai')
    expect(yaml).toContain('zhipu-coding:')
    expect(yaml).toContain('ZHIPU_CODING_API_KEY')
  })
})
