import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectSystemProxyEnv } from '../src/core/drivers/antigravity.ts'
import type { SwarmExecutionDriver } from '../src/core/drivers/types.ts'
import { CODING_PLAN_PRESETS, SwarmSecretStore } from '../src/core/providers.ts'
import { SwarmRouter, classifyModel } from '../src/core/router.ts'
import { SwarmService } from '../src/core/service.ts'
import { SwarmStore } from '../src/core/store.ts'
import { SwarmWorkspaceManager } from '../src/core/workspace.ts'
import type { SwarmBackendKind, SwarmMemberRole, SwarmModelOption } from '../src/shared/types.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup lock
    }
  }
})

function makeModel(
  backend: SwarmBackendKind,
  providerId: string,
  modelId: string,
  codingPlan = true,
  vision = false,
): SwarmModelOption {
  return {
    target: `${backend}::${providerId}::${modelId}`,
    backend,
    providerId,
    providerLabel: providerId,
    modelId,
    modelLabel: `${modelId} (${backend})`,
    efforts: ['low', 'high', 'max'],
    readOnlySupported: true,
    profile: classifyModel({ backend, modelId, codingPlan, vision, efforts: ['low', 'high', 'max'] }),
    quota: { state: 'ok', label: 'ok' },
  }
}

function buildMixedCatalog(): SwarmModelOption[] {
  return [
    // In-process cheap/fast & flagship models that MUST be excluded when allowedBackends = ['zcode', 'antigravity']
    makeModel('dsh-in-process', 'deepseek', 'deepseek-v4-pro', true, false),
    makeModel('dsh-in-process', 'deepseek', 'deepseek-v4-flash', true, false),
    // ZCode models
    makeModel('zcode', 'zcode-main', 'glm-5.4-fast', true, false),
    makeModel('zcode', 'zcode-main', 'glm-5.4', true, true),
    makeModel('zcode', 'zcode-main', 'claude-opus-5', true, true),
    makeModel('zcode', 'zcode-main', 'k3.1-pro', true, true),
    // Antigravity models
    makeModel('antigravity', 'google', 'gemini-4-neon', true, true),
    makeModel('antigravity', 'google', 'gemini-4-carbon', true, true),
    makeModel('antigravity', 'google', 'gemini-3.8-flash', true, true),
  ]
}

function makeStubDriver(backend: SwarmBackendKind, models: SwarmModelOption[]): SwarmExecutionDriver {
  return {
    backend,
    displayName: backend,
    category: backend === 'dsh-in-process' ? 'in-process' : backend === 'antigravity' ? 'acp' : 'cli',
    readOnlySupported: true,
    supportsResume: true,
    async detect() {
      return {
        backend,
        displayName: backend,
        category: backend === 'dsh-in-process' ? 'in-process' : backend === 'antigravity' ? 'acp' : 'cli',
        installed: true,
        loggedIn: true,
        binaryPath: `/mock/${backend}`,
        version: '1.0.0',
        installHint: '',
        loginHint: '',
        readOnlySupported: true,
        supportsResume: true,
        quota: { state: 'ok', label: 'ok' },
        modelsCount: models.length,
      }
    },
    async listModels() {
      return models
    },
    async runTurn() {
      return {
        ok: true,
        sessionId: 'sess_stub',
        output: 'ok',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        durationMs: 10,
      }
    },
    async hibernate() {},
    async stop() {},
    activeSubprocessCount() {
      return 0
    },
  }
}

describe('v0.7.0 Strict Backend Routing Allowlist & Driver Helpers', () => {
  it('routes strictly within allowedBackends=["zcode","antigravity"] across all roles & vision tasks', async () => {
    const router = new SwarmRouter()
    const models = buildMixedCatalog()
    const allow: SwarmBackendKind[] = ['zcode', 'antigravity']

    const cases: Array<{ role: SwarmMemberRole; task: string }> = [
      { role: 'squad_lead', task: 'Design global distributed architecture and cross-module contracts' },
      { role: 'worker', task: 'Implement small unit test helper and minor CSS polish' },
      { role: 'verifier', task: 'Audit concurrency race condition and security boundary invariants' },
      { role: 'verifier', task: 'Inspect live browser screenshot layout and canvas WebGL visual QA' },
    ]

    for (const item of cases) {
      const decision = await router.route({
        task: item.task,
        role: item.role,
        models,
        allowedBackends: allow,
      })
      expect(decision, `role=${item.role}`).not.toBeNull()
      expect(allow).toContain(decision!.backend)
      expect(decision!.backend).not.toBe('dsh-in-process')
    }
  })

  it('persists routing policy in SQLite and enforces it in SwarmService routing & swarm_control', async () => {
    const dataDir = makeTempDir('dsh-swarm-v070-data-')
    const repoDir = makeTempDir('dsh-swarm-v070-repo-')
    const dbPath = path.join(dataDir, 'swarms.sqlite')
    const mixed = buildMixedCatalog()

    const drivers: SwarmExecutionDriver[] = [
      makeStubDriver('dsh-in-process', mixed.filter((m) => m.backend === 'dsh-in-process')),
      makeStubDriver('zcode', mixed.filter((m) => m.backend === 'zcode')),
      makeStubDriver('antigravity', mixed.filter((m) => m.backend === 'antigravity')),
    ]

    const store1 = new SwarmStore(dbPath)
    expect(store1.getRoutingPolicy()).toEqual({
      allowedBackends: null,
      coordinatorTarget: null,
      squadLeadTarget: null,
    })
    store1.setRoutingPolicy({
      allowedBackends: ['zcode', 'antigravity'],
      coordinatorTarget: 'antigravity::google::gemini-4-neon',
      squadLeadTarget: 'antigravity::google::gemini-4-neon',
    })
    expect(store1.getRoutingPolicy()).toEqual({
      allowedBackends: ['zcode', 'antigravity'],
      coordinatorTarget: 'antigravity::google::gemini-4-neon',
      squadLeadTarget: 'antigravity::google::gemini-4-neon',
    })
    store1.setRoutingPolicy({ allowedBackends: null, coordinatorTarget: null, squadLeadTarget: null })
    expect(store1.getRoutingPolicy()).toEqual({
      allowedBackends: null,
      coordinatorTarget: null,
      squadLeadTarget: null,
    })

    const service1 = new SwarmService({
      store: store1,
      workspaces: new SwarmWorkspaceManager(path.join(dataDir, 'worktrees')),
      router: new SwarmRouter(),
      secrets: new SwarmSecretStore(path.join(dataDir, 'secrets.json')),
      drivers,
    })

    service1.setRoutingPolicy(['zcode', 'antigravity'])
    expect(service1.getRoutingPolicy()).toEqual({
      allowedBackends: ['zcode', 'antigravity'],
      coordinatorTarget: null,
      squadLeadTarget: null,
    })

    // Test hierarchical role pinning: L0 Coordinator + L1/L2 MT Squad Leads pinned to Google flagship, while sector workers remain free!
    service1.setRoutingPolicy({
      allowedBackends: null,
      coordinatorTarget: 'antigravity::google::gemini-4-neon',
      squadLeadTarget: 'antigravity::google::gemini-4-neon',
    })

    const { swarm } = await service1.startSwarm({
      title: 'Hierarchical Google Flagship Test',
      task: 'Verify L0 Coordinator + L1/L2 MT leads use Google flagship while sector workers are free',
      workspacePath: repoDir,
    })
    const coord = swarm.members.find((m) => m.name === 'coordinator')!
    expect(coord.backend).toBe('antigravity')
    expect(coord.modelId).toBe('gemini-4-neon')

    const l1 = await service1.createSquad({
      swarmId: swarm.id,
      callerName: 'coordinator',
      squadId: 'alpha',
      title: 'Alpha Sector',
      goal: 'Core sector',
      workspace: 'inherit',
      dispatch: false,
    })
    expect(l1.lead.backend).toBe('antigravity')
    expect(l1.lead.modelId).toBe('gemini-4-neon')

    const l2 = await service1.createSquad({
      swarmId: swarm.id,
      callerName: l1.lead.name,
      squadId: 'alpha-sub',
      title: 'Alpha Sub-Sector (L2)',
      goal: 'Nested L2 sector',
      parentSquadId: 'alpha',
      workspace: 'inherit',
      dispatch: false,
    })
    expect(l2.lead.backend).toBe('antigravity')
    expect(l2.lead.modelId).toBe('gemini-4-neon')

    // Failover when primary pinned target is excluded -> switches to sibling Google flagship (gemini-4-carbon)!
    const leadFailover = await service1.routeSubtask({
      swarmId: swarm.id,
      task: 'Lead failover test',
      role: 'squad_lead',
      failover: true,
      excludeTargets: ['antigravity::google::gemini-4-neon'],
    })
    expect(leadFailover.backend).toBe('antigravity')
    expect(leadFailover.modelId).toBe('gemini-4-carbon')

    // Inside sector, worker is free to pick fast ZCode/DSH models!
    const sectorWorker = await service1.routeSubtask({
      swarmId: swarm.id,
      task: 'Write a quick unit test helper inside alpha sector',
      role: 'worker',
    })
    expect(sectorWorker.modelId).not.toBe('gemini-4-neon')

    // Re-lock sector allowlist to verify swarm_control({ action: 'models' }) filtering
    service1.setRoutingPolicy({ allowedBackends: ['zcode', 'antigravity'] })
    const modelsTool = (await service1.executeSwarmTool(swarm.id, 'coordinator', 'swarm_control', {
      action: 'models',
    })) as { models: Array<{ backend: string; target: string }> }
    expect(modelsTool.models.length).toBeGreaterThan(0)
    expect(modelsTool.models.every((m) => m.backend === 'zcode' || m.backend === 'antigravity')).toBe(true)
    expect(modelsTool.models.some((m) => m.backend === 'dsh-in-process')).toBe(false)

    await service1.dispose()
    store1.close()

    // Re-open fresh SQLite store to confirm persistence of all 3 fields
    const store2 = new SwarmStore(dbPath)
    expect(store2.getRoutingPolicy()).toEqual({
      allowedBackends: ['zcode', 'antigravity'],
      coordinatorTarget: 'antigravity::google::gemini-4-neon',
      squadLeadTarget: 'antigravity::google::gemini-4-neon',
    })
    store2.close()
  })

  it('detectSystemProxyEnv forwards explicit proxy vars and sets localhost NO_PROXY', () => {
    const env = detectSystemProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('localhost')
  })

  it('dispatches pinned external Coordinator directly via driver & wakes on @coordinator without DSH sessionId leak', async () => {
    const dataDir = makeTempDir('dsh-swarm-v082-data-')
    const repoDir = makeTempDir('dsh-swarm-v082-repo-')
    const dbPath = path.join(dataDir, 'swarms.sqlite')
    const mixed = buildMixedCatalog()

    const dispatchedTurns: Array<{ memberName: string; modelId: string; sessionId: string | null; prompt: string }> = []
    const antigravityModels = mixed.filter((m) => m.backend === 'antigravity')
    const antigravityDriver: SwarmExecutionDriver = {
      ...makeStubDriver('antigravity', antigravityModels),
      async runTurn(req) {
        dispatchedTurns.push({
          memberName: req.memberName,
          modelId: req.modelId,
          sessionId: req.sessionId,
          prompt: req.prompt,
        })
        return {
          ok: true,
          sessionId: 'agy-sess-1',
          output: '已收到任务，开始编排',
          inputTokens: 120,
          outputTokens: 45,
          cacheReadTokens: 0,
          durationMs: 25,
        }
      },
    }

    const store = new SwarmStore(dbPath)
    let dshFollowupWakes = 0
    const service = new SwarmService({
      store,
      workspaces: new SwarmWorkspaceManager(path.join(dataDir, 'worktrees')),
      router: new SwarmRouter(),
      secrets: new SwarmSecretStore(path.join(dataDir, 'secrets.json')),
      drivers: [
        makeStubDriver('dsh-in-process', mixed.filter((m) => m.backend === 'dsh-in-process')),
        makeStubDriver('zcode', mixed.filter((m) => m.backend === 'zcode')),
        antigravityDriver,
      ],
      onCoordinatorWake: async () => {
        dshFollowupWakes += 1
      },
    })

    service.setRoutingPolicy({
      coordinatorTarget: 'antigravity::google::gemini-4-carbon',
      squadLeadTarget: 'antigravity::google::gemini-4-carbon',
      allowedBackends: null,
    })

    const { swarm, coordinatorDispatched } = await service.startSwarm({
      task: '优化星穹磁轨引擎性能',
      workspacePath: repoDir,
      rootSessionId: 'dsh-chat-uuid-999',
      dispatchCoordinator: true,
    })

    expect(coordinatorDispatched).toBe(true)
    // Wait briefly for the fire-and-forget dispatchTurn promise to complete
    await new Promise((r) => setTimeout(r, 60))

    expect(dispatchedTurns.length).toBe(1)
    expect(dispatchedTurns[0]!.memberName).toBe('coordinator')
    expect(dispatchedTurns[0]!.modelId).toBe('gemini-4-carbon')
    // Must NEVER pass DSH's chat session UUID into external Antigravity ACP loadSession!
    expect(dispatchedTurns[0]!.sessionId).toBeNull()
    expect(dshFollowupWakes).toBe(0)

    // Subsequent @coordinator mention from human on #exec MUST wake the external Google Coordinator (reusing agy-sess-1)!
    service.postToBoard({
      swarmId: swarm.id,
      author: 'human',
      channel: 'exec',
      text: '@coordinator 请优先检查渲染帧率',
    })
    await new Promise((r) => setTimeout(r, 60))

    expect(dispatchedTurns.length).toBe(2)
    expect(dispatchedTurns[1]!.sessionId).toBe('agy-sess-1')
    expect(dshFollowupWakes).toBe(0)

    // Explicit model override via coordinatorTarget & error on unknown model
    const overrideRes = await service.startSwarm({
      task: '临时指定模型测试',
      workspacePath: repoDir,
      coordinatorTarget: 'gemini-4-neon',
      dispatchCoordinator: true,
    })
    await new Promise((r) => setTimeout(r, 60))
    const overrideCoord = overrideRes.swarm.members.find((m) => m.name === 'coordinator')!
    expect(overrideCoord.modelId).toBe('gemini-4-neon')
    expect(dispatchedTurns.some((t) => t.modelId === 'gemini-4-neon')).toBe(true)

    await expect(
      service.startSwarm({
        task: '不存在的模型',
        workspacePath: repoDir,
        coordinatorTarget: 'nonexistent-model-xyz',
        dispatchCoordinator: true,
      }),
    ).rejects.toThrow(/未找到匹配的模型/)

    await service.dispose()
    store.close()
  })

  it('includes Google Gemini Official API preset with Gemini 4 flagship models', () => {
    const geminiPreset = CODING_PLAN_PRESETS.find((p) => p.id === 'google-gemini')
    expect(geminiPreset).toBeDefined()
    expect(geminiPreset!.defaultBaseUrl).toContain('generativelanguage.googleapis.com')
    expect(geminiPreset!.defaultApiKeyEnv).toBe('GEMINI_API_KEY')
    expect(geminiPreset!.defaultModels.some((m) => m.id === 'gemini-4-carbon')).toBe(true)
  })

  it('auto-fails over Coordinator on Antigravity proxy/TLS outage to healthy flagship and cools down degraded backend', async () => {
    const dataDir = makeTempDir('dsh-swarm-v092-data-')
    const repoDir = makeTempDir('dsh-swarm-v092-repo-')
    const dbPath = path.join(dataDir, 'swarms.sqlite')
    const mixed = buildMixedCatalog()

    const fallbackCalls: Array<{ backend: string; modelId: string }> = []
    const failingAgyDriver: SwarmExecutionDriver = {
      ...makeStubDriver('antigravity', mixed.filter((m) => m.backend === 'antigravity')),
      async runTurn() {
        return {
          ok: false,
          sessionId: null,
          output: '',
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          durationMs: 50,
          error: 'Internal error（可能原因：本机代理访问 oauth2.googleapis.com:443 TLS 异常，请切换代理节点）',
        }
      },
    }
    const zcodeDriver: SwarmExecutionDriver = {
      ...makeStubDriver('zcode', mixed.filter((m) => m.backend === 'zcode')),
      async runTurn(req) {
        fallbackCalls.push({ backend: 'zcode', modelId: req.modelId })
        return {
          ok: true,
          sessionId: 'zc-failover-1',
          output: '备用旗舰已接管并完成首轮规划',
          inputTokens: 90,
          outputTokens: 40,
          cacheReadTokens: 0,
          durationMs: 30,
        }
      },
    }
    const inProcDriver: SwarmExecutionDriver = {
      ...makeStubDriver('dsh-in-process', mixed.filter((m) => m.backend === 'dsh-in-process')),
      async runTurn(req) {
        fallbackCalls.push({ backend: 'dsh-in-process', modelId: req.modelId })
        return {
          ok: true,
          sessionId: 'inproc-failover-1',
          output: '进程内旗舰已接管并完成首轮规划',
          inputTokens: 90,
          outputTokens: 40,
          cacheReadTokens: 0,
          durationMs: 30,
        }
      },
    }

    const store = new SwarmStore(dbPath)
    const secrets = new SwarmSecretStore(path.join(dataDir, 'secrets.json'))
    const service = new SwarmService({
      store,
      workspaces: new SwarmWorkspaceManager(path.join(dataDir, 'worktrees')),
      router: new SwarmRouter(),
      secrets,
      drivers: [inProcDriver, zcodeDriver, failingAgyDriver],
    })

    service.setRoutingPolicy({
      coordinatorTarget: 'antigravity::google::gemini-4-carbon',
      squadLeadTarget: 'antigravity::google::gemini-4-carbon',
      allowedBackends: null,
    })

    const { swarm } = await service.startSwarm({
      task: '测试代理断开时自动无缝熔断切换到备用旗舰',
      workspacePath: repoDir,
      dispatchCoordinator: true,
    })

    await new Promise((r) => setTimeout(r, 140))

    expect(service.isBackendDegraded('antigravity')).toBe(true)
    expect(fallbackCalls.length).toBe(1)
    expect(fallbackCalls[0]!.backend).not.toBe('antigravity')

    const snap = service.getSnapshot(swarm.id)!
    const coord = snap.members.find((m) => m.name === 'coordinator')!
    expect(coord.backend).not.toBe('antigravity')
    expect(coord.state).toBe('waiting')
    expect(snap.posts.some((p) => p.tags.includes('failover'))).toBe(true)

    // Newly spawned squad lead during cooldown immediately skips degraded antigravity!
    const sq = await service.createSquad({
      swarmId: swarm.id,
      callerName: 'coordinator',
      squadId: 'gameplay',
      title: 'Gameplay Sector',
      goal: 'Ship UI',
      workspace: 'inherit',
      dispatch: false,
    })
    expect(sq.lead.backend).not.toBe('antigravity')

    await service.dispose()
    store.close()
  })
})
