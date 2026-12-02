import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectSystemProxyEnv } from '../src/core/drivers/antigravity.ts'
import { CustomAcpDriver } from '../src/core/drivers/custom-acp.ts'
import type { SwarmExecutionDriver } from '../src/core/drivers/types.ts'
import { SwarmSecretStore } from '../src/core/providers.ts'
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
    makeModel('dsh-in-process', 'deepseek', 'deepseek-reasoner', true, false),
    makeModel('dsh-in-process', 'deepseek', 'deepseek-chat', true, false),
    makeModel('claude-code', 'anthropic', 'claude-sonnet-4-5', true, true),
    makeModel('codex', 'openai', 'gpt-5', true, true),
    makeModel('zcode', 'zcode-main', 'glm-4.7', true, true),
    makeModel('zcode', 'zcode-main', 'glm-4.5-air', true, false),
    makeModel('gemini-cli', 'google', 'gemini-2.5-pro', true, true),
    makeModel('gemini-cli', 'google', 'gemini-2.5-flash', true, true),
    makeModel('custom-acp', 'custom', 'my-coding-plan-pro', true, false),
  ]
}

function makeStubDriver(backend: SwarmBackendKind, models: SwarmModelOption[]): SwarmExecutionDriver {
  return {
    backend,
    displayName: backend,
    category: backend === 'dsh-in-process' ? 'in-process' : backend === 'claude-code' || backend === 'codex' || backend === 'zcode' ? 'cli' : 'acp',
    readOnlySupported: true,
    supportsResume: true,
    async detect() {
      return {
        backend,
        displayName: backend,
        category: backend === 'dsh-in-process' ? 'in-process' : 'acp',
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

describe('Routing Backend Allowlist, BYO API / CLI / ACP & CustomAcpDriver', () => {
  it('routes strictly within any user-selected allowedBackends subset across roles', async () => {
    const router = new SwarmRouter()
    const models = buildMixedCatalog()
    const allow: SwarmBackendKind[] = ['claude-code', 'gemini-cli', 'zcode']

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
    const dataDir = makeTempDir('dsh-swarm-oss-data-')
    const repoDir = makeTempDir('dsh-swarm-oss-repo-')
    const dbPath = path.join(dataDir, 'swarms.sqlite')
    const mixed = buildMixedCatalog()

    const drivers: SwarmExecutionDriver[] = [
      makeStubDriver('dsh-in-process', mixed.filter((m) => m.backend === 'dsh-in-process')),
      makeStubDriver('claude-code', mixed.filter((m) => m.backend === 'claude-code')),
      makeStubDriver('gemini-cli', mixed.filter((m) => m.backend === 'gemini-cli')),
    ]

    const store1 = new SwarmStore(dbPath)
    expect(store1.getRoutingPolicy()).toEqual({ allowedBackends: null })
    store1.setRoutingPolicy({ allowedBackends: ['claude-code', 'gemini-cli'] })
    expect(store1.getRoutingPolicy()).toEqual({ allowedBackends: ['claude-code', 'gemini-cli'] })
    store1.setRoutingPolicy({ allowedBackends: null })
    expect(store1.getRoutingPolicy()).toEqual({ allowedBackends: null })

    const service1 = new SwarmService({
      store: store1,
      workspaces: new SwarmWorkspaceManager(path.join(dataDir, 'worktrees')),
      router: new SwarmRouter(),
      secrets: new SwarmSecretStore(path.join(dataDir, 'secrets.json')),
      drivers,
    })

    service1.setRoutingPolicy(['claude-code', 'gemini-cli'])
    expect(service1.getRoutingPolicy()).toEqual({ allowedBackends: ['claude-code', 'gemini-cli'] })

    const { swarm } = await service1.startSwarm({
      title: 'BYO Allowlist Test',
      task: 'Verify strict backend allowlist',
      workspacePath: repoDir,
    })

    const routed = await service1.routeSubtask({
      swarmId: swarm.id,
      task: 'Write simple unit test helper quickly',
      role: 'worker',
    })
    expect(routed).not.toBeNull()
    expect(['claude-code', 'gemini-cli']).toContain(routed!.backend)

    const modelsTool = (await service1.executeSwarmTool(swarm.id, 'coordinator', 'swarm_control', {
      action: 'models',
    })) as { models: Array<{ backend: string; target: string }> }
    expect(modelsTool.models.length).toBeGreaterThan(0)
    expect(modelsTool.models.every((m) => m.backend === 'claude-code' || m.backend === 'gemini-cli')).toBe(true)

    await service1.dispose()
    store1.close()

    const store2 = new SwarmStore(dbPath)
    expect(store2.getRoutingPolicy()).toEqual({ allowedBackends: ['claude-code', 'gemini-cli'] })
    store2.close()
  })

  it('persists and detects CustomAcpDriver configuration cleanly', async () => {
    const dir = makeTempDir('dsh-swarm-custom-acp-')
    const cfgPath = path.join(dir, 'custom-acp.json')
    const driver = new CustomAcpDriver(cfgPath)

    expect(driver.getConfig()).toBeNull()
    const initial = await driver.detect()
    expect(initial.installed).toBe(false)

    const saved = driver.saveConfig({
      enabled: true,
      displayName: 'Local Coding Plan ACP',
      command: process.execPath,
      args: ['--version'],
      models: ['plan-pro', 'plan-fast'],
      readOnlySupported: true,
    })
    expect(saved?.displayName).toBe('Local Coding Plan ACP')

    const detected = await driver.detect()
    expect(detected.installed).toBe(true)
    expect(detected.modelsCount).toBe(2)

    const listed = await driver.listModels()
    expect(listed.map((m) => m.target)).toEqual([
      'custom-acp::custom::plan-pro',
      'custom-acp::custom::plan-fast',
    ])

    driver.saveConfig(null)
    const afterDisable = await driver.detect()
    expect(afterDisable.installed).toBe(false)
  })

  it('detectSystemProxyEnv forwards explicit proxy vars and sets localhost NO_PROXY', () => {
    const env = detectSystemProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('localhost')
  })
})
