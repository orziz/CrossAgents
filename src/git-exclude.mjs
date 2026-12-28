import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Only update this repository's local exclude file. Git may use a .git
// pointer, or the user may share excludes with other repositories.
export function ensureGitExclude(root) {
  const git = join(root, '.git')
  const info = join(git, 'info')
  const path = join(info, 'exclude')
  try {
    if (!lstatSync(git).isDirectory() || !lstatSync(info).isDirectory()) return
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file && (!file.isFile() || file.nlink !== 1)) return
    const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW |
      constants.O_NONBLOCK | (file ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600)
    try {
      const current = fstatSync(fd)
      if (!current.isFile() || current.nlink !== 1 || (file && (file.ino !== current.ino || file.dev !== current.dev))) return
      const text = readFileSync(fd, 'utf8')
      const lines = new Set(text.split(/\r?\n/))
      const missing = ['.crossagents/', '.crossagents-wake'].filter(p => !lines.has(p))
      if (missing.length) appendFileSync(fd, (text && !text.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n')
    } finally {
      closeSync(fd)
    }
  } catch { /* Optional for non-Git, read-only and linked workspaces. */ }
}
