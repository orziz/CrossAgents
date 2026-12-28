import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { openSync, closeSync, fstatSync, futimesSync, constants } from 'node:fs'
import { resolve } from 'node:path'
import { signalCodex } from './codex-wake.mjs'

export const bell = '.crossagents-wake'

export function setup(hub) {
  hub.db.exec(`
    CREATE TABLE IF NOT EXISTS bindings(binding TEXT PRIMARY KEY, sid TEXT);
    CREATE TABLE IF NOT EXISTS listeners(
      sid TEXT PRIMARY KEY, state TEXT, heartbeat REAL, until REAL
    );
    CREATE TABLE IF NOT EXISTS wakes(
      id INTEGER PRIMARY KEY, dest TEXT, sender TEXT, task INTEGER, state TEXT, at REAL, message INTEGER
    );
    CREATE INDEX IF NOT EXISTS wake_queue ON wakes(dest, state, id);
  `)
  // Older hubs used task=NULL for both a manual nudge and mail. Only associate
  // outstanding signals with mail if that sender still has unread deliveries.
  if (!hub.get("SELECT 1 FROM pragma_table_info('wakes') WHERE name='message'")) {
    hub.db.exec('BEGIN IMMEDIATE')
    try {
      if (!hub.get("SELECT 1 FROM pragma_table_info('wakes') WHERE name='message'")) {
        hub.db.exec(`ALTER TABLE wakes ADD COLUMN message INTEGER;
          UPDATE wakes SET message=(
            SELECT max(m.id) FROM deliveries d JOIN messages m ON d.message=m.id
            WHERE d.recipient=wakes.dest AND m.sender=wakes.sender AND m.priority!='fyi'
          ) WHERE task IS NULL AND state='queued'`)
      }
      hub.db.exec('COMMIT')
    } catch (err) {
      hub.db.exec('ROLLBACK')
      throw err
    }
  }
}

export function wake(hub, sid, dest, task) {
  hub.call(sid, 'status')
  dest = hub.recipient(sid, dest)
  if (
    task !== undefined &&
    (!Number.isSafeInteger(task) || !hub.get('SELECT 1 FROM tasks WHERE id=?', task))
  ) {
    throw new Error('Unknown task')
  }
  if (task !== undefined && hub.get('SELECT 1 FROM recipients WHERE task=? AND sid<>?', task, dest)) {
    throw new Error('Task assigned to another session')
  }
  const r = hub.run(
    `INSERT INTO wakes(dest, sender, task, state, at)
     SELECT id, ?, ?, 'queued', unixepoch() FROM sessions WHERE id=? AND active=1`,
    sid,
    task ?? null,
    dest,
  )
  if (!r.changes) throw new Error('Inactive or unknown recipient')
  signalDesktop(hub, [dest])
  signalCodex(hub)
  return { wake: r.lastInsertRowid, dest }
}

export async function wait(hub, sid, seconds, signal, match) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
    throw new Error('Timeout must be 1..86400 seconds')
  }
  const deadline = Date.now() / 1000 + seconds
  hub.call(sid, 'status')
  const owner = randomUUID()
  const owned = hub.run(
    `INSERT INTO listeners VALUES(?, ?, unixepoch(), ?)
     ON CONFLICT(sid) DO UPDATE SET state=excluded.state, heartbeat=unixepoch(), until=excluded.until
     WHERE state='idle' OR heartbeat<unixepoch()-15`,
    sid,
    owner,
    deadline,
  )
  if (!owned.changes) throw new Error('Already waiting')
  try {
    let pulse = 0
    while (!signal?.aborted && Date.now() / 1000 < deadline) {
      if (Date.now() > pulse) {
        if (!hub.run('UPDATE listeners SET heartbeat=unixepoch() WHERE sid=? AND state=?', sid, owner).changes) {
          throw new Error('Listener disconnected or replaced')
        }
        hub.run('UPDATE sessions SET seen=unixepoch() WHERE id=? AND active=1', sid)
        pulse = Date.now() + 4000
      }
      const evt = hub.get(
        `SELECT id, sender, task FROM wakes WHERE dest=? AND state='queued'
         AND (? IS NULL OR (sender=? AND task=?)) ORDER BY id LIMIT 1`,
        sid,
        match?.task ?? null,
        match?.sender ?? null,
        match?.task ?? null,
      )
      if (
        evt &&
        hub.run(
          `UPDATE wakes SET state='delivered' WHERE id=? AND state='queued'
           AND EXISTS (SELECT 1 FROM listeners WHERE sid=? AND state=?)`,
          evt.id,
          sid,
          owner,
        ).changes
      ) {
        return { sid, wake: evt }
      }
      await delay(300)
    }
    return { sid, wake: null }
  } finally {
    hub.run("UPDATE listeners SET state='idle' WHERE sid=? AND state=?", sid, owner)
  }
}

function touchBell(root) {
  let fd
  try {
    fd = openSync(resolve(root, bell), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size || stat.nlink !== 1) return false
    const now = new Date()
    futimesSync(fd, now, now)
    return true
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Project-local doorbell: touch the empty .crossagents-wake marker without following symlinks.
export function signalDesktop(h, targets) {
  try {
    if (targets === undefined) {
      if (
        !h.get(
          `SELECT 1 FROM sessions s JOIN bindings b ON b.sid=s.id
           WHERE active=1 AND host IN ('claude','claude-desktop')
           AND NOT EXISTS(SELECT 1 FROM native_sessions WHERE sid=s.id AND pulse>=unixepoch()-15)`,
        )
      ) {
        return false
      }
    } else if (
      !targets.some((id) =>
        h.get(
          `SELECT 1 FROM sessions s JOIN bindings b ON b.sid=s.id
           WHERE s.id=? AND s.active=1 AND (s.host IN ('claude','claude-desktop','dsh')
             OR (s.host='agy' AND EXISTS (SELECT 1 FROM native_sessions WHERE sid=s.id AND owner='agy-idle' AND idle=1)))
           AND EXISTS(SELECT 1 FROM wakes WHERE dest=s.id AND state='queued')`,
          id,
        ),
      )
    ) {
      return false
    }
    return touchBell(h.root)
  } catch {
    return false
  }
}

// Touch doorbell whenever an active in-process DSH plugin session exists so its fs.watch wakes immediately.
export function signalDsh(h) {
  try {
    if (!h.get("SELECT 1 FROM sessions WHERE active=1 AND host='dsh'")) return false
    return touchBell(h.root)
  } catch {
    return false
  }
}
