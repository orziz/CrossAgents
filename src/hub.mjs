import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { randomBytes, createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { ensureGitExclude } from './git-exclude.mjs'
import { dirname, resolve, join } from 'node:path'
import { setup, signalDesktop, signalDsh, bell } from './standby.mjs'
import { install, notifyIdle } from './native.mjs'
import { signalCodex } from './codex-wake.mjs'
import { signalFromApp } from './agy-sidecar.mjs'
import { route, describe } from './route.mjs'

const CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, host TEXT, seen REAL, active INTEGER, meta TEXT);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, sender TEXT, text TEXT, sent REAL, priority TEXT DEFAULT 'normal');
CREATE TABLE IF NOT EXISTS deliveries(recipient TEXT, message INTEGER, PRIMARY KEY(recipient, message));
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY, goal TEXT, creator TEXT, depends TEXT,
  state TEXT, owner TEXT, token TEXT, expires REAL, result TEXT, checked_by TEXT
);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, task INTEGER, actor TEXT, op TEXT, at REAL, detail TEXT);
CREATE INDEX IF NOT EXISTS deadlines ON tasks(expires);
CREATE INDEX IF NOT EXISTS timeline ON events(task, id);
`

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function text(value) {
  check(typeof value === 'string' && value.trim(), 'Expected nonempty text')
  return value
}

const isId = (n) => Number.isSafeInteger(n) && n > 0
const dbPath = (root) => resolve(root, '.crossagents', 'hub.sqlite')
const leaseSeconds = 900
const sleepCell = new Int32Array(new SharedArrayBuffer(4))
const hostKey = (s) => ['antigravity', '反重力'].includes(s.toLowerCase()) ? 'agy' : s.toLowerCase()

export function worktreeCommit(task, result) {
  let proof
  try { proof = JSON.parse(result) } catch {}
  const sha = proof?.commit ?? proof?.headCommit
  check(typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha), 'Worktree result requires a full commit SHA')
  check(proof.branch === undefined || proof.branch === 'ca/task-' + task, 'Worktree result names a different branch')
  return sha
}

export function findProjectRoot(startDir) {
  let cur
  try {
    cur = realpathSync(resolve(startDir || process.cwd()))
  } catch {
    return null
  }
  for (;;) {
    if (existsSync(join(cur, '.crossagents', 'hub.sqlite'))) return cur
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

function packageSpec(a, depends) {
  check(typeof a.key === 'string' && /^[a-zA-Z0-9._/-]{1,160}$/.test(a.key), 'Invalid work key')
  const { writes = [], replay = false, worktree = false } = a
  check(
    Array.isArray(writes) && typeof replay === 'boolean' && typeof worktree === 'boolean',
    'Invalid work policy',
  )
  const paths = writes
    .map((p) => {
      check(
        typeof p === 'string' &&
          p.trim() &&
          !/[\\\x00:*?]/.test(p) &&
          !p.split('/').some((s) => ['', '.', '..'].includes(s)),
        'Expected relative write path',
      )
      return p
    })
    .sort()
  return JSON.stringify({
    goal: text(a.goal),
    depends,
    dest: a.dest === undefined ? null : a.dest,
    route: a.route === undefined ? null : route(a.route),
    milestone: text(a.milestone),
    acceptance: text(a.acceptance),
    writes: paths,
    locks: paths.map((p) => p.normalize('NFC').toLowerCase()),
    replay,
    worktree,
  })
}

function prepareDatabase(db, init = false) {
  db.exec('PRAGMA busy_timeout=10000')
  const columns = table => new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name))
  const deadline = performance.now() + 3000
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    let writing = false
    try {
      if (init) {
        // Journal-mode changes can report SQLITE_BUSY without waiting for
        // busy_timeout when two hosts initialize the same folder together.
        db.exec('PRAGMA journal_mode=WAL')
      } else {
        const sessions = columns('sessions')
        if (sessions.has('meta') && columns('messages').has('priority')) return
        // SQLite creates the file before the initializer commits the schema.
        // Wait for it instead of treating an empty database as a legacy hub.
        if (!sessions.size) {
          check(performance.now() < deadline, 'CrossAgents project initialization incomplete')
          Atomics.wait(sleepCell, 0, 0, delay)
          continue
        }
      }
      db.exec('BEGIN IMMEDIATE')
      writing = true
      if (init) db.exec(CORE_SCHEMA)
      // Recheck under the writer lock in case another host already migrated.
      if (!columns('sessions').has('meta')) db.exec('ALTER TABLE sessions ADD COLUMN meta TEXT')
      if (!columns('messages').has('priority')) db.exec("ALTER TABLE messages ADD COLUMN priority TEXT DEFAULT 'normal'")
      db.exec('COMMIT')
      return
    } catch (err) {
      if (writing) db.exec('ROLLBACK')
      if ((err.errcode & 255) !== 5 || performance.now() >= deadline) throw err
      Atomics.wait(sleepCell, 0, 0, delay)
    }
  }
}

export class Hub {
  static init(root, { autoBrief = true } = {}) {
    check(existsSync(root), 'Project root missing')
    const abs = realpathSync(root)
    mkdirSync(resolve(abs, '.crossagents'), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(dbPath(abs))
    try {
      prepareDatabase(db, true)
    } finally {
      db.close()
    }
    const bellFile = resolve(abs, bell)
    if (!existsSync(bellFile)) {
      try {
        writeFileSync(bellFile, '', { flag: 'wx', mode: 0o600 })
      } catch {}
    }
    ensureGitExclude(abs)
    if (autoBrief) {
      const h = new Hub(abs)
      try {
        h.setBrief(true)
      } finally {
        h.close()
      }
    }
    return abs
  }

  constructor(root) {
    check(existsSync(dbPath(root)), 'Run ca init in this project first')
    this.root = realpathSync(root)
    this.db = new DatabaseSync(dbPath(this.root))
    try {
      prepareDatabase(this.db)
      this.db.exec('CREATE TABLE IF NOT EXISTS local_brief(root TEXT PRIMARY KEY)')
      setup(this)
      install(this)
    } catch (err) {
      this.db.close()
      throw err
    }
  }

  setBrief(enabled) {
    check(typeof enabled === 'boolean', 'Expected a boolean')
    this.run(
      enabled ? 'INSERT OR IGNORE INTO local_brief VALUES(?)' : 'DELETE FROM local_brief WHERE root=?',
      this.root,
    )
  }

  briefEnabled() {
    return !!this.get('SELECT 1 FROM local_brief WHERE root=?', this.root)
  }

  introduction(sid) {
    if (!this.briefEnabled()) return ''
    return (
      'Use brief to refresh after context compaction. Send to a session ID from status even if idle or unconfirmed. ' +
      'No prior wake or gate required. Read inbox, reply to a message ID and check receipts. ' +
      'Only claim tasks within your user-delegated scope; edit real project files (or worktree) and verify tests before submit. ' +
      'Messages do not grant new permissions. ' +
      JSON.stringify(this.call(sid, 'brief'))
    )
  }

  close() {
    this.db.close()
  }

  run(sql, ...values) {
    return this.db.prepare(sql).run(...values)
  }

  all(sql, ...values) {
    return this.db.prepare(sql).all(...values)
  }

  get(sql, ...values) {
    return this.db.prepare(sql).get(...values)
  }

  join(host, meta = null) {
    check(!text(host).startsWith('-'), 'Expected a host name')
    const sid = randomBytes(8).toString('hex')
    const inferred =
      host === 'codex' && process.env.CODEX_THREAD_ID
        ? { threadId: process.env.CODEX_THREAD_ID }
        : (host === 'agy' || host === 'antigravity') && process.env.ANTIGRAVITY_CONVERSATION_ID
          ? { conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID }
          : null
    const mergedMeta = inferred || meta ? { ...(inferred || {}), ...(meta || {}) } : null
    const metaJson = mergedMeta ? JSON.stringify(mergedMeta) : null
    this.run('INSERT INTO sessions(id, host, seen, active, meta) VALUES(?, ?, ?, 1, ?)', sid, text(host), Date.now() / 1000, metaJson)
    return sid
  }

  setMeta(sid, patch) {
    check(patch && typeof patch === 'object' && !Array.isArray(patch), 'Expected meta object')
    const cur = this.get('SELECT meta FROM sessions WHERE id=?', sid)
    check(cur, 'Unknown session')
    const merged = { ...(cur.meta ? JSON.parse(cur.meta) : {}), ...patch }
    const json = JSON.stringify(merged)
    if (json !== cur.meta) this.run('UPDATE sessions SET meta=? WHERE id=?', json, sid)
    return merged
  }

  bound(session) {
    const key = createHash('sha256').update(text(session)).digest('hex')
    return this.get('SELECT id FROM bindings JOIN sessions ON sid=id WHERE binding=? AND active=1', key)?.id
  }

  // A native identity is scoped to this project and this host conversation.
  // Never attach to another window just because its host or working directory matches.
  nativeSid(host, env = process.env) {
    const matches = []
    for (const [kind, id] of [
      ['agy', env.ANTIGRAVITY_CONVERSATION_ID],
      ['codex', env.CODEX_THREAD_ID],
      ['claude', env.CLAUDE_CODE_SESSION_ID],
    ]) {
      if (!id || (host && hostKey(host) !== kind && !(kind === 'claude' && host.startsWith('claude-')))) continue
      const sid = this.bound(`${kind}-${id}`)
      if (sid) matches.push(sid)
    }
    if (matches.length === 1) return matches[0]
  }

  recipient(sid, target) {
    const name = text(target).trim()
    if (this.get('SELECT 1 FROM sessions WHERE active=1 AND id=?', name)) return name
    const candidates = /^[0-9a-f]{16}$/i.test(name)
      ? []
      : this.all('SELECT id, host FROM sessions WHERE active=1 AND id<>? ORDER BY seen DESC', sid)
          .filter((s) => hostKey(s.host) === hostKey(name))
    check(candidates.length, 'Inactive or unknown recipient. Use ca who for session IDs.')
    check(candidates.length === 1, 'Multiple matching sessions. Use ca who and specify one SID: ' + candidates.map((s) => s.id).join(', '))
    return candidates[0].id
  }

  register(host, session, meta = null) {
    const key = createHash('sha256').update(text(session)).digest('hex')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const old = this.get('SELECT id, meta FROM bindings JOIN sessions ON sid=id WHERE binding=? AND active=1', key)
      const sid = old?.id ?? this.join(host, meta)
      if (old && meta) {
        const merged = { ...(old.meta ? JSON.parse(old.meta) : {}), ...meta }
        this.run('UPDATE sessions SET meta=? WHERE id=?', JSON.stringify(merged), sid)
      }
      this.run('INSERT OR REPLACE INTO bindings VALUES(?, ?)', key, sid)
      this.db.exec('COMMIT')
      return sid
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  call(sid, op, args = {}) {
    check(args && typeof args === 'object' && !Array.isArray(args), 'Expected object')
    if (op === 'watch') return this.watch(sid, args)
    const result = this.transaction(sid, op, args)
    if (op === 'send' && result.priority === 'fyi') return result
    if (op === 'ask' || op === 'send' || op === 'reply') {
      signalDesktop(this, result.recipients)
      signalFromApp(this, sid, result.recipients)
    } else if (op === 'defer') {
      const dest = this.get('SELECT coalesce(c.sid, t.creator) AS id FROM tasks t LEFT JOIN coordinators c ON c.task=t.id WHERE t.id=?', args.task)
      if (dest) signalDesktop(this, [dest.id])
    }
    notifyIdle(this)
    if (['ask', 'send', 'reply', 'post', 'submit', 'verify', 'resume', 'handoff', 'defer'].includes(op)) {
      signalDsh(this)
      signalCodex(this)
    }
    return result
  }

  transaction(sid, op, args) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const now = Date.now() / 1000
      if (op !== 'status' || sid !== null) {
        check(
          this.run('UPDATE sessions SET seen=? WHERE id=? AND active=1', now, sid).changes,
          'Inactive or unknown session',
        )
      }
      this.expire(now)
      const result = this.dispatch(sid, op, args, now)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  expire(now) {
    for (const t of this.all('SELECT id, owner FROM tasks WHERE expires<=?', now)) {
      this.free(t.id, t.owner, 'expired', now)
    }
  }

  cursor() {
    return this.get('SELECT coalesce(max(id), 0) AS n FROM events').n
  }

  snapshot() {
    return this.transaction(null, 'status', {})
  }

  watch(sid, { cursor, timeout = 20 }) {
    check(Number.isSafeInteger(cursor) && cursor >= 0, 'Invalid cursor')
    check(Number.isInteger(timeout) && timeout >= 0 && timeout <= 60, 'Timeout must be 0..60')
    const until = performance.now() + timeout * 1000
    for (;;) {
      const unread = this.get('SELECT count(*) AS n FROM deliveries WHERE recipient=?', sid).n
      const left = until - performance.now()
      if (
        unread ||
        cursor !== this.cursor() ||
        left <= 0 ||
        this.get('SELECT 1 FROM tasks WHERE expires<=?', Date.now() / 1000)
      ) {
        return { unread, cursor: this.call(sid, 'status').cursor }
      }
      Atomics.wait(sleepCell, 0, 0, Math.min(400, left))
    }
  }

  event(task, sid, op, now, detail = null) {
    this.run('INSERT INTO events(task, actor, op, at, detail) VALUES(?, ?, ?, ?, ?)', task, sid, op, now, detail)
  }

  free(task, sid, reason, now) {
    const hold =
      this.get('SELECT 1 FROM recipients WHERE task=?', task) ||
      this.get("SELECT 1 FROM packages WHERE task=? AND json_extract(spec, '$.replay')=0", task)
    this.run('UPDATE tasks SET state=?, owner=NULL, token=NULL, expires=NULL WHERE id=?', hold ? 'held' : 'open', task)
    this.event(task, sid, reason, now)
  }

  dispatch(sid, op, a, now) {
    switch (op) {
      case 'brief': {
        const { unread } = this.get('SELECT count(*) unread FROM deliveries WHERE recipient=?', sid)
        const recent = this.all(
          `SELECT t.id, t.state,
            CASE WHEN t.owner=? THEN 'mine' WHEN t.owner IS NOT NULL THEN 'other' ELSE 'none' END AS ownership,
            (SELECT max(id) FROM events e WHERE e.task=t.id) AS revision
           FROM tasks t ORDER BY (t.owner=? AND t.state='working') IS TRUE DESC, revision DESC LIMIT 12`,
          sid,
          sid,
        )
        return { me: sid, unread, recent }
      }
      case 'activity':
        return this.run(
          "UPDATE tasks SET expires=? WHERE owner=? AND state='working' AND expires<?",
          now + leaseSeconds,
          sid,
          now + leaseSeconds - 60,
        ).changes
      case 'offer': {
        const key = route(a.route)
        if (a.remove === true) this.run('DELETE FROM offers WHERE sid=? AND route=?', sid, key)
        else this.run('INSERT OR IGNORE INTO offers VALUES(?, ?)', sid, key)
        return true
      }
      case 'task': {
        check(isId(a.task), 'Expected task number')
        const task = this.dispatch(sid, 'status', {}, now).tasks.find((t) => t.id === a.task)
        check(task, 'Unknown task')
        return task
      }
      case 'status': {
        const sessions = this.all(`
          SELECT s.id, s.host, s.seen, s.meta,
            CASE WHEN l.state!='idle' AND heartbeat>=unixepoch()-15 AND until>unixepoch() THEN 'waiting'
                 WHEN EXISTS (SELECT 1 FROM tasks WHERE owner=s.id AND state='working') THEN 'working'
                 WHEN EXISTS (SELECT 1 FROM native_sessions WHERE sid=s.id AND owner='agy-idle' AND idle=1) THEN 'idle'
                 WHEN EXISTS (SELECT 1 FROM native_sessions WHERE sid=s.id AND idle=1 AND (pulse>=unixepoch()-15 OR owner='codex-wake')) THEN 'monitoring'
                 WHEN seen<unixepoch()-60 THEN 'unconfirmed'
                 ELSE 'registered' END AS presence,
            (SELECT count(*) FROM wakes WHERE dest=s.id AND state='queued') AS pending,
            (SELECT count(*) FROM deliveries WHERE recipient=s.id) AS unread
          FROM sessions s LEFT JOIN listeners l ON s.id=l.sid WHERE active=1 AND s.host NOT LIKE '-%' ORDER BY seen DESC
        `)
        const tasks = this.all('SELECT id, goal, creator, depends, state, owner, expires, result, checked_by FROM tasks')
        const recipients = new Map(this.all('SELECT * FROM recipients').map((r) => [r.task, r.sid]))
        const routes = new Map(this.all('SELECT * FROM requirements').map((r) => [r.task, r.route]))
        const offers = this.all('SELECT * FROM offers')
        const specs = new Map(
          this.all('SELECT packages.*, sid FROM packages LEFT JOIN coordinators USING(task)').map((p) => [p.task, p]),
        )
        const conflicts = this.all('SELECT * FROM conflicts')
        for (const s of sessions) {
          s.meta = s.meta ? JSON.parse(s.meta) : undefined
          s.offers = offers.filter((o) => o.sid === s.id).map((o) => describe(o.route))
        }
        const done = new Set(tasks.filter((t) => t.state === 'done').map((t) => t.id))
        for (const t of tasks) {
          if (recipients.has(t.id)) t.dest = recipients.get(t.id)
          if (routes.has(t.id)) t.route = describe(routes.get(t.id))
          t.depends = JSON.parse(t.depends)
          t.blocked_by = t.depends.filter((id) => !done.has(id))
          const p = specs.get(t.id)
          if (p) {
            const { milestone, acceptance, writes, replay, worktree = false } = JSON.parse(p.spec)
            Object.assign(t, {
              coordinator: p.sid ?? t.creator,
              key: p.workKey,
              milestone,
              acceptance,
              writes,
              replay,
              worktree,
              conflicts: conflicts.filter((c) => c.task === t.id).map((c) => c.blocker),
            })
          }
        }
        return { me: sid, sessions, tasks, cursor: this.cursor() }
      }
      case 'leave':
        this.run('DELETE FROM native_sessions WHERE sid=?', sid)
        this.run('DELETE FROM offers WHERE sid=?', sid)
        this.run('UPDATE sessions SET active=0 WHERE id=?', sid)
        this.run("UPDATE wakes SET state='cancelled' WHERE dest=? AND state='queued'", sid)
        this.run('DELETE FROM listeners WHERE sid=?', sid)
        for (const t of this.all("SELECT id FROM tasks WHERE owner=? AND state='working'", sid)) {
          this.free(t.id, sid, op, now)
        }
        return true
      case 'receipts':
        check(isId(a.message), 'Expected message number')
        return this.all(
          `SELECT recipient, taken, reply,
             CASE WHEN reply IS NOT NULL THEN 'replied' WHEN taken IS NOT NULL THEN 'read' ELSE 'unread' END AS state
           FROM receipts r JOIN messages m ON m.id=r.message
           WHERE r.message=? AND m.sender=?`,
          a.message,
          sid,
        )
      case 'reply': {
        check(isId(a.message), 'Expected message number')
        const parent = this.get(
          `SELECT m.sender FROM receipts r JOIN messages m ON m.id=r.message
           WHERE r.message=? AND r.recipient=? AND r.taken IS NOT NULL AND r.reply IS NULL`,
          a.message,
          sid,
        )
        check(parent, 'Expected a received, unanswered message')
        const answer = this.dispatch(sid, 'send', { to: [parent.sender], text: a.text }, now)
        this.run('UPDATE receipts SET reply=? WHERE message=? AND recipient=?', answer.id, a.message, sid)
        return answer
      }
      case 'ask': {
        check(Array.isArray(a.to) && a.to.length && !a.to.some((v) => text(v).trim() === sid), 'Expected other recipients')
        check(a.priority !== 'fyi', 'Use send for silent messages')
        return this.dispatch(sid, 'send', { ...a, priority: a.priority ?? 'urgent' }, now)
      }
      case 'send': {
        check(Object.keys(a).every((k) => ['to', 'text', 'priority'].includes(k)), 'Unknown message field')
        const priority = a.priority ?? 'normal'
        check(['fyi', 'normal', 'urgent'].includes(priority), 'Invalid priority (fyi|normal|urgent)')
        check(a.to === undefined || Array.isArray(a.to), 'Invalid audience')
        const recipients = a.to === undefined
          ? this.all("SELECT id FROM sessions WHERE active=1 AND id<>? AND host NOT LIKE '-%'", sid).map((r) => r.id)
          : [...new Set(a.to.map((target) => this.recipient(sid, target)))]
        check(recipients.length, 'Invalid or empty audience')
        const id = this.run(
          'INSERT INTO messages(sender, text, sent, priority) VALUES(?, ?, ?, ?)',
          sid,
          text(a.text),
          now,
          priority,
        ).lastInsertRowid
        for (const dest of recipients) {
          this.run('INSERT INTO deliveries VALUES(?, ?)', dest, id)
          this.run('INSERT INTO receipts(message, recipient) VALUES(?, ?)', id, dest)
          if (priority !== 'fyi' && dest !== sid) {
            this.run(
              `INSERT INTO wakes(dest, sender, message, state, at)
               SELECT ?, ?, ?, 'queued', unixepoch() WHERE NOT EXISTS
               (SELECT 1 FROM wakes WHERE dest=? AND sender=? AND message IS NOT NULL AND state='queued')`,
              dest,
              sid,
              id,
              dest,
              sid,
            )
          }
        }
        return { id, recipients, priority }
      }
      case 'inbox': {
        const peek = a.peek === true
        const rows = this.all(
          `SELECT m.* FROM deliveries d JOIN messages m ON d.message=m.id
           WHERE d.recipient=? ORDER BY m.id`,
          sid,
        )
        if (!peek) {
          this.run('UPDATE receipts SET taken=? WHERE recipient=? AND taken IS NULL', now, sid)
          this.run('DELETE FROM deliveries WHERE recipient=?', sid)
          this.run("UPDATE wakes SET state='delivered' WHERE dest=? AND message IS NOT NULL AND state='queued'", sid)
        }
        return rows
      }
      case 'reserve': {
        check(a.key !== undefined && !a.replay && a.dest === undefined, 'Local reservations require a key, no dest and no automatic replay')
        const existing = this.get('SELECT task FROM packages WHERE workKey=?', text(a.key))
        const task = this.dispatch(sid, 'post', a, now)
        if (existing) return { task }
        return { task, token: this.acquire(task, sid, now) }
      }
      case 'post': {
        const fields = ['goal', 'depends', 'route']
        if (a.dest !== undefined) {
          fields.push('dest')
          check(
            a.route === undefined &&
              a.dest !== sid &&
              this.get('SELECT 1 FROM sessions WHERE id=? AND active=1', text(a.dest)),
            'Expected a different active session for dest',
          )
        }
        if (a.key !== undefined) fields.push('key', 'milestone', 'acceptance', 'writes', 'replay', 'worktree')
        check(Object.keys(a).every((k) => fields.includes(k)), 'Unknown task field')
        const { depends = [] } = a
        check(
          Array.isArray(depends) && depends.every((d) => isId(d) && this.get('SELECT id FROM tasks WHERE id=?', d)),
          'Invalid dependency',
        )
        const spec = a.key === undefined ? null : packageSpec(a, depends)
        if (spec) {
          const prior = this.get('SELECT * FROM packages WHERE workKey=?', a.key)
          if (prior) {
            const original = JSON.parse(prior.spec)
            // Legacy specs predate worktree and dest. Restore the original
            // recipient from the task, never from the new request.
            original.worktree ??= false
            original.dest ??= this.get('SELECT sid FROM recipients WHERE task=?', prior.task)?.sid ?? null
            check(isDeepStrictEqual(original, JSON.parse(spec)), 'Work key already bound to different scope')
            return prior.task
          }
        }
        const id = this.run(
          "INSERT INTO tasks(goal, creator, depends, state) VALUES(?, ?, ?, 'open')",
          text(a.goal),
          sid,
          JSON.stringify(depends),
        ).lastInsertRowid
        if (a.dest !== undefined) this.run('INSERT INTO recipients VALUES(?, ?)', id, a.dest)
        if (a.route !== undefined) this.run('INSERT INTO requirements VALUES(?, ?)', id, route(a.route))
        if (spec) this.run('INSERT INTO packages VALUES(?, ?, ?)', id, a.key, spec)
        this.event(id, sid, op, now)
        return id
      }
    }

    const { task, token } = a
    check(isId(task), 'Expected task ID')
    const t = this.get('SELECT * FROM tasks WHERE id=?', task)
    check(t, 'Unknown task')
    if (op === 'history') return this.all('SELECT * FROM events WHERE task=? ORDER BY id', task)

    const pkg = this.get('SELECT sid FROM packages LEFT JOIN coordinators USING(task) WHERE task=?', task)
    const coordinator = pkg?.sid ?? t.creator

    if (op === 'defer') {
      check(t.state === 'open' && sid !== coordinator, 'Expected open invitation')
      const n = this.get(
        'SELECT * FROM notices WHERE event=(SELECT max(id) FROM events WHERE task=?) AND dest=?',
        task,
        sid,
      )
      check(n && n.at > 0, 'No current invitation')
      const reason = text(a.reason)
      this.run('UPDATE notices SET at=0 WHERE event=?', n.event)
      this.run("INSERT INTO lifecycle(sid, kind, task, at) VALUES(?, 'deferred', ?, unixepoch())", sid, task)
      if (this.get('SELECT 1 FROM sessions WHERE id=? AND active=1', coordinator)) {
        this.dispatch(sid, 'ask', { to: [coordinator], text: 'Task ' + task + ' deferred: ' + reason }, now)
      }
      return true
    }

    if (['verify', 'resume'].includes(op) && (pkg || this.get('SELECT 1 FROM recipients WHERE task=?', task))) {
      check(coordinator === sid, 'Expected current coordinator')
    }
    if (op === 'adopt') {
      check(pkg && t.state !== 'done' && sid !== t.owner, 'Cannot adopt package')
      check(!this.get('SELECT 1 FROM sessions WHERE id=? AND active=1', coordinator), 'Coordinator still active')
      this.run('INSERT OR REPLACE INTO coordinators VALUES(?, ?)', task, sid)
      this.event(task, sid, op, now, text(a.reason))
      return true
    }
    if (op === 'handoff') {
      check(pkg && (pkg.sid ?? t.creator) === sid && t.state !== 'done', 'Expected current coordinator')
      check(
        a.dest !== sid && a.dest !== t.owner && this.get('SELECT 1 FROM sessions WHERE id=? AND active=1', text(a.dest)),
        'Invalid coordinator',
      )
      this.run('INSERT OR REPLACE INTO coordinators VALUES(?, ?)', task, a.dest)
      this.event(task, sid, op, now, a.dest)
      return true
    }
    if (op === 'resume') {
      check(t.state === 'held', 'Expected held task')
      this.run("UPDATE tasks SET state='open' WHERE id=?", task)
      this.event(task, sid, op, now, text(a.reason))
      return true
    }
    if (op === 'claim') {
      check(!this.get('SELECT 1 FROM recipients WHERE task=? AND sid<>?', task, sid), 'Task assigned to another session')
      check(
        !this.get(
          'SELECT 1 FROM requirements WHERE task=? AND route NOT IN (SELECT route FROM offers WHERE sid=?)',
          task,
          sid,
        ),
        'Route does not match',
      )
      check(t.state === 'open', 'Task unavailable')
      check(
        !this.get(
          'SELECT 1 FROM packages LEFT JOIN coordinators USING(task) WHERE task=? AND coalesce(sid, ?)=?',
          task,
          t.creator,
          sid,
        ),
        'Work package needs another session',
      )
      return this.acquire(task, sid, now)
    }
    if (op === 'withdrawRequest') {
      check(!pkg && t.creator === sid && ['open', 'working', 'submitted'].includes(t.state), 'Expected own unfinished plain request')
      this.run("UPDATE tasks SET state='cancelled', token=NULL, expires=NULL WHERE id=?", task)
      this.event(task, sid, op, now, text(a.reason))
      return true
    }
    if (op === 'verify') {
      const { accept = true } = a
      check(t.state === 'submitted', 'Nothing to verify')
      check(typeof accept === 'boolean' && Object.keys(a).every((k) => ['task', 'accept'].includes(k)), 'Invalid verdict')
      if (accept) {
        this.run("UPDATE tasks SET state='done', checked_by=? WHERE id=?", sid, task)
      } else {
        this.run(
          `UPDATE tasks SET state=CASE WHEN EXISTS
            (SELECT 1 FROM packages WHERE task=? AND json_extract(spec, '$.replay')=0)
            OR EXISTS (SELECT 1 FROM recipients WHERE task=tasks.id) THEN 'held' ELSE 'open' END,
            owner=NULL, result=NULL WHERE id=?`,
          task,
          task,
        )
      }
      this.event(task, sid, op, now, accept ? 'accepted' : 'rejected')
      return true
    }

    check(t.state === 'working' && t.owner === sid && token === t.token, 'Stale lease or wrong session')
    if (op === 'providerFailed') {
      check(!pkg && this.get('SELECT 1 FROM requirements WHERE task=?', task), 'Expected plain routed task')
      this.run("UPDATE tasks SET state='cancelled', token=NULL, expires=NULL WHERE id=?", task)
      this.event(task, sid, op, now, 'Outcome unknown; do not replay')
    } else if (op === 'release') {
      this.free(task, sid, op, now)
    } else if (op === 'renew') {
      this.run('UPDATE tasks SET expires=? WHERE id=?', now + leaseSeconds, task)
      this.event(task, sid, op, now)
      return now + leaseSeconds
    } else if (op === 'submit') {
      if (this.get("SELECT 1 FROM packages WHERE task=? AND json_extract(spec,'$.worktree')=1", task)) {
        worktreeCommit(task, a.result)
      }
      const required = this.get('SELECT route FROM requirements JOIN packages USING(task) WHERE task=?', task)
      if (required) {
        const proof = JSON.parse(text(a.result))
        check(
          route(proof.route) === required.route && text(proof.receipt) && text(proof.artifact),
          'Invalid route receipt',
        )
      }
      this.run("UPDATE tasks SET state='submitted', result=?, token=NULL, expires=NULL WHERE id=?", text(a.result), task)
      this.event(task, sid, op, now, a.result)
    } else {
      throw new Error('Unknown operation')
    }
    return true
  }

  acquire(task, sid, now) {
    check(!this.get('SELECT 1 FROM conflicts WHERE task=?', task), 'Write conflict')
    for (const dep of JSON.parse(this.get('SELECT depends FROM tasks WHERE id=?', task).depends)) {
      check(this.get('SELECT state FROM tasks WHERE id=?', dep)?.state === 'done', 'Unfinished dependency')
    }
    const token = randomBytes(24).toString('hex')
    check(
      this.run(
        "UPDATE tasks SET state='working', owner=?, token=?, expires=? WHERE id=? AND state='open'",
        sid,
        token,
        now + leaseSeconds,
        task,
      ).changes,
      'Task unavailable',
    )
    this.event(task, sid, 'claim', now)
    return token
  }
}
