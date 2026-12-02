import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DriverTurnRequest, DriverTurnResult, SwarmExecutionDriver } from '../src/core/drivers/types.ts'
import { SwarmSecretStore } from '../src/core/providers.ts'
import { SwarmRouter, classifyModel } from '../src/core/router.ts'
import { SwarmService } from '../src/core/service.ts'
import { SwarmStore } from '../src/core/store.ts'
import { SwarmWorkspaceManager } from '../src/core/workspace.ts'
import type { PilotDetectionStatus, SwarmBackendKind, SwarmModelOption } from '../src/shared/types.ts'

class MockDriver implements SwarmExecutionDriver {
  readonly backend: SwarmBackendKind
  readonly displayName: string
  readonly category = 'acp' as const
  readonly readOnlySupported = true
  readonly supportsResume = true
  readonly models: SwarmModelOption[]
  readonly turnCalls: DriverTurnRequest[] = []
  readonly hibernatedKeys: string[] = []
  readonly stoppedKeys: string[] = []
  private active = new Set<string>()
  private delayMs: number

  constructor(backend: SwarmBackendKind, modelIds: string[], delayMs = 10) {
    this.backend = backend
    this.displayName = backend
    this.delayMs = delayMs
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
      quota: { state: 'ok', usedPercent: 12, weeklyUsedPercent: 18 },
    }))
  }

  async detect(): Promise<PilotDetectionStatus> {
    return {
      backend: this.backend,
      displayName: this.backend,
      category: 'acp',
      installed: true,
      loggedIn: true,
      binaryPath: '/mock/bin',
      version: '1.0.0',
      installHint: '',
      loginHint: '',
      readOnlySupported: true,
      supportsResume: true,
      quota: { state: 'ok', usedPercent: 12, weeklyUsedPercent: 18 },
      modelsCount: this.models.length,
    }
  }

  async listModels(): Promise<SwarmModelOption[]> {
    return this.models
  }

  async runTurn(input: DriverTurnRequest): Promise<DriverTurnResult> {
    this.turnCalls.push(input)
    const key = `${input.swarmId}:${input.memberName}`
    const sid = input.sessionId || `sess_${input.memberName}_${this.turnCalls.length}`
    this.active.add(key)
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs))
    return {
      ok: true,
      sessionId: sid,
      output: `ACK from ${input.memberName}`,
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadTokens: 800,
      durationMs: this.delayMs,
    }
  }

  async hibernate(swarmId: string, memberName: string): Promise<void> {
    const key = `${swarmId}:${memberName}`
    this.hibernatedKeys.push(key)
    this.active.delete(key)
  }

  async stop(swarmId: string, memberName: string): Promise<void> {
    const key = `${swarmId}:${memberName}`
    this.stoppedKeys.push(key)
    this.active.delete(key)
  }

  activeSubprocessCount(): number {
    return this.active.size
  }
}

const dirs: string[] = []
function makeDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('SwarmService Full Orchestration Engine', () => {
  it('enforces channel firewall, fractal sub-squads, 2x [reject] -> [retro-required], respawn escalation, and 0-RAM hibernation', async () => {
    const dir = makeDir('dsh-swarm-svc-')
    const store = new SwarmStore(path.join(dir, 'swarm.sqlite'))
    const workspaces = new SwarmWorkspaceManager(path.join(dir, 'wt'))
    const router = new SwarmRouter()
    const secrets = new SwarmSecretStore(path.join(dir, 'secrets.json'))

    const dshDriver = new MockDriver('dsh-in-process', ['deepseek-reasoner', 'glm-4.7', 'glm-4.5-air'], 5)
    const agyDriver = new MockDriver('antigravity', ['claude-opus-4-6-thinking', 'gemini-3-flash'], 5)

    const service = new SwarmService({
      store,
      workspaces,
      router,
      secrets,
      drivers: [dshDriver, agyDriver],
      maxSquadDepth: 2,
      hibernateAfterIdleMs: 40, // Fast hibernation timer for deterministic test
    })

    try {
      // 1. Start Swarm
      const { swarm } = await service.startSwarm({
        title: 'Distributed KV Engine',
        task: 'Build storage + networking + tests',
        workspacePath: dir,
      })
      expect(swarm.members).toHaveLength(1)
      expect(swarm.members[0]!.name).toBe('coordinator')

      // 2. Create Depth-1 Squad & Depth-2 Sub-Squad (Fractal!), and reject Depth-3
      const sq1 = await service.createSquad({
        swarmId: swarm.id,
        callerName: 'coordinator',
        squadId: 'storage',
        title: 'Storage Squad',
        goal: 'Implement WAL and B-Tree',
        workspace: 'inherit',
        dispatch: false,
      })
      expect(sq1.squad.depth).toBe(1)
      expect(sq1.lead.channels).toContain('exec')
      expect(sq1.lead.channels).toContain('squad-storage')

      const sq2 = await service.createSquad({
        swarmId: swarm.id,
        callerName: sq1.lead.name,
        squadId: 'wal',
        title: 'WAL Sub-Squad',
        goal: 'CRC32 log framing',
        parentSquadId: 'storage',
        workspace: 'inherit',
        dispatch: false,
      })
      expect(sq2.squad.depth).toBe(2)

      await expect(
        service.createSquad({
          swarmId: swarm.id,
          callerName: sq2.lead.name,
          squadId: 'crc',
          title: 'Too Deep',
          goal: 'Exceeds max depth',
          parentSquadId: 'wal',
          workspace: 'inherit',
          dispatch: false,
        }),
      ).rejects.toThrow(/深度限制/)

      // 3. Add a worker inside squad-storage
      const { members } = await service.addMembers({
        swarmId: swarm.id,
        callerName: sq1.lead.name,
        name: 'worker-btree',
        brief: 'Implement B-Tree split logic',
        squadId: 'storage',
        workspace: 'inherit',
        target: 'dsh-in-process::dsh-in-process::glm-4.5-air',
        dispatch: true,
      })
      expect(members).toHaveLength(1)
      // Wait for initial turn + 40ms idle hibernation timer to evict OS subprocess to 0-RAM!
      await new Promise((r) => setTimeout(r, 120))

      const afterHibernate = store.getMember(swarm.id, 'worker-btree')!
      expect(afterHibernate.state).toBe('hibernated')
      expect(dshDriver.hibernatedKeys.length).toBeGreaterThanOrEqual(1)

      // 4. Hard Channel Firewall: worker-btree CANNOT post to #exec or #squad-wal!
      expect(() =>
        service.postToBoard({
          swarmId: swarm.id,
          author: 'worker-btree',
          channel: 'exec',
          text: 'trying to spam exec',
        }),
      ).toThrow(/频道权限拒绝/)

      // 5. 2x [reject] triggers automatic `[retro-required]` mentioning squad lead!
      service.postToBoard({
        swarmId: swarm.id,
        author: sq1.lead.name,
        channel: 'squad-storage',
        text: '@worker-btree [reject] edge case failure on leaf split',
        dispatchWakes: false,
      })
      service.postToBoard({
        swarmId: swarm.id,
        author: sq1.lead.name,
        channel: 'squad-storage',
        text: '@worker-btree [reject] still failing on duplicate keys',
        dispatchWakes: false,
      })

      const squadPosts = store.listPosts(swarm.id, { channel: 'squad-storage' })
      const retroPosts = squadPosts.filter((p) => p.tags.includes('retro-required'))
      expect(retroPosts).toHaveLength(1)
      expect(retroPosts[0]!.mentions).toContain(sq1.lead.name)

      // 6. Escalate & Respawn resets consecutiveRejects and upgrades model tier
      const respawned = await service.respawnMember({
        swarmId: swarm.id,
        name: 'worker-btree',
        handoff: 'Use fresh balanced/reasoning model to fix leaf split.',
        escalate: true,
      })
      expect(respawned.consecutiveRejects).toBe(0)
      expect(respawned.modelId).not.toBe('glm-4.5-air')

      // 7. Execute unified tools: plan + memory + telemetry
      await service.executeSwarmTool(swarm.id, 'coordinator', 'swarm_control', {
        action: 'plan',
        plan: {
          goal: { title: 'Distributed KV', line: 'Zero-loss WAL + B-Tree' },
          tasks: [{ id: 't1', title: 'B-Tree split', owner: 'worker-btree', status: 'in_progress' }],
          threads: [{ id: 'th1', title: 'Storage Core', status: 'in_progress' }],
        },
      })
      await service.executeSwarmTool(swarm.id, 'coordinator', 'swarm_control', {
        action: 'memory_write',
        scope: 'global',
        content: '# Architecture\nWAL uses CRC32C.',
      })
      const memOut = (await service.executeSwarmTool(swarm.id, 'coordinator', 'swarm_control', {
        action: 'memory_read',
        scope: 'global',
      })) as { content: string }
      expect(memOut.content).toContain('CRC32C')

      const finalSnap = service.getSnapshot(swarm.id)!
      expect(finalSnap.plan?.tasks).toHaveLength(1)
      expect(finalSnap.telemetry.escalations).toBeGreaterThanOrEqual(1)
    } finally {
      await service.dispose()
      store.close()
    }
  })

  it('coalesces @mentions into pendingWake when target member is busy working', async () => {
    const dir = makeDir('dsh-swarm-coal-')
    const store = new SwarmStore(path.join(dir, 'swarm.sqlite'))
    const workspaces = new SwarmWorkspaceManager(path.join(dir, 'wt'))
    const router = new SwarmRouter()
    const secrets = new SwarmSecretStore(path.join(dir, 'secrets.json'))
    const slowDriver = new MockDriver('dsh-in-process', ['glm-4.7'], 90)

    const service = new SwarmService({
      store,
      workspaces,
      router,
      secrets,
      drivers: [slowDriver],
      hibernateAfterIdleMs: 5000,
    })

    try {
      const { swarm } = await service.startSwarm({ task: 'Test coalescing', workspacePath: dir })
      await service.addMembers({
        swarmId: swarm.id,
        callerName: 'coordinator',
        name: 'worker-slow',
        brief: 'Long running compile',
        workspace: 'inherit',
        target: 'dsh-in-process::dsh-in-process::glm-4.7',
        dispatch: true,
      })

      // Give turn 15ms to enter `working` state, then send 2 rapid @mentions while busy
      await new Promise((r) => setTimeout(r, 15))
      service.postToBoard({ swarmId: swarm.id, author: 'coordinator', channel: 'main', text: '@worker-slow update 1' })
      service.postToBoard({ swarmId: swarm.id, author: 'coordinator', channel: 'main', text: '@worker-slow update 2' })
      expect(store.getMember(swarm.id, 'worker-slow')!.pendingWake).toBe(true)

      // Wait for initial turn + coalesced follow-up wake turn to complete
      await new Promise((r) => setTimeout(r, 260))
      expect(slowDriver.turnCalls.length).toBe(2) // 1 initial + 1 coalesced wake (NOT 3!)
      expect(store.getMember(swarm.id, 'worker-slow')!.pendingWake).toBe(false)
    } finally {
      await service.dispose()
      store.close()
    }
  })
})
