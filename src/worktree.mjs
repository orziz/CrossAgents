import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

function ensureGitExclude(abs) {
  try {
    const infoDir = join(abs, '.git', 'info')
    if (!existsSync(infoDir)) return
    const excludeFile = join(infoDir, 'exclude')
    const cur = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
    const missing = ['.crossagents/', '.crossagents-wake'].filter((p) => !cur.split('\n').includes(p))
    if (missing.length) {
      appendFileSync(excludeFile, (cur && !cur.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n')
    }
  } catch {}
}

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
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(s)) throw new Error('Invalid task id for worktree: ' + taskId)
  return s
}

export function worktreePath(root, taskId) {
  const id = validTaskId(taskId)
  return join(realpathSync(resolve(root)), '.crossagents', 'worktrees', `task-${id}`)
}

export function branchName(taskId) {
  return `ca/task-${validTaskId(taskId)}`
}

export function createWorktree(root, taskId, { baseRef = 'HEAD' } = {}) {
  const abs = assertGitRepo(root)
  ensureGitExclude(abs)
  if (!/^[a-zA-Z0-9._/@~^-]{1,128}$/.test(baseRef)) throw new Error('Invalid baseRef')
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  const baseCommit = git(abs, ['rev-parse', baseRef])
  if (existsSync(wtDir)) {
    const reg = listWorktrees(abs).find((w) => {
      try {
        return realpathSync(w.path) === realpathSync(wtDir)
      } catch {
        return false
      }
    })
    if (!reg || reg.branch !== branch) {
      throw new Error(`Existing path ${wtDir} is not a registered worktree on branch ${branch}`)
    }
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
  const raw = git(abs, ['worktree', 'list', '--porcelain'])
  const prefix = join(abs, '.crossagents', 'worktrees') + '/'
  const items = []
  let cur = {}
  for (const line of raw.split('\n')) {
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
      item.dirty = false
    }
  }
  return items
}

export function diffWorktree(root, taskId, { baseRef = 'HEAD' } = {}) {
  const abs = assertGitRepo(root)
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  if (!existsSync(wtDir)) throw new Error('Worktree not found: ' + wtDir)
  const headCommit = git(wtDir, ['rev-parse', 'HEAD'])
  const baseCommit = git(abs, ['merge-base', baseRef, branch])
  const filesRaw = git(abs, ['diff', '--name-only', `${baseCommit}..${headCommit}`])
  const stat = git(abs, ['diff', '--stat', `${baseCommit}..${headCommit}`])
  const dirty = statusPorcelain(wtDir)
  return {
    path: wtDir,
    branch,
    baseCommit,
    headCommit,
    files: filesRaw ? filesRaw.split('\n').filter(Boolean) : [],
    stat,
    dirty: dirty.length > 0,
  }
}

export function mergeWorktree(root, taskId, { ffOnly = false, cleanup = false, hub = null, expectedCommit = null } = {}) {
  const abs = assertGitRepo(root)
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  if (hub) {
    const numId = Number(taskId)
    const row = Number.isSafeInteger(numId) ? hub.get('SELECT state, result FROM tasks WHERE id=?', numId) : null
    if (!row || row.state !== 'done') {
      throw new Error(`Task ${taskId} is not verified (state: ${row?.state ?? 'missing'}); verify before merging`)
    }
    if (!expectedCommit && row.result) {
      try {
        const parsed = JSON.parse(row.result)
        const sha = parsed?.commit || parsed?.headCommit
        if (typeof sha === 'string' && /^[0-9a-f]{7,40}$/i.test(sha)) expectedCommit = sha
      } catch {}
    }
  }
  if (expectedCommit) {
    const actualHead = git(abs, ['rev-parse', branch])
    if (!actualHead.toLowerCase().startsWith(expectedCommit.toLowerCase())) {
      throw new Error(`Branch ${branch} HEAD (${actualHead}) does not match verified commit (${expectedCommit})`)
    }
  }
  if (existsSync(wtDir) && statusPorcelain(wtDir).length > 0) {
    throw new Error('Worktree has uncommitted changes; commit inside worktree before merging')
  }
  if (statusPorcelain(abs).length > 0) {
    throw new Error('Main working tree has uncommitted changes; commit or stash before merging')
  }
  const mergeArgs = ffOnly ? ['merge', '--ff-only', branch] : ['merge', '--no-edit', branch]
  try {
    git(abs, mergeArgs)
  } catch (err) {
    try {
      git(abs, ['merge', '--abort'])
    } catch {}
    throw new Error(`Merge conflict or failure on ${branch}: ${err.stderr || err.message}`)
  }
  const mergedCommit = git(abs, ['rev-parse', 'HEAD'])
  if (cleanup) cleanWorktree(abs, taskId)
  return { merged: true, branch, commit: mergedCommit, cleaned: cleanup }
}

export function cleanWorktree(root, taskId, { force = false } = {}) {
  const abs = assertGitRepo(root)
  const wtDir = worktreePath(abs, taskId)
  const branch = branchName(taskId)
  if (existsSync(wtDir)) {
    git(abs, ['worktree', 'remove', ...(force ? ['--force'] : []), wtDir])
  }
  try {
    git(abs, ['branch', force ? '-D' : '-d', branch])
  } catch {}
  return { cleaned: true, path: wtDir, branch }
}
