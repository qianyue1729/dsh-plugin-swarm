import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SwarmStore } from '../src/core/store.ts'
import { SwarmWorkspaceManager } from '../src/core/workspace.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(): string {
  const repo = makeTempDir('dsh-swarm-git-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Swarm Test'], { cwd: repo, stdio: 'ignore' })
  writeFileSync(path.join(repo, 'README.md'), '# Sample Repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
  return repo
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best effort on Windows file handles
    }
  }
})

describe('SwarmStore (node:sqlite WAL)', () => {
  it('persists swarms, squads, members, monotonic #seq posts, channels, and telemetry', () => {
    const dir = makeTempDir('dsh-swarm-store-')
    const store = new SwarmStore(path.join(dir, 'swarm.sqlite'))
    try {
      store.createSwarm({
        id: 'sw_test1',
        title: 'API Refactor',
        task: 'Refactor API layer cleanly',
        workspacePath: dir,
        rootSessionId: 'sess_root_1',
      })

      expect(store.findSwarmByRootSession('sess_root_1')).toBe('sw_test1')

      store.upsertSquad('sw_test1', {
        id: 'backend',
        title: 'Backend Squad',
        goal: 'Implement endpoints',
        channel: 'squad-backend',
        leadName: 'lead-backend',
        parentSquadId: null,
        parentChannel: 'exec',
        parentLeadName: 'coordinator',
        depth: 1,
        workspaceBranch: 'swarm/squad-backend',
        workspaceDir: dir,
        memorySummary: '',
        createdAt: Date.now(),
      })

      const p1 = store.appendPost({
        swarmId: 'sw_test1',
        channel: 'exec',
        author: 'coordinator',
        mentions: ['lead-backend'],
        text: '@lead-backend start API design',
      })
      const p2 = store.appendPost({
        swarmId: 'sw_test1',
        channel: 'squad-backend',
        author: 'lead-backend',
        mentions: ['worker-1'],
        text: '@worker-1 build schema',
      })
      expect(p1.seq).toBe(1)
      expect(p2.seq).toBe(2)

      const onlyExec = store.listPosts('sw_test1', { channel: 'exec' })
      expect(onlyExec).toHaveLength(1)
      expect(onlyExec[0]!.author).toBe('coordinator')

      const after1 = store.listPosts('sw_test1', { afterSeq: 1 })
      expect(after1).toHaveLength(1)
      expect(after1[0]!.seq).toBe(2)

      store.bumpCounters('sw_test1', { routerCalls: 3, local4bHits: 2 })
      const snap = store.getSnapshot(
        'sw_test1',
        { configured: false, endpoints: [], activeEndpoint: null, healthy: false, lastLatencyMs: null, cooldownUntil: null, lastError: null },
        0,
      )
      expect(snap).not.toBeNull()
      expect(snap!.telemetry.routerCalls).toBe(3)
      expect(snap!.telemetry.local4bHits).toBe(2)
      expect(snap!.squads).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('SwarmWorkspaceManager (2-Level Git Worktrees & .swarm-memory)', () => {
  it('creates 2-level git worktrees, excludes .swarm-memory from git status, and cleans up', async () => {
    const repo = initTempGitRepo()
    const wtRoot = makeTempDir('dsh-swarm-wt-')
    const mgr = new SwarmWorkspaceManager(wtRoot)

    // Level 1: Squad branch off main
    const squadWs = await mgr.prepare({
      mode: 'share',
      swarmId: 'sw_git1',
      memberName: 'lead-core',
      workspacePath: repo,
      branchName: 'swarm/squad-core',
    })
    expect(squadWs.mode).toBe('share')
    expect(squadWs.branch).toBe('swarm/squad-core')
    expect(existsSync(squadWs.dir)).toBe(true)

    // Level 2: Worker branch off Squad branch
    const workerWs = await mgr.prepare({
      mode: 'share',
      swarmId: 'sw_git1',
      memberName: 'worker-1',
      workspacePath: repo,
      baseRef: 'swarm/squad-core',
      branchName: 'swarm/squad-core-worker-1',
    })
    expect(workerWs.mode).toBe('share')
    expect(workerWs.branch).toBe('swarm/squad-core-worker-1')
    expect(existsSync(workerWs.dir)).toBe(true)

    // Make a commit inside worker worktree and inspect
    writeFileSync(path.join(workerWs.dir, 'feature.ts'), 'export const x = 42\n', 'utf8')
    execFileSync('git', ['add', 'feature.ts'], { cwd: workerWs.dir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'feat: add x'], { cwd: workerWs.dir, stdio: 'ignore' })
    writeFileSync(path.join(workerWs.dir, 'draft.txt'), 'uncommitted\n', 'utf8')

    const inspected = await mgr.inspect(workerWs)
    expect(inspected.commits).toBe(1)
    expect(inspected.uncommitted).toBe(1)

    // Write L0 & L1 memory and confirm .git/info/exclude protects repo cleanliness
    const memPath = mgr.globalMemoryPath(repo)
    mgr.writeMemory(memPath, '# Global Spec\n- Use strict types')
    expect(mgr.readMemory(memPath)).toContain('Global Spec')
    const excludeFile = path.join(repo, '.git', 'info', 'exclude')
    expect(readFileSync(excludeFile, 'utf8')).toContain('.swarm-memory/')
    const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim()
    expect(gitStatus).toBe('')

    // Cleanup worktrees cleanly
    await mgr.cleanup(workerWs)
    await mgr.cleanup(squadWs)
    expect(existsSync(workerWs.dir)).toBe(false)
    expect(existsSync(squadWs.dir)).toBe(false)
  })
})
