import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import type { AssignmentDiffFile, AssignmentDiffReview } from '../../shared/execution-contracts'

const REVIEW_PATCH_LIMIT = 500_000
const GIT_OUTPUT_LIMIT = 12 * 1024 * 1024

export interface WorktreeRecord {
  repositoryRoot: string
  path: string
  branch: string
}

export class WorktreeManager {
  async create(repositoryPath: string, ticketId: string): Promise<WorktreeRecord> {
    // Purpose: Reuse the ticket branch for sequential subtasks and retries, creating it on first use.
    const repositoryRoot = await this.resolveRepositoryRoot(repositoryPath)
    const worktreeRoot = join(repositoryRoot, '.baton-worktrees')
    const path = join(worktreeRoot, ticketId)
    const branch = `baton/${ticketId}`
    await mkdir(worktreeRoot, { recursive: true })
    const entries = (await runGit(repositoryRoot, ['worktree', 'list', '--porcelain']))
      .split(/\r?\n\r?\n/)
      .filter(Boolean)
    const existing = entries.find((entry) => {
      // Purpose: Match both the managed path and branch so unrelated linked worktrees are never reused.
      const existingPath = entry.match(/^worktree (.+)$/m)?.[1]
      return existingPath !== undefined && relative(existingPath, path) === '' && entry.includes(`branch refs/heads/${branch}`)
    })
    if (existing) return { repositoryRoot, path, branch }
    await runGit(repositoryRoot, ['worktree', 'add', '-b', branch, path, 'HEAD'])
    return { repositoryRoot, path, branch }
  }

  async remove(repositoryPath: string, worktreePath: string): Promise<void> {
    // Purpose: Remove a clean ticket worktree while preserving any uncommitted agent changes.
    const repositoryRoot = await this.resolveRepositoryRoot(repositoryPath)
    const expectedRoot = join(repositoryRoot, '.baton-worktrees')
    const resolvedPath = resolve(worktreePath)
    const relativePath = relative(expectedRoot, resolvedPath)
    if (!relativePath || relativePath.startsWith(`..${sep}`) || relativePath === '..') {
      throw new Error('Worktree path is outside the managed directory.')
    }
    await runGit(repositoryRoot, ['worktree', 'remove', resolvedPath])
  }

  async list(repositoryPath: string): Promise<WorktreeRecord[]> {
    // Purpose: Return only worktrees managed beneath the application's ticket directory.
    const repositoryRoot = await this.resolveRepositoryRoot(repositoryPath)
    const managedRoot = join(repositoryRoot, '.baton-worktrees')
    const output = await runGit(repositoryRoot, ['worktree', 'list', '--porcelain'])
    const entries = output.split(/\r?\n\r?\n/).filter(Boolean)
    return entries.flatMap((entry) => {
      // Purpose: Parse one Git worktree record and discard unrelated linked worktrees.
      const path = entry.match(/^worktree (.+)$/m)?.[1]
      const branch = entry.match(/^branch refs\/heads\/(.+)$/m)?.[1]
      if (!path || !branch) return []
      const relativePath = relative(managedRoot, resolve(path))
      if (!relativePath || relativePath.startsWith(`..${sep}`) || relativePath === '..') return []
      return [{ repositoryRoot, path: resolve(path), branch }]
    })
  }

  async resolveRepositoryRoot(repositoryPath: string): Promise<string> {
    // Purpose: Verify the project path belongs to a real Git worktree and canonicalize its root.
    const resolvedPath = await realpath(repositoryPath)
    const output = await runGit(resolvedPath, ['rev-parse', '--show-toplevel'])
    return realpath(output.trim())
  }

  async review(
    assignmentId: string,
    repositoryPath: string,
    worktreePath: string,
    ticketId: string
  ): Promise<AssignmentDiffReview> {
    // Purpose: Build a bounded full working-tree patch and report whether it is safe to apply.
    const snapshot = await this.collectReview(repositoryPath, worktreePath, ticketId)
    return { assignmentId, ...snapshot }
  }

  async apply(repositoryPath: string, worktreePath: string, ticketId: string): Promise<number> {
    // Purpose: Apply a reviewed ticket patch only when the target repository is still at its clean base.
    const snapshot = await this.collectReview(repositoryPath, worktreePath, ticketId)
    if (!snapshot.canApply) throw new Error(snapshot.blockedReason ?? 'The reviewed changes cannot be applied.')
    const patchDirectory = await mkdtemp(join(tmpdir(), 'baton-apply-'))
    const patchPath = join(patchDirectory, 'assignment.patch')
    try {
      await writeFile(patchPath, snapshot.patch, 'utf8')
      const repositoryRoot = await this.resolveRepositoryRoot(repositoryPath)
      await runGit(repositoryRoot, ['apply', '--check', '--index', '--whitespace=nowarn', patchPath])
      await runGit(repositoryRoot, ['apply', '--index', '--whitespace=nowarn', patchPath])
      return snapshot.files.length
    } finally {
      await rm(patchDirectory, { recursive: true, force: true })
    }
  }

  private async collectReview(repositoryPath: string, worktreePath: string, ticketId: string): Promise<{
    files: AssignmentDiffFile[]
    patch: string
    patchTruncated: boolean
    canApply: boolean
    blockedReason: string | null
  }> {
    // Purpose: Compare a managed worktree with its common base using a temporary Git index.
    const repositoryRoot = await this.resolveRepositoryRoot(repositoryPath)
    const managedWorktree = await realpath(worktreePath)
    const expectedPath = resolve(repositoryRoot, '.baton-worktrees', ticketId)
    if (relative(expectedPath, managedWorktree) !== '') {
      throw new Error('Assignment worktree is outside its managed project path.')
    }
    const repositoryHead = (await runGit(repositoryRoot, ['rev-parse', 'HEAD'])).trim()
    const worktreeHead = (await runGit(managedWorktree, ['rev-parse', 'HEAD'])).trim()
    const baseCommit = (await runGit(repositoryRoot, ['merge-base', repositoryHead, worktreeHead])).trim()
    const rootChanges = (await runGit(repositoryRoot, [
      'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).baton-worktrees'
    ])).trim()
    const indexDirectory = await mkdtemp(join(tmpdir(), 'baton-index-'))
    try {
      const indexPath = join(indexDirectory, 'index')
      const environment = { ...process.env, GIT_INDEX_FILE: indexPath }
      await runGit(repositoryRoot, ['read-tree', baseCommit], environment)
      await runGit(managedWorktree, ['add', '-A', '--', '.'], environment)
      const [patch, numstat] = await Promise.all([
        runGit(managedWorktree, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-color', '--no-renames'], environment),
        runGit(managedWorktree, ['diff', '--cached', '--numstat', '--no-renames'], environment)
      ])
      const files = parseNumstat(numstat)
      const patchTruncated = patch.length > REVIEW_PATCH_LIMIT
      let blockedReason: string | null = null
      if (!patch) blockedReason = 'This assignment has no changes to apply.'
      if (!blockedReason && rootChanges) blockedReason = 'The project working tree has changes outside Baton worktrees.'
      if (!blockedReason && repositoryHead !== baseCommit) blockedReason = 'The project branch moved since this assignment started.'
      if (!blockedReason && patchTruncated) blockedReason = 'The diff exceeds the review limit and cannot be applied from this view.'
      return {
        files,
        patch: patch.slice(0, REVIEW_PATCH_LIMIT),
        patchTruncated,
        canApply: blockedReason === null,
        blockedReason
      }
    } finally {
      await rm(indexDirectory, { recursive: true, force: true })
    }
  }
}

function parseNumstat(output: string): AssignmentDiffFile[] {
  // Purpose: Convert Git's tab-separated change counts into review rows, preserving binary-file unknowns.
  return output.trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const [additions, deletions, ...pathParts] = line.split('\t')
    return {
      path: pathParts.join('\t'),
      additions: additions === '-' ? null : Number(additions),
      deletions: deletions === '-' ? null : Number(deletions)
    }
  })
}

function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  // Purpose: Execute Git with argv separation and bounded output instead of invoking a shell.
  return new Promise((resolveOutput, reject) => {
    execFile('git', args, { cwd, env, windowsHide: true, maxBuffer: GIT_OUTPUT_LIMIT }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message))
        return
      }
      resolveOutput(stdout)
    })
  })
}
