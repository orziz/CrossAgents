import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { Hub, findProjectRoot, worktreeCommit } from './hub.mjs'
import { ensureGitExclude } from './git-exclude.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function assertGitRepo(root) {
  const abs = realpathSync(resolve(root))
  const top = git(abs, ['rev-parse', '--show-toplevel'])
  if (!top) throw new Error('Not a git repository: ' + abs)
  return abs
}

function validTaskId(taskId) {
  const s = String(taskId)
  if (!['string', 'number'].includes(typeof taskId) || !/^[a-zA-Z0-9._-]{1,64}$/.test(s)) throw new Error('Invalid task id for worktree: ' + taskId)
  return s
}

export function worktreePath(root, taskId) {
  const id = validTaskId(taskId)
  let path = realpathSync(resolve(root))
  for (const part of ['.crossagents', 'worktrees', `task-${id}`]) {
    path = join(path, part)
    if (existsSync(path) && realpathSync(path) !== path) throw new Error('Unexpected worktree symlink: ' + path)
  }
  return path
}

export function branchName(taskId) {
  return `ca/task-${validTaskId(taskId)}`
}

function assertRegistered(root, path, branch) {
  const reg = listWorktrees(root).find((w) => w.path === path)
  if (!reg || reg.branch !== branch) {
    throw new Error(`Existing path ${path} is not a registered worktree on branch ${branch}`)
  }
}

function resolveCommit(root, ref) {
  if (typeof ref !== 'string' || !/^[a-zA-Z0-9._/@~^-]{1,128}$/.test(ref) || ref.startsWith('-')) throw new Error('Invalid baseRef')
  return git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
}

export function createWorktree(root, taskId, { baseRef = 'HEAD' } = {}) {
  const abs = assertGitRepo(root)
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  const baseCommit = resolveCommit(abs, baseRef)
  ensureGitExclude(abs)
  if (existsSync(wtDir)) {
    assertRegistered(abs, wtDir, branch)
    return { path: wtDir, branch, baseCommit, reused: true }
  }
  mkdirSync(join(abs, '.crossagents', 'worktrees'), { recursive: true, mode: 0o700 })
  const branchExists = (() => {
    try {
      git(abs, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      return true
    } catch {
      return false
    }
  })()
  if (branchExists) {
    git(abs, ['worktree', 'add', wtDir, branch])
  } else {
    git(abs, ['worktree', 'add', '-b', branch, wtDir, baseCommit])
  }
  return { path: wtDir, branch, baseCommit, reused: false }
}

function statusPorcelain(cwd) {
  return git(cwd, ['status', '--porcelain', '--', '.', ':!.crossagents', ':!.crossagents-wake'])
}

export function listWorktrees(root) {
  const abs = assertGitRepo(root)
  const raw = git(abs, ['worktree', 'list', '--porcelain', '-z'])
  const prefix = join(abs, '.crossagents', 'worktrees') + sep
  const items = []
  let cur = {}
  for (const line of raw.split('\0')) {
    if (!line.trim()) {
      if (cur.path && cur.path.startsWith(prefix)) items.push(cur)
      cur = {}
      continue
    }
    const sp = line.indexOf(' ')
    const k = sp === -1 ? line : line.slice(0, sp)
    const v = sp === -1 ? '' : line.slice(sp + 1)
    if (k === 'worktree') cur.path = v
    else if (k === 'HEAD') cur.head = v
    else if (k === 'branch') cur.branch = v.replace(/^refs\/heads\//, '')
  }
  if (cur.path && cur.path.startsWith(prefix)) items.push(cur)
  for (const item of items) {
    try {
      item.dirty = statusPorcelain(item.path).length > 0
    } catch {
      item.dirty = null
    }
  }
  return items
}

export function diffWorktree(root, taskId, { baseRef = 'HEAD' } = {}) {
  const abs = assertGitRepo(root)
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  if (!existsSync(wtDir)) throw new Error('Worktree not found: ' + wtDir)
  assertRegistered(abs, wtDir, branch)
  const headCommit = git(wtDir, ['rev-parse', 'HEAD'])
  const baseCommit = git(abs, ['merge-base', resolveCommit(abs, baseRef), headCommit])
  const filesRaw = git(abs, ['diff', '--name-only', '-z', `${baseCommit}..${headCommit}`])
  const stat = git(abs, ['diff', '--stat', `${baseCommit}..${headCommit}`])
  const dirty = statusPorcelain(wtDir)
  return {
    path: wtDir,
    branch,
    baseCommit,
    headCommit,
    files: filesRaw ? filesRaw.split('\0').filter(Boolean) : [],
    stat,
    dirty: dirty.length > 0,
  }
}

export function mergeWorktree(root, taskId, { ffOnly = false, cleanup = false, hub = null, expectedCommit = null } = {}) {
  const abs = assertGitRepo(root)
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  const project = findProjectRoot(abs)
  if (project && !hub) {
    const board = new Hub(project)
    try {
      return mergeWorktree(abs, taskId, { ffOnly, cleanup, hub: board, expectedCommit })
    } finally {
      board.close()
    }
  }
  if (hub) {
    if (project !== hub.root) throw new Error('Worktree and task board must belong to the same project')
    const numId = Number(taskId)
    const row = Number.isSafeInteger(numId) && String(numId) === String(taskId) ? hub.get('SELECT state, result FROM tasks WHERE id=?', numId) : null
    if (!row || row.state !== 'done') {
      throw new Error(`Task ${taskId} is not verified (state: ${row?.state ?? 'missing'}); verify before merging`)
    }
    const sha = worktreeCommit(numId, row.result)
    if (expectedCommit && expectedCommit.toLowerCase() !== sha.toLowerCase()) throw new Error('Expected SHA does not match verified commit')
    expectedCommit = sha
  }
  const actualHead = resolveCommit(abs, 'refs/heads/' + branch)
  if (expectedCommit && actualHead.toLowerCase() !== expectedCommit.toLowerCase()) {
    throw new Error(`Branch ${branch} HEAD (${actualHead}) does not match verified commit (${expectedCommit})`)
  }
  if (existsSync(wtDir)) assertRegistered(abs, wtDir, branch)
  if (existsSync(wtDir) && statusPorcelain(wtDir).length > 0) {
    throw new Error('Worktree has uncommitted changes; commit inside worktree before merging')
  }
  if (statusPorcelain(abs).length > 0) {
    throw new Error('Main working tree has uncommitted changes; commit or stash before merging')
  }
  const mergeState = resolve(abs, git(abs, ['rev-parse', '--git-path', 'MERGE_HEAD']))
  if (existsSync(mergeState)) throw new Error('Another merge is already in progress')
  // Merge the exact object checked above, even if the task branch advances.
  const mergeArgs = ['merge', ffOnly ? '--ff-only' : '--no-edit', actualHead]
  try {
    git(abs, mergeArgs)
  } catch (err) {
    try {
      if (existsSync(mergeState)) git(abs, ['merge', '--abort'])
    } catch {}
    throw new Error(`Merge conflict or failure on ${branch}: ${err.stderr || err.message}`)
  }
  const mergedCommit = git(abs, ['rev-parse', 'HEAD'])
  const cleaned = cleanup && resolveCommit(abs, 'refs/heads/' + branch) === actualHead && cleanWorktree(abs, taskId).cleaned
  return { merged: true, branch, commit: mergedCommit, cleaned }
}

export function cleanWorktree(root, taskId, { force = false } = {}) {
  const abs = assertGitRepo(root)
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  if (existsSync(wtDir)) {
    assertRegistered(abs, wtDir, branch)
    git(abs, ['worktree', 'remove', ...(force ? ['--force'] : []), wtDir])
  }
  try {
    git(abs, ['branch', force ? '-D' : '-d', branch])
  } catch {
    if (git(abs, ['branch', '--list', branch])) return { cleaned: false, path: wtDir, branch }
  }
  return { cleaned: true, path: wtDir, branch }
}
