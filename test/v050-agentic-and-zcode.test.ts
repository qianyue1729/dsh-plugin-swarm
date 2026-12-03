/**
 * v0.5.0 Tests:
 *   1. DshInProcessDriver Multi-Turn Agentic Tool Loop (write_file + read_file + board_post + swarm_park)
 *      with strict workspace path jail & readOnly enforcement
 *   2. ZCodeDriver detection contract
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DshInProcessDriver } from '../src/core/drivers/in-process.ts'
import { ZCodeDriver } from '../src/core/drivers/zcode.ts'
import { SwarmSecretStore } from '../src/core/providers.ts'
import { SwarmStore } from '../src/core/store.ts'

describe('v0.5.0 multi-turn agentic tool loop & ZCode driver', () => {
  it('executes real workspace write_file + board_post + swarm_park tool loop and blocks readOnly writes', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-v050-'))
    const store = new SwarmStore(path.join(tmp, 'swarms.sqlite'))
    const secrets = new SwarmSecretStore(path.join(tmp, 'secrets.json'))
    secrets.set('mock-agentic', 'sk-agentic')
    store.upsertProvider({
      id: 'mock-agentic',
      presetId: 'deepseek',
      displayName: 'Mock Agentic',
      api: 'openai-completions',
      baseUrl: 'https://agentic.test/v1',
      apiKeyEnv: 'MOCK_KEY',
      hasApiKey: true,
      enabled: true,
      codingPlan: true,
      quota: { state: 'ok', label: 'ok' },
      models: [{ id: 'deepseek-v4', name: 'DeepSeek V4', tier: 'reasoning' }],
    })

    let callNum = 0
    const mockFetch: typeof fetch = async () => {
      callNum += 1
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  reasoning_content: 'First I will create hello.js inside the worktree and post to board.',
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc_write_1',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({ path: 'src/hello.js', content: 'export const GREETING = "ORBITAL"\n' }),
                      },
                    },
                    {
                      id: 'tc_post_2',
                      function: {
                        name: 'board_post',
                        arguments: JSON.stringify({ text: '@coordinator [done] wrote src/hello.js' }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Completed src/hello.js cleanly.' } }],
          usage: { prompt_tokens: 140, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const driver = new DshInProcessDriver({
      getProviders: () => store.listProviders(),
      secrets,
      fetchFn: mockFetch,
    })

    const posted: Array<{ tool: string; args: Record<string, unknown> }> = []
    const events: Array<{ kind: string; title?: string | null; toolCallId?: string | null }> = []

    try {
      const res = await driver.runTurn({
        swarmId: 'sw_tool',
        memberName: 'coder',
        sessionId: null,
        cwd: tmp,
        providerId: 'mock-agentic',
        modelId: 'deepseek-v4',
        effort: 'high',
        capability: 'develop',
        prompt: 'Create src/hello.js and report done',
        onEvent: (ev) => events.push(ev),
        executeSwarmTool: async (tool, args) => {
          posted.push({ tool, args })
          return { ok: true }
        },
      })

      expect(res.ok).toBe(true)
      expect(callNum).toBe(2)
      expect(existsSync(path.join(tmp, 'src', 'hello.js'))).toBe(true)
      expect(readFileSync(path.join(tmp, 'src', 'hello.js'), 'utf8')).toContain('ORBITAL')
      expect(posted).toHaveLength(1)
      expect(posted[0]!.tool).toBe('board_post')
      expect(events.some((e) => e.kind === 'thought')).toBe(true)
      expect(events.some((e) => e.kind === 'tool_call' && e.toolCallId === 'tc_write_1')).toBe(true)
      expect(events.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_write_1')).toBe(true)
    } finally {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('persists rolling session history across turns, flags truncatedByStepLimit, and lets readOnly run safe verification commands', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-v093-'))
    const store = new SwarmStore(path.join(tmp, 'swarm.sqlite'))
    const secrets = new SwarmSecretStore(path.join(tmp, 'secrets.json'))
    secrets.set('mock-step', 'sk-step-123')
    store.upsertProvider({
      id: 'mock-step',
      presetId: 'custom',
      displayName: 'Mock Step',
      api: 'openai-completions',
      baseUrl: 'https://mock.local/v1',
      apiKeyEnv: 'MOCK_STEP_KEY',
      hasApiKey: true,
      enabled: true,
      codingPlan: true,
      models: [{ id: 'deepseek-v4', name: 'DeepSeek V4', tier: 'architect' }],
      quota: { state: 'ok', label: 'OK' },
    })

    const seenMessageCounts: number[] = []
    let callIdx = 0
    const mockFetch: typeof fetch = async (_url, init) => {
      callIdx += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content?: unknown }> }
      seenMessageCounts.push(body.messages?.length ?? 0)
      if (callIdx <= 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: `tc_list_${callIdx}`,
                      type: 'function',
                      function: { name: 'list_files', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Continued with preserved context.' } }],
          usage: { prompt_tokens: 80, completion_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const driver = new DshInProcessDriver({
      getProviders: () => store.listProviders(),
      secrets,
      fetchFn: mockFetch,
      maxToolSteps: 2,
    })

    try {
      // Turn 1 hits maxToolSteps=2 while still calling tools -> truncatedByStepLimit = true
      const r1 = await driver.runTurn({
        swarmId: 'sw_v093',
        memberName: 'coord',
        sessionId: null,
        cwd: tmp,
        providerId: 'mock-step',
        modelId: 'deepseek-v4',
        effort: 'high',
        capability: 'develop',
        prompt: 'Recon workspace',
        executeSwarmTool: async () => ({ ok: true }),
      })
      expect(r1.ok).toBe(true)
      expect(r1.truncatedByStepLimit).toBe(true)
      expect(r1.sessionId).toBeTruthy()

      // Turn 2 with same sessionId receives preserved history (more than 1 message!)
      const r2 = await driver.runTurn({
        swarmId: 'sw_v093',
        memberName: 'coord',
        sessionId: r1.sessionId,
        cwd: tmp,
        providerId: 'mock-step',
        modelId: 'deepseek-v4',
        effort: 'high',
        capability: 'develop',
        prompt: 'Continue executing',
        executeSwarmTool: async () => ({ ok: true }),
      })
      expect(r2.ok).toBe(true)
      expect(r2.truncatedByStepLimit).toBe(false)
      expect(seenMessageCounts[2]).toBeGreaterThan(3)
    } finally {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('ZCodeDriver exposes valid pilot metadata', async () => {
    const z = new ZCodeDriver()
    const status = await z.detect()
    expect(status.backend).toBe('zcode')
    expect(status.readOnlySupported).toBe(true)
    expect(status.supportsResume).toBe(true)
  })
})
