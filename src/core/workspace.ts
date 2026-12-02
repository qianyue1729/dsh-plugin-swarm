/**
 * Two-level Git Worktree workspace manager for `dsh-plugin-swarm`.
 *
 * Isolation model:
 *  - Level 0 (root): user's main Git checkout (`workspacePath`)
 *  - Level 1 (Squad): `swarm/squad-<squadId>` branched from HEAD (or parent squad branch for fractal Sub-Squads)
 *  - Level 2 (Worker): `swarm/squad-<squadId>-<worker>` branched from its squad integration branch
 *  - Also maintains `.swarm-memory/` inside the workspace while automatically appending `.swarm-memory/`
 *    to `.git/info/exclude` so layered L0/L1 memory never pollutes `git status`.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { SwarmWorkspaceInfo, SwarmWorkspaceMode } from '../shared/types.ts'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 20_000

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  })
  return stdout.trim()
}

export async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const out = await git(dir, ['rev-parse', '--is-inside-work-tree'])
    return out === 'true'
  } catch {
    return false
  }
}

export class SwarmWorkspaceManager {
  private readonly worktreesRoot: string

  constructor(worktreesRoot = path.join(os.homedir(), '.dsh', 'swarm-worktrees')) {
    this.worktreesRoot = worktreesRoot
  }

  async prepare(input: {
    mode: SwarmWorkspaceMode
    swarmId: string
    memberName: string
    workspacePath: string
    baseRef?: string | null
    branchName?: string | null
    inheritDir?: string | null
    inheritBranch?: string | null
  }): Promise<SwarmWorkspaceInfo> {
    if (input.mode === 'inherit') {
      const dir = input.inheritDir || input.workspacePath
      let branch = input.inheritBranch ?? null
      if (!branch && (await isGitRepository(dir))) {
        try {
          branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
        } catch {
          branch = null
        }
      }
      return {
        mode: 'inherit',
        dir,
        source: input.workspacePath,
        branch,
        base: null,
        commits: 0,
        uncommitted: 0,
        error: null,
      }
    }

    const isRepo = await isGitRepository(input.workspacePath)
    if (!isRepo) {
      return {
        mode: 'inherit',
        dir: input.workspacePath,
        source: input.workspacePath,
        branch: null,
        base: null,
        commits: 0,
        uncommitted: 0,
        error: 'Workspace is not a Git repository; fell back to inherit mode.',
      }
    }

    const base = input.baseRef
      ? await git(input.workspacePath, ['rev-parse', '--verify', input.baseRef])
      : await git(input.workspacePath, ['rev-parse', 'HEAD'])

    const safeMember = input.memberName.replace(/[^a-zA-Z0-9._-]/g, '-')
    const wtRoot = path.join(this.worktreesRoot, input.swarmId.slice(0, 8))
    await mkdir(wtRoot, { recursive: true })
    const targetDir = path.join(wtRoot, safeMember)

    // Remove stale directory / worktree registration if re-spawning same name
    try {
      await git(input.workspacePath, ['worktree', 'remove', '--force', targetDir])
    } catch {
      // Ignore if not registered
    }
    await rm(targetDir, { recursive: true, force: true })

    const branch = input.branchName?.trim() || `swarm/w-${input.swarmId.slice(0, 8)}-${safeMember}`
    await git(input.workspacePath, ['worktree', 'add', '-B', branch, targetDir, base])
    const resolvedDir = await realpath(targetDir)

    return {
      mode: 'share',
      dir: resolvedDir,
      source: input.workspacePath,
      branch,
      base,
      commits: 0,
      uncommitted: 0,
      error: null,
    }
  }

  async inspect(info: SwarmWorkspaceInfo): Promise<SwarmWorkspaceInfo> {
    if (info.mode !== 'share' || !existsSync(info.dir)) return info
    try {
      const statusOut = await git(info.dir, ['status', '--porcelain'])
      const uncommitted = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0
      let commits = 0
      if (info.base) {
        const countStr = await git(info.dir, ['rev-list', '--count', `${info.base}..HEAD`])
        commits = Number.parseInt(countStr, 10) || 0
      }
      return { ...info, commits, uncommitted, error: null }
    } catch (err) {
      return { ...info, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async cleanup(info: SwarmWorkspaceInfo): Promise<void> {
    if (info.mode !== 'share' || !info.source) return
    try {
      await git(info.source, ['worktree', 'remove', '--force', info.dir])
    } catch {
      await rm(info.dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  // ---- Layered L0 / L1 Memory Files (.swarm-memory/) ----

  globalMemoryPath(workspacePath: string): string {
    return path.join(workspacePath, '.swarm-memory', 'global.md')
  }

  squadMemoryPath(workspacePath: string, squadId: string): string {
    return path.join(workspacePath, '.swarm-memory', `squad-${squadId}.md`)
  }

  readMemory(filePath: string): string {
    if (!existsSync(filePath)) return ''
    try {
      return readFileSync(filePath, 'utf8')
    } catch {
      return ''
    }
  }

  writeMemory(filePath: string, content: string): void {
    mkdirSync(path.dirname(filePath), { recursive: true })
    writeFileSync(filePath, content, 'utf8')
    this.ensureMemoryExcludedFromGit(filePath)
  }

  private ensureMemoryExcludedFromGit(memoryFilePath: string): void {
    try {
      const memDir = path.dirname(memoryFilePath)
      if (path.basename(memDir) !== '.swarm-memory') return
      const repoRoot = path.dirname(memDir)
      const gitDir = path.join(repoRoot, '.git')
      if (!existsSync(gitDir)) return
      const excludeFile = path.join(gitDir, 'info', 'exclude')
      if (!existsSync(path.dirname(excludeFile))) return
      const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
      if (!/(?:^|\r?\n)\.swarm-memory\/?(?:\r?\n|$)/.test(existing)) {
        const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
        writeFileSync(excludeFile, `${existing}${prefix}.swarm-memory/\n`, 'utf8')
      }
    } catch {
      // Non-fatal on non-standard or worktree git metadata
    }
  }
}
