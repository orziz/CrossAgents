// Non-blocking wake bridge for Codex App sessions.
// Watches CrossAgents SQLite hub and dispatches `codex queue --thread <id> --message ...`
// only when the target Codex thread is idle (rollout check) and off cooldown.
import { execFileSync } from 'node:child_process'
import { existsSync, openSync, closeSync, readSync, statSync, readdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Hub } from './hub.mjs'
import { peekForSession, ackForSession } from './native.mjs'

const DEFAULT_CODEX_APP = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
const TERMINAL_EVENTS = new Set(['task_complete', 'turn_complete', 'turn_aborted', 'turn_interrupted'])
const BUSY_EVENTS = new Set(['task_started', 'turn_started', 'item_completed', 'token_count'])

const caBin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ca.mjs')

export function findCodexBin(override = '') {
  if (override && existsSync(override)) return override
  if (existsSync(DEFAULT_CODEX_APP)) return DEFAULT_CODEX_APP
  try {
    const which = execFileSync('which', ['codex'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (which) return which
  } catch {}
  throw new Error('codex binary not found; pass --codex /path/to/codex')
}

export function findRollout(threadId, sessionsRoot = join(homedir(), '.codex', 'sessions')) {
  if (!threadId || !existsSync(sessionsRoot)) return null
  const suffix = `-${threadId}.jsonl`
  let best = null
  let bestMtime = -1
  const walk = (dir, depth = 0) => {
    if (depth > 4) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) walk(full, depth + 1)
      else if (ent.isFile() && ent.name.endsWith(suffix)) {
        try {
          const mt = statSync(full).mtimeMs
          if (mt > bestMtime) {
            bestMtime = mt
            best = full
          }
        } catch {}
      }
    }
  }
  walk(sessionsRoot)
  return best
}

export function isThreadBusy(threadId, sessionsRoot = join(homedir(), '.codex', 'sessions')) {
  const rollout = findRollout(threadId, sessionsRoot)
  if (!rollout) return false
  try {
    const st = statSync(rollout)
    const ageSec = (Date.now() - st.mtimeMs) / 1000
    if (ageSec > 420) return false
    if (ageSec < 12) return true
    const tailBytes = Math.min(st.size, 256 * 1024)
    const fd = openSync(rollout, 'r')
    let raw
    try {
      const buf = Buffer.alloc(tailBytes)
      readSync(fd, buf, 0, tailBytes, st.size - tailBytes)
      raw = buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
    const lines = raw.split('\n').reverse()
    for (const line of lines) {
      if (!line.includes('"event_msg"')) continue
      try {
        const obj = JSON.parse(line)
        const typ = obj?.payload?.type
        if (TERMINAL_EVENTS.has(typ)) return false
        if (BUSY_EVENTS.has(typ)) return true
      } catch {}
    }
  } catch {
    return false
  }
  return false
}

export function formatWakePrompt(root, sid, ev) {
  const cli = `'${process.execPath}' '${caBin}' --root '${root}' --sid '${sid}'`
  const item = ev.task ? `task ${ev.task}` : 'inbox'
  return (
    `[CrossAgents 唤醒] session=${sid} task=${ev.task ?? 'none'} sender=${ev.sender}。` +
    `请执行 ${cli} ${item} 查看详情；在用户授权范围内先 claim 再改代码与实测，完成后 submit 回交。`
  )
}

export async function runCodexWakeBridge({
  root,
  codexBin = '',
  intervalMs = 2000,
  cooldownSec = 30,
  signal,
  dryRun = false,
  onEvent,
} = {}) {
  const absRoot = resolve(root || process.cwd())
  const bin = dryRun ? codexBin || 'codex' : findCodexBin(codexBin)
  const lockFile = join(absRoot, '.crossagents', 'codex-wake.pid')
  if (!dryRun) writeFileSync(lockFile, String(process.pid), { mode: 0o600 })
  const hub = new Hub(absRoot)
  const lastWakeAt = new Map()
  try {
    while (!signal?.aborted) {
      const rows = hub.all(
        `SELECT s.id, s.meta FROM sessions s
         WHERE s.active=1 AND s.host='codex' AND s.meta IS NOT NULL`,
      )
      for (const row of rows) {
        let threadId
        try {
          threadId = JSON.parse(row.meta)?.threadId
        } catch {}
        if (!threadId) continue
        const last = lastWakeAt.get(row.id) || 0
        if (Date.now() - last < cooldownSec * 1000) continue
        if (isThreadBusy(threadId)) continue
        const ev = peekForSession(hub, row.id)
        if (!ev) continue
        const prompt = formatWakePrompt(absRoot, row.id, ev)
        if (!dryRun) {
          try {
            execFileSync(bin, ['queue', '--thread', threadId, '--message', prompt], {
              cwd: absRoot,
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: 20000,
            })
            ackForSession(hub, row.id, ev)
          } catch (err) {
            onEvent?.({ type: 'error', sid: row.id, threadId, error: err.message })
            continue
          }
        }
        lastWakeAt.set(row.id, Date.now())
        onEvent?.({ type: 'queued', sid: row.id, threadId, event: ev, dryRun })
      }
      try {
        await delay(intervalMs, undefined, { signal })
      } catch (err) {
        if (!signal?.aborted) throw err
      }
    }
  } finally {
    hub.close()
    if (!dryRun) {
      try {
        unlinkSync(lockFile)
      } catch {}
    }
  }
}
