import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  resolveSwarmTargetFromDshModel,
  SwarmDshLlmAdapter,
  type DshStreamChunk,
} from '../src/core/dsh-llm-bridge.ts'
import type { SwarmExecutionDriver } from '../src/core/drivers/types.ts'
import { SwarmSecretStore } from '../src/core/providers.ts'
import { classifyModel } from '../src/core/router.ts'
import type { ConfiguredProvider, SwarmBackendKind, SwarmModelOption } from '../src/shared/types.ts'

const dirs: string[] = []
function makeDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function makeModel(backend: SwarmBackendKind, providerId: string, modelId: string, label: string): SwarmModelOption {
  return {
    target: `${backend}::${providerId}::${modelId}`,
    backend,
    providerId,
    providerLabel: providerId,
    modelId,
    modelLabel: label,
    efforts: ['medium', 'high', 'max'],
    readOnlySupported: true,
    profile: classifyModel({ backend, modelId, codingPlan: true, vision: true, efforts: ['medium', 'high', 'max'] }),
    quota: { state: 'ok', label: 'ok' },
  }
}

describe('v0.9.0 Native DSH ctx.llm Adapter Bridge (SwarmDshLlmAdapter)', () => {
  it('exposes Antigravity, ZCode, and configured API providers directly to DSH Model Selector and streams chunks cleanly', async () => {
    const dir = makeDir('dsh-llm-bridge-')
    const secrets = new SwarmSecretStore(path.join(dir, 'secrets.json'))
    const turns: Array<{ modelId: string; sessionId: string | null; prompt: string }> = []

    const agyModels = [
      makeModel('antigravity', 'google', 'gemini-4-carbon', 'Gemini 4 Carbon'),
      makeModel('antigravity', 'google', 'gemini-4-argon', 'Gemini 4 Argon'),
    ]
    const zcodeModels = [makeModel('zcode', 'zcode', 'GLM-5.4', 'GLM-5.4')]
    const configuredProviders: ConfiguredProvider[] = [
      {
        id: 'google-gemini',
        presetId: 'google-gemini',
        displayName: 'Google Gemini Official API',
        api: 'openai-completions',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKeyEnv: 'GEMINI_API_KEY',
        models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', tier: 'architect', vision: true, efforts: ['medium', 'high'] }],
        enabled: true,
        codingPlan: true,
        hasApiKey: true,
        quota: { state: 'ok', label: 'ok' },
      },
    ]

    const agyDriver: SwarmExecutionDriver = {
      backend: 'antigravity',
      displayName: 'Antigravity',
      category: 'acp',
      readOnlySupported: true,
      supportsResume: true,
      async detect() {
        return {
          backend: 'antigravity',
          displayName: 'Antigravity',
          category: 'acp',
          installed: true,
          loggedIn: true,
          binaryPath: 'mock',
          version: '1.0',
          installHint: '',
          loginHint: '',
          readOnlySupported: true,
          supportsResume: true,
          quota: { state: 'ok', label: 'ok' },
          modelsCount: agyModels.length,
        }
      },
      async listModels() {
        return agyModels
      },
      async runTurn(req) {
        turns.push({ modelId: req.modelId, sessionId: req.sessionId, prompt: req.prompt })
        req.onEvent?.({ kind: 'thought', text: '正在用 Gemini 4 Carbon 分析需求...' })
        req.onEvent?.({ kind: 'assistant', text: '你好！我是 Gemini 4 Carbon。' })
        return {
          ok: true,
          sessionId: 'agy-chat-42',
          output: '你好！我是 Gemini 4 Carbon。',
          inputTokens: 88,
          outputTokens: 32,
          cacheReadTokens: 0,
          durationMs: 20,
        }
      },
      async hibernate() {},
      async stop() {},
      activeSubprocessCount() {
        return 0
      },
    }

    const adapter = new SwarmDshLlmAdapter({
      getCatalog: async () => ({ models: [...agyModels, ...zcodeModels] }),
      getDriver: (b) => (b === 'antigravity' ? agyDriver : undefined),
      listConfiguredProviders: () => configuredProviders,
      secrets,
    })

    const routes = await adapter.refreshRoutes()
    expect(routes).toEqual(['swarm-antigravity', 'swarm-zcode', 'swarm-api-google-gemini'])
    expect(adapter.providerInfo('swarm-antigravity')).toEqual({ id: 'swarm-antigravity', name: 'Google Antigravity' })
    expect(adapter.providerInfo('swarm-zcode')).toEqual({ id: 'swarm-zcode', name: 'ZCode Coding Fleet' })

    const listed = await adapter.listModels('swarm-antigravity')
    expect(listed.map((m) => m.id)).toEqual(['gemini-4-carbon', 'gemini-4-argon'])

    const resolved = await adapter.resolveModel('swarm-antigravity', 'gemini-4-carbon')
    expect(resolved.name).toBe('Gemini 4 Carbon')
    expect(resolved.reasoning?.defaultEffort).toBe('high')
    expect(resolved.reasoning?.efforts.map((e) => e.id)).toEqual(['medium', 'high', 'max'])

    // 1. session-title fast-path must NOT invoke driver subprocess!
    const titleChunks: DshStreamChunk[] = []
    for await (const ch of adapter.stream({
      provider: 'swarm-antigravity',
      model: 'gemini-4-carbon',
      purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: '帮我优化星穹磁轨的游戏引擎性能' }] }],
    })) {
      titleChunks.push(ch)
    }
    expect(turns).toHaveLength(0)
    expect(titleChunks.some((c) => c.type === 'text-delta' && c.text.includes('星穹磁轨'))).toBe(true)

    // 2. Real pilot turn streams reasoning + text + usage + stop, and persists sessionId for turn 2!
    const chunks1: DshStreamChunk[] = []
    for await (const ch of adapter.stream({
      provider: 'swarm-antigravity',
      model: 'gemini-4-carbon',
      sessionId: 'dsh-sess-77',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    })) {
      chunks1.push(ch)
    }
    expect(turns).toHaveLength(1)
    expect(turns[0]!.sessionId).toBeNull()
    expect(chunks1.some((c) => c.type === 'reasoning-delta' && c.text.includes('Gemini 4 Carbon'))).toBe(true)
    expect(chunks1.some((c) => c.type === 'text-delta' && c.text.includes('我是 Gemini 4 Carbon'))).toBe(true)
    expect(chunks1[chunks1.length - 1]).toEqual({ type: 'finish', reason: { kind: 'stop' } })

    for await (const _ of adapter.stream({
      provider: 'swarm-antigravity',
      model: 'gemini-4-carbon',
      sessionId: 'dsh-sess-77',
      messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }],
    })) {
      // consume
    }
    expect(turns).toHaveLength(2)
    expect(turns[1]!.sessionId).toBe('agy-chat-42')

    // 3. Target resolution helper
    expect(resolveSwarmTargetFromDshModel('swarm-antigravity', 'gemini-4-carbon')).toBe('antigravity::google::gemini-4-carbon')
    expect(resolveSwarmTargetFromDshModel('swarm-zcode', 'GLM-5.4')).toBe('zcode::zcode::GLM-5.4')
    expect(resolveSwarmTargetFromDshModel('swarm-api-google-gemini', 'gemini-4-carbon')).toBe('dsh-in-process::google-gemini::gemini-4-carbon')
    expect(resolveSwarmTargetFromDshModel('deepseek-account', 'deepseek-chat')).toBeNull()
  })
})
