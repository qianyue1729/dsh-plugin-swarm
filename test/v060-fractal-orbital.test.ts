import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeOrbitalLayout } from '../src/client/OrbitalGraph.tsx'
import { buildCoordinatorPrompt, buildSquadLeadPrompt, buildWorkerPrompt } from '../src/core/prompts.ts'
import { SwarmSecretStore } from '../src/core/providers.ts'
import { SwarmRouter } from '../src/core/router.ts'
import { SwarmService } from '../src/core/service.ts'
import { SwarmStore } from '../src/core/store.ts'
import { SwarmWorkspaceManager } from '../src/core/workspace.ts'
import type { SwarmMember, SwarmSquad } from '../src/shared/types.ts'

function makeMember(partial: Partial<SwarmMember> & { name: string }): SwarmMember {
  return {
    name: partial.name,
    role: partial.role ?? 'worker',
    backend: partial.backend ?? 'dsh-in-process',
    providerId: 'default',
    modelId: 'model-x',
    modelLabel: partial.modelLabel ?? 'Model-X',
    effort: null,
    capability: partial.capability ?? 'develop',
    state: partial.state ?? 'hibernated',
    parentName: partial.parentName ?? 'coordinator',
    squadId: partial.squadId ?? null,
    channels: partial.channels ?? ['main'],
    workspace: { mode: 'inherit', dir: '/tmp', branch: null, source: null, base: null, commits: 0, uncommitted: 0, error: null },
    sessionId: null,
    cursorSeq: 0,
    pendingWake: false,
    consecutiveRejects: 0,
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    estimatedCostUsd: 0,
    lastActiveAt: Date.now(),
    createdAt: partial.createdAt ?? Date.now(),
    error: null,
    quotaError: null,
    lastRoute: null,
    pendingApproval: null,
    brief: '',
  }
}

function makeSquad(partial: Partial<SwarmSquad> & { id: string; leadName: string; depth: number }): SwarmSquad {
  return {
    id: partial.id,
    title: partial.title ?? partial.id,
    goal: partial.goal ?? 'goal',
    channel: `squad-${partial.id}`,
    leadName: partial.leadName,
    parentSquadId: partial.parentSquadId ?? null,
    parentChannel: partial.parentChannel ?? 'exec',
    parentLeadName: partial.parentLeadName ?? 'coordinator',
    depth: partial.depth,
    workspaceBranch: null,
    workspaceDir: '/tmp',
    memorySummary: '',
    createdAt: Date.now(),
  }
}

describe('v0.6.0 arbitrary-depth adaptive orbital graph & context-driven fractal recursion', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('lays out 5-level deep 60+ node fractal swarms with monotonically expanding adaptive rings and nested sectors', () => {
    const members: SwarmMember[] = [makeMember({ name: 'coordinator', role: 'coordinator', parentName: null })]
    const squads: SwarmSquad[] = []

    // Create 3 L1 squads; squad-0 recursively expands down to L4 with workers at L5 (total 60+ nodes!)
    for (let i = 0; i < 3; i += 1) {
      const l1Id = `domain-${i}`
      const l1Lead = `mt-${l1Id}`
      squads.push(makeSquad({ id: l1Id, leadName: l1Lead, depth: 1 }))
      members.push(makeMember({ name: l1Lead, role: 'squad_lead', squadId: l1Id, parentName: 'coordinator' }))

      // Add direct L2 workers
      for (let w = 0; w < 3; w += 1) {
        members.push(makeMember({ name: `w-${i}-${w}`, role: w === 2 ? 'verifier' : 'worker', squadId: l1Id, parentName: l1Lead }))
      }

      // Add 2 L2 sub-squads per L1 squad
      for (let j = 0; j < 2; j += 1) {
        const l2Id = `${l1Id}-sub-${j}`
        const l2Lead = `mt-${l2Id}`
        squads.push(makeSquad({ id: l2Id, leadName: l2Lead, depth: 2, parentSquadId: l1Id, parentLeadName: l1Lead }))
        members.push(makeMember({ name: l2Lead, role: 'squad_lead', squadId: l2Id, parentName: l1Lead }))

        for (let w = 0; w < 4; w += 1) {
          members.push(makeMember({ name: `w-${i}-${j}-${w}`, squadId: l2Id, parentName: l2Lead }))
        }

        // Deep branch on i===0 && j===0: L3 -> L4 -> L5 helper workers!
        if (i === 0 && j === 0) {
          const l3Id = `${l2Id}-lemma`
          const l3Lead = `mt-${l3Id}`
          squads.push(makeSquad({ id: l3Id, leadName: l3Lead, depth: 3, parentSquadId: l2Id, parentLeadName: l2Lead }))
          members.push(makeMember({ name: l3Lead, role: 'squad_lead', squadId: l3Id, parentName: l2Lead }))

          const l4Id = `${l3Id}-proof`
          const l4Lead = `mt-${l4Id}`
          squads.push(makeSquad({ id: l4Id, leadName: l4Lead, depth: 4, parentSquadId: l3Id, parentLeadName: l3Lead }))
          members.push(makeMember({ name: l4Lead, role: 'squad_lead', squadId: l4Id, parentName: l3Lead }))

          for (let h = 0; h < 8; h += 1) {
            members.push(makeMember({ name: `leaf-prover-${h}`, squadId: l4Id, parentName: l4Lead }))
          }
          // Worker spawns a helper at depth 6!
          members.push(makeMember({ name: 'helper-checker', role: 'verifier', squadId: l4Id, parentName: 'leaf-prover-0' }))
        }
      }
    }

    const layout = computeOrbitalLayout(members, squads)
    expect(members.length).toBeGreaterThanOrEqual(50)
    expect(layout.maxDepth).toBe(6)
    expect(layout.ringRadii.length).toBe(7)
    expect(layout.sectors.length).toBe(squads.length)

    // Strictly monotonic outward expansion across every ring
    for (let d = 1; d <= layout.maxDepth; d += 1) {
      expect(layout.ringRadii[d]!).toBeGreaterThan(layout.ringRadii[d - 1]!)
    }

    // Every single member has finite coordinates and non-zero radius outside coordinator
    for (const m of members) {
      const pt = layout.positions[m.name]
      expect(pt).toBeDefined()
      expect(Number.isFinite(pt!.x)).toBe(true)
      expect(Number.isFinite(pt!.y)).toBe(true)
      if (m.role !== 'coordinator') {
        expect(Math.hypot(pt!.x, pt!.y)).toBeGreaterThan(100)
      }
    }

    // Nested sub-sectors have valid innerR < outerR and angular span
    for (const sec of layout.sectors) {
      expect(sec.outerR).toBeGreaterThan(sec.innerR)
      expect(sec.endAngle).toBeGreaterThan(sec.startAngle)
    }

    // Even when coordinator directly provisions a squad's initial worker (parentName='coordinator', squadId='domain-0'),
    // computeOrbitalLayout must attach it under that squad's lead (depth 2), never flat on ring 1!
    const coordProvisioned = makeMember({
      name: 'coord-added-worker',
      role: 'worker',
      squadId: 'domain-0',
      parentName: 'coordinator',
    })
    const layout2 = computeOrbitalLayout([...members, coordProvisioned], squads)
    expect(layout2.parentOf['coord-added-worker']).toBe('mt-domain-0')
    expect(layout2.depths['coord-added-worker']).toBe(2)
  })

  it('auto-infers parentSquadId & squadId when recursive L1->L2->L3->L4 leads call swarm_control', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-v060-'))
    tmpDirs.push(tmp)

    const store = new SwarmStore(path.join(tmp, 'swarms.sqlite'))
    const workspaces = new SwarmWorkspaceManager(path.join(tmp, 'wt'))
    const router = new SwarmRouter()
    const secrets = new SwarmSecretStore(path.join(tmp, 'secrets.json'))
    const service = new SwarmService({ store, workspaces, router, secrets, drivers: [] })

    const { swarm } = await service.startSwarm({ title: 'Fractal Test', task: 'Deep task', workspacePath: tmp })

    // L1 created by coordinator
    const l1 = (await service.executeSwarmTool(swarm.id, 'coordinator', 'swarm_control', {
      action: 'create_squad',
      squadId: 'alpha',
      title: 'Alpha Sector',
      goal: 'Solve Alpha',
      workspace: 'inherit',
    })) as { squad: SwarmSquad; lead: SwarmMember }
    expect(l1.squad.depth).toBe(1)
    expect(l1.squad.parentSquadId).toBeNull()

    // L2 created by mt-alpha WITHOUT passing parentSquadId -> auto-inferred!
    const l2 = (await service.executeSwarmTool(swarm.id, l1.lead.name, 'swarm_control', {
      action: 'create_squad',
      squadId: 'alpha-sub',
      title: 'Alpha Sub-Sector',
      goal: 'Sub-context branch',
      workspace: 'inherit',
    })) as { squad: SwarmSquad; lead: SwarmMember }
    expect(l2.squad.depth).toBe(2)
    expect(l2.squad.parentSquadId).toBe('alpha')
    expect(l2.squad.parentLeadName).toBe(l1.lead.name)

    // L3 created by mt-alpha-sub WITHOUT passing parentSquadId -> auto-inferred!
    const l3 = (await service.executeSwarmTool(swarm.id, l2.lead.name, 'swarm_control', {
      action: 'create_squad',
      squadId: 'alpha-sub-deep',
      title: 'Deep Lemma Sector',
      goal: 'Deep sub-problem',
      workspace: 'inherit',
    })) as { squad: SwarmSquad; lead: SwarmMember }
    expect(l3.squad.depth).toBe(3)
    expect(l3.squad.parentSquadId).toBe('alpha-sub')

    // L4 created by mt-alpha-sub-deep (exceeds old depth=3 limit, succeeds under new depth=6 default!)
    const l4 = (await service.executeSwarmTool(swarm.id, l3.lead.name, 'swarm_control', {
      action: 'create_squad',
      squadId: 'alpha-l4',
      title: 'L4 Micro Sector',
      goal: 'Fine-grained isolation',
      workspace: 'inherit',
    })) as { squad: SwarmSquad; lead: SwarmMember }
    expect(l4.squad.depth).toBe(4)
    expect(l4.squad.parentSquadId).toBe('alpha-sub-deep')

    // Worker added by L4 lead WITHOUT passing squadId -> auto-inferred into alpha-l4!
    const added = (await service.executeSwarmTool(swarm.id, l4.lead.name, 'swarm_control', {
      action: 'add',
      name: 'leaf-worker',
      brief: 'Execute proof check',
      workspace: 'inherit',
    })) as { members: SwarmMember[] }
    expect(added.members[0]?.squadId).toBe('alpha-l4')
    expect(added.members[0]?.parentName).toBe(l4.lead.name)

    await service.dispose()
    store.close()
  })

  it('embeds context-driven adaptive expansion rules & native sector swarm protocol in built-in prompts', () => {
    const coordPrompt = buildCoordinatorPrompt('sw_1', 'Demo', 'Complex task')
    expect(coordPrompt).toContain('独立上下文需求')
    expect(coordPrompt).toContain('集群协同增益')
    expect(coordPrompt).toContain('禁止无脑无限裂变')
    expect(coordPrompt).toContain('扇区内原生 Swarm 协作方式')

    const squad = makeSquad({ id: 'eng', leadName: 'mt-eng', depth: 2, parentSquadId: 'root' })
    const lead = makeMember({ name: 'mt-eng', role: 'squad_lead', squadId: 'eng' })
    const leadPrompt = buildSquadLeadPrompt({
      swarmTitle: 'Demo',
      lead,
      squad,
      upstreamMemory: 'Contract v1',
      maxSquadDepth: 6,
    })
    expect(leadPrompt).toContain('独立上下文需求')
    expect(leadPrompt).toContain('集群协同增益')
    expect(leadPrompt).toContain('当前深度 L2 / 安全上限 L6')
    expect(leadPrompt).toContain('create_squad')

    const worker = makeMember({ name: 'w-1', role: 'worker', squadId: 'eng', parentName: 'mt-eng' })
    const workerPrompt = buildWorkerPrompt({ swarmTitle: 'Demo', member: worker, brief: 'Build module', squad })
    expect(workerPrompt).toContain('swarm_control({ action: "add" })')
    expect(workerPrompt).toContain('禁止无必要扩张')
  })
})
