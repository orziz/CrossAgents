import { signalDesktop } from './standby.mjs'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'

// Inspect only executable paths in parent chain to distinguish Claude Desktop vs VS Code vs CLI vs Copilot.
export function claudeOrigin(pid = process.ppid, lookup = parent) {
  const cfgDir = process.env.CLAUDE_CONFIG_DIR || ''
  let sawVscode = /(?:^|[\\/])\.claude-vscode(?:[\\/]|$)/.test(cfgDir)
  for (let hop = 0; hop < 6 && pid > 1; hop++) {
    const row = lookup(pid)
    if (!row) break
    if (/(?:^|\/)copilot-runtime$/.test(row.path)) return 'copilot'
    if (/\/Claude\.app\/Contents\/(MacOS\/Claude|Helpers\/disclaimer)$/.test(row.path)) return 'claude-desktop'
    if (/\/Visual Studio Code\.app\/|\/Code(?:\s+-\s+Insiders)?\.app\//.test(row.path)) sawVscode = true
    pid = row.ppid
  }
  return sawVscode ? 'claude-vscode' : 'claude-cli'
}

function parent(pid) {
  if (process.platform !== 'darwin') return
  try {
    const raw = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='], {
      encoding: 'utf8',
      timeout: 500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const m = raw.trim().match(/^(\d+)\s+(.+)$/)
    if (m) return { ppid: Number(m[1]), path: m[2] }
  } catch {}
}

export function install(h) {
  h.db.exec(`
    CREATE TABLE IF NOT EXISTS lifecycle(id INTEGER PRIMARY KEY, sid TEXT, kind TEXT, task INTEGER, at INTEGER);
    CREATE TABLE IF NOT EXISTS receipts(
      message INTEGER, recipient TEXT, taken REAL, reply INTEGER,
      PRIMARY KEY(message, recipient)
    );
    CREATE TABLE IF NOT EXISTS offers(sid TEXT, route TEXT, PRIMARY KEY(sid, route));
    CREATE TABLE IF NOT EXISTS recipients(task INTEGER PRIMARY KEY, sid TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS requirements(task INTEGER PRIMARY KEY, route TEXT);
    CREATE TABLE IF NOT EXISTS native_sessions(
      sid TEXT PRIMARY KEY, owner TEXT, idle INTEGER, pulse INTEGER
    );
    CREATE TABLE IF NOT EXISTS notices(
      event INTEGER PRIMARY KEY, task INTEGER, dest TEXT, at INTEGER
    );
    CREATE TABLE IF NOT EXISTS desktop_bells(sid TEXT, event INTEGER, PRIMARY KEY(sid, event));
    CREATE TABLE IF NOT EXISTS mail_reminders(sid TEXT PRIMARY KEY, message INTEGER);
    CREATE TABLE IF NOT EXISTS attempts(event INTEGER, dest TEXT, PRIMARY KEY(event, dest));
    CREATE TABLE IF NOT EXISTS coordinators(task INTEGER PRIMARY KEY, sid TEXT);
    CREATE TABLE IF NOT EXISTS packages(task INTEGER PRIMARY KEY, workKey TEXT UNIQUE, spec TEXT);
    CREATE TEMP VIEW IF NOT EXISTS conflicts AS
      SELECT DISTINCT p.task, other.task AS blocker FROM packages p
      JOIN packages other ON other.task <> p.task
      JOIN tasks t ON t.id = other.task AND t.state IN ('working', 'submitted', 'held')
      JOIN json_each(p.spec, '$.locks') a
      JOIN json_each(other.spec, '$.locks') b
      WHERE NOT (coalesce(json_extract(p.spec, '$.worktree'), 0) = 1
                 AND coalesce(json_extract(other.spec, '$.worktree'), 0) = 1)
        AND (instr(a.value || '/', b.value || '/') = 1 OR instr(b.value || '/', a.value || '/') = 1);
  `)
}

// Each session gets at most one automatic notice per event opening.
export function next(h, sid, owner, onlyRoute = false, plainOnly = false) {
  h.db.exec('BEGIN IMMEDIATE')
  try {
    h.expire(Date.now() / 1000)
    const event = take(h, sid, owner, onlyRoute, plainOnly)
    h.db.exec('COMMIT')
    notifyIdle(h)
    return event
  } catch (e) {
    h.db.exec('ROLLBACK')
    throw e
  }
}

// Peek one ready event without consuming or recording delivery (safe for dry-run / fallible wake bridges).
export function peekForSession(h, sid, { onlyRoute = false, plainOnly = false } = {}) {
  h.db.exec('BEGIN IMMEDIATE')
  try {
    h.expire(Date.now() / 1000)
    const event = available(h, sid, onlyRoute, plainOnly, true)
    h.db.exec('COMMIT')
    return event
  } catch (e) {
    h.db.exec('ROLLBACK')
    throw e
  }
}

// Atomically acknowledge delivery of a previously peeked event AFTER external wake succeeds.
export function ackForSession(h, sid, event) {
  if (!event) return false
  h.db.exec('BEGIN IMMEDIATE')
  try {
    if (event.wake) {
      h.run("UPDATE wakes SET state='delivered' WHERE id=? AND dest=? AND state='queued'", event.wake, sid)
    } else if (event.state && event.event) {
      h.run('INSERT OR IGNORE INTO attempts VALUES(?, ?)', event.event, sid)
      h.run('INSERT INTO lifecycle(sid, kind, task, at) VALUES(?, ?, ?, unixepoch())', sid, event.state, event.task)
    } else if (event.event && event.task) {
      h.run('INSERT OR IGNORE INTO attempts SELECT event, dest FROM notices WHERE event=?', event.event)
      h.run('INSERT OR IGNORE INTO attempts VALUES(?, ?)', event.event, sid)
      h.run('INSERT OR REPLACE INTO notices VALUES(?, ?, ?, unixepoch())', event.event, event.task, sid)
      h.run("INSERT INTO lifecycle(sid, kind, task, at) VALUES(?, 'notified', ?, unixepoch())", sid, event.task)
    }
    h.db.exec('COMMIT')
    return true
  } catch (e) {
    h.db.exec('ROLLBACK')
    throw e
  }
}

// Pull one ready event for a non-blocking wake bridge (e.g. Antigravity PreInvocation / Codex UserPromptSubmit).
export function pullForSession(h, sid, { onlyRoute = false, plainOnly = false, mailOnly = false, remind = false } = {}) {
  h.db.exec('BEGIN IMMEDIATE')
  try {
    h.expire(Date.now() / 1000)
    let event = mailOnly ? takeWake(h, sid, false, true) : available(h, sid, onlyRoute, plainOnly)
    // A notification is not a read receipt. Recover unread mail left by an
    // interrupted hook/bridge once on the next turn, never in a tool loop.
    if (!event && remind) {
      const row = h.get(`SELECT m.id, m.sender FROM deliveries d JOIN messages m ON m.id=d.message
        WHERE d.recipient=? AND m.priority!='fyi' AND m.sender<>?
          AND m.id>coalesce((SELECT message FROM mail_reminders WHERE sid=?),0)
        ORDER BY m.id DESC LIMIT 1`, sid, sid, sid)
      if (row) {
        h.run('INSERT OR REPLACE INTO mail_reminders VALUES(?, ?)', sid, row.id)
        event = { sender: row.sender, task: null, unread: row.id }
      }
    }
    h.db.exec('COMMIT')
    return event
  } catch (e) {
    h.db.exec('ROLLBACK')
    throw e
  }
}

// Serialize the final mail check with publishing the idle marker. A concurrent
// sender either reaches Stop or sees the marker and rings the App doorbell.
export function stopForAntigravity(h, sid, { idle, canContinue }) {
  h.db.exec('BEGIN IMMEDIATE')
  try {
    const ev = canContinue ? takeWake(h, sid, false, true) : undefined
    if (!ev) {
      h.run("INSERT INTO lifecycle(sid, kind, at) VALUES(?, 'stop', unixepoch())", sid)
      h.run(`INSERT INTO native_sessions VALUES(?, 'agy-idle', ?, ?)
        ON CONFLICT(sid) DO UPDATE SET owner='agy-idle', idle=excluded.idle, pulse=excluded.pulse
        WHERE owner='agy-idle' OR pulse<unixepoch()-15`, sid, Number(idle), Date.now() / 1000)
    }
    h.db.exec('COMMIT')
    return ev
  } catch (err) {
    h.db.exec('ROLLBACK')
    throw err
  }
}

function take(h, sid, owner, onlyRoute, plainOnly) {
  const live = h.get(
    `SELECT * FROM native_sessions JOIN sessions ON id=sid
     WHERE sid=? AND owner=? AND active=1`,
    sid,
    owner,
  )
  if (!live) throw new Error('Monitor replaced or session left')
  if (!live.idle) return
  return available(h, sid, onlyRoute, plainOnly)
}

function available(h, sid, onlyRoute = false, plainOnly = false, peek = false) {
  // A lease suppresses further task invitations, never peer communication.
  if (h.get("SELECT 1 FROM tasks WHERE owner=? AND state='working'", sid)) return takeWake(h, sid, peek, true)
  const direct = takeWake(h, sid, peek)
  if (direct) return direct

  // Review or reconciliation hint for the coordinator when a task transitions to submitted/held.
  const review = h.get(
    `SELECT t.id AS task, e.actor AS sender, e.id AS event, t.state
     FROM tasks t
     JOIN events e ON e.id = (SELECT max(id) FROM events WHERE task=t.id)
     LEFT JOIN coordinators c ON c.task=t.id
     WHERE coalesce(c.sid, t.creator)=? AND t.state IN ('submitted', 'held')
       AND (t.owner IS NULL OR t.owner<>t.creator OR c.sid IS NOT NULL)
       AND NOT EXISTS(SELECT 1 FROM attempts WHERE event=e.id AND dest=?)
     ORDER BY e.id LIMIT 1`,
    sid,
    sid,
  )
  if (review && peek) return review
  if (review) {
    h.run('INSERT INTO attempts VALUES(?, ?)', review.event, sid)
    h.run('INSERT INTO lifecycle(sid, kind, task, at) VALUES(?, ?, ?, unixepoch())', sid, review.state, review.task)
    return review
  }

  const row = h.get(
    `SELECT t.id AS task, t.creator AS sender,
       (SELECT max(id) FROM events WHERE task=t.id) AS event
     FROM tasks t
     WHERE state='open'
       AND creator<>?
       AND NOT EXISTS (SELECT 1 FROM coordinators WHERE task=t.id AND sid=?)
       AND NOT EXISTS (
         SELECT 1 FROM json_each(t.depends) d JOIN tasks dep ON dep.id=d.value WHERE dep.state!='done'
       )
       AND NOT EXISTS (SELECT 1 FROM recipients WHERE task=t.id AND sid<>?)
       AND (?=0 OR NOT EXISTS (SELECT 1 FROM packages WHERE task=t.id))
       AND (?=0 OR EXISTS (SELECT 1 FROM requirements WHERE task=t.id))
       AND NOT EXISTS (SELECT 1 FROM requirements WHERE task=t.id AND route NOT IN (SELECT route FROM offers WHERE sid=?))
       AND NOT EXISTS (SELECT 1 FROM conflicts WHERE task=t.id)
       AND NOT EXISTS (
         SELECT 1 FROM notices n WHERE n.event=(SELECT max(id) FROM events WHERE task=t.id)
           AND (n.at>unixepoch()-60 OR n.dest=?)
       )
       AND NOT EXISTS (
         SELECT 1 FROM attempts WHERE event=(SELECT max(id) FROM events WHERE task=t.id) AND dest=?
       )
     ORDER BY t.id LIMIT 1`,
    sid,
    sid,
    sid,
    Number(plainOnly),
    Number(onlyRoute),
    sid,
    sid,
    sid,
  )
  if (row && peek) return row
  if (row) {
    h.run('INSERT OR IGNORE INTO attempts SELECT event, dest FROM notices WHERE event=?', row.event)
    h.run('INSERT INTO attempts VALUES(?, ?)', row.event, sid)
    h.run('INSERT OR REPLACE INTO notices VALUES(?, ?, ?, unixepoch())', row.event, row.task, sid)
    h.run("INSERT INTO lifecycle(sid, kind, task, at) VALUES(?, 'notified', ?, unixepoch())", sid, row.task)
    return row
  }
}

export async function monitor(h, sid, signal, notify, owner = randomUUID(), onlyRoute = false, plainOnly = false) {
  install(h)
  h.call(sid, 'status')
  const acquired = h.run(
    `INSERT INTO native_sessions VALUES(?, ?, 1, unixepoch())
     ON CONFLICT(sid) DO UPDATE SET owner=excluded.owner, idle=1, pulse=unixepoch()
     WHERE pulse<unixepoch()-15 OR owner IN ('agy-idle','codex-wake')`,
    sid,
    owner,
  )
  if (!acquired.changes) return 'busy'
  let heartbeat = 0
  try {
    while (!signal.aborted) {
      if (Date.now() > heartbeat) {
        h.call(sid, 'status')
        h.run('UPDATE native_sessions SET pulse=unixepoch() WHERE sid=? AND owner=?', sid, owner)
        heartbeat = Date.now() + 5000
      }
      const e = next(h, sid, owner, onlyRoute, plainOnly)
      if (e && (await notify({ sid, ...e })) === false) return
      try {
        await delay(750, undefined, { signal })
      } catch (err) {
        if (!signal.aborted) throw err
      }
    }
  } finally {
    h.run('DELETE FROM native_sessions WHERE sid=? AND owner=?', sid, owner)
  }
}

// One-shot reactive gate (ideal for Antigravity background task wakeups or terminal workers).
export async function gate(h, sid, seconds, signal, onlyRoute = false) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400 || typeof onlyRoute !== 'boolean') {
    throw new Error('Expected timeout 1..86400 and boolean onlyRoute')
  }
  const deadline = AbortSignal.timeout(seconds * 1000)
  const stop = signal ? AbortSignal.any([deadline, signal]) : deadline
  let result = { sid, kind: 'timeout' }
  const state = await monitor(
    h,
    sid,
    stop,
    (e) => {
      result = { ...e, kind: e.state ?? (e.wake ? 'wake' : 'invitation') }
      return false
    },
    randomUUID(),
    onlyRoute,
  )
  if (state === 'busy') return { sid, kind: 'busy' }
  return signal?.aborted ? { sid, kind: 'cancelled' } : result
}

function takeWake(h, sid, peek = false, mailOnly = false) {
  const w = h.get(
    `SELECT * FROM wakes w WHERE dest=? AND state='queued'
     AND (?=0 OR task IS NULL)
     AND NOT EXISTS (SELECT 1 FROM requirements r WHERE r.task=w.task AND r.route NOT IN (SELECT route FROM offers WHERE sid=?))
     ORDER BY id LIMIT 1`,
    sid,
    Number(mailOnly),
    sid,
  )
  if (w) {
    if (!peek) h.run("UPDATE wakes SET state='delivered' WHERE id=?", w.id)
    return { wake: w.id, task: w.task, sender: w.sender }
  }
}

export function desktopSignal(h, sid) {
  h.db.exec('BEGIN IMMEDIATE')
  try {
    const idle = h.get(
      `SELECT (SELECT kind FROM lifecycle WHERE sid=? ORDER BY id DESC LIMIT 1) phase
       FROM sessions WHERE id=? AND active=1 AND host IN ('claude','claude-desktop')`,
      sid,
      sid,
    )
    let event
    if (idle && ['start', 'stop', 'rearm'].includes(idle.phase)) {
      const live = h.get('SELECT 1 FROM native_sessions WHERE sid=? AND pulse>=unixepoch()-15', sid)
      if (idle.phase === 'start' || live) event = takeWake(h, sid, false, true)
      else event = available(h, sid)
    }
    if (event) {
      h.run('DELETE FROM native_sessions WHERE sid=?', sid)
      h.run("UPDATE sessions SET host='claude-desktop', seen=unixepoch() WHERE id=?", sid)
      h.run("INSERT INTO lifecycle(sid, kind, task, at) VALUES(?, 'signal', ?, unixepoch())", sid, event.task)
    }
    h.db.exec('COMMIT')
    return event
  } catch (e) {
    h.db.exec('ROLLBACK')
    throw e
  }
}

export function notifyIdle(h) {
  try {
    const idle = h.all(
      `SELECT s.id FROM sessions s JOIN bindings b ON b.sid=s.id
       WHERE s.active=1 AND s.host IN ('claude','claude-desktop')
       AND NOT EXISTS(SELECT 1 FROM native_sessions WHERE sid=s.id AND pulse>=unixepoch()-15)
       AND (SELECT kind FROM lifecycle WHERE sid=s.id ORDER BY id DESC LIMIT 1) IN ('stop','rearm')
       AND NOT EXISTS(SELECT 1 FROM tasks WHERE owner=s.id AND state='working')`,
    )
    for (const { id } of idle) {
      const item = available(h, id, false, false, true)
      if (!item?.event) continue
      if (!h.run('INSERT OR IGNORE INTO desktop_bells VALUES(?, ?)', id, item.event).changes) continue
      if (!signalDesktop(h)) h.run('DELETE FROM desktop_bells WHERE sid=? AND event=?', id, item.event)
    }
  } catch (err) {
    process.emitWarning('CrossAgents desktop notification: ' + err.message)
  }
}
