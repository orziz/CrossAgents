// Opt-in macOS diagnostic. Opens the project in Claude Desktop and contacts
// real sessions only if the app actually starts a new session for that folder.
// A draft alone will time out. Keep this script outside test discovery.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Hub } from '../src/hub.mjs'
import { claudeOrigin } from '../src/native.mjs'
import { collaborationEnabled } from '../src/claude-collaboration.mjs'

const [root, agy] = process.argv.slice(2)
const thread = process.env.CODEX_THREAD_ID
if (process.platform !== 'darwin' || !root || !thread || !/^[a-f0-9]{16}$/.test(agy)) {
  throw new Error('Run from Codex on macOS with PROJECT and the exact Antigravity App SID')
}

const h = new Hub(root)
let stage = 'preflight'
let joined
const report = (data) => console.log(JSON.stringify({ at: new Date(), stage, ...data }))
async function until(name, seconds, check) {
  stage = name
  const end = performance.now() + seconds * 1000
  do {
    const result = check()
    if (result) return result
    await delay(600)
  } while (performance.now() < end)
  throw new Error('Timed out waiting for ' + name)
}

function desktops(since) {
  const dir = join(homedir(), '.claude', 'sessions')
  const candidates = []
  for (const name of readdirSync(dir)) {
    if (!/^\d+\.json$/.test(name)) continue
    try {
      const s = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (s.entrypoint === 'claude-desktop' && Number.isFinite(s.startedAt) && s.startedAt >= since &&
          s.pid === parseInt(name, 10) && realpathSync(s.cwd) === h.root && claudeOrigin(s.pid) === 'claude-desktop') {
        candidates.push(s)
      }
    } catch { /* Process exited or its metadata is being replaced. */ }
  }
  return candidates
}

function idle(sid) {
  return h.get(`SELECT 1 FROM sessions s JOIN native_sessions n ON s.id=n.sid
    WHERE s.id=? AND s.active=1 AND n.idle=1
      AND ((s.host='agy' AND n.owner='agy-idle') OR (s.host='claude-desktop' AND n.pulse>=unixepoch()-15))
      AND (SELECT kind FROM lifecycle WHERE sid=s.id ORDER BY id DESC LIMIT 1)='stop'
      AND NOT EXISTS(SELECT 1 FROM deliveries WHERE recipient=s.id)
      AND NOT EXISTS(SELECT 1 FROM wakes WHERE dest=s.id AND state='queued')`, sid)
}

try {
  const target = h.get(`SELECT json_extract(meta,'$.conversationId') AS uuid FROM sessions
    WHERE id=? AND host='agy' AND json_extract(meta,'$.app')=1`, agy)
  if (!target?.uuid || h.bound('agy-' + target.uuid) !== agy || !idle(agy)) throw new Error('Target App is not idle and bound')
  if (!collaborationEnabled()) throw new Error('Claude Desktop collaboration disabled')

  // Include retired native IDs. Restoring a conversation can give it a new CA SID.
  const old = new Set(h.all(`SELECT json_extract(meta,'$.sessionId') AS uuid
    FROM sessions WHERE host LIKE 'claude%'`).map(s => s.uuid))
  for (const s of desktops(0)) old.add(s.sessionId)
  const cursor = () => h.get('SELECT coalesce(max(id),0) AS id FROM lifecycle').id
  const before = cursor()
  const since = Date.now()
  stage = 'open-folder'
  execFileSync('/usr/bin/open', ['-g', '-a', '/Applications/Claude.app', h.root], { timeout: 10000 })
  report({ requested: true })
  const fresh = () => {
    const sessions = desktops(since).filter(s => s.sessionId && !old.has(s.sessionId))
    if (sessions.length > 1) throw new Error('Multiple new desktop sessions, refusing ambiguous delivery')
    return sessions[0]
  }
  const { sessionId } = await until('new-desktop-process', 45, fresh)
  const binding = () => {
    const sid = h.bound('claude-' + sessionId)
    return sid && h.get(`SELECT s.id FROM sessions s JOIN lifecycle l ON l.sid=s.id
      WHERE s.id=? AND s.host='claude-desktop' AND s.active=1
        AND json_extract(s.meta,'$.sessionId')=? AND json_extract(s.meta,'$.startSource')='startup'
        AND l.kind='start' AND l.id>? AND NOT EXISTS(SELECT 1 FROM lifecycle WHERE sid=s.id AND id<=?)`,
    sid, sessionId, before, before)?.id
  }
  const cc = await until('SessionStart', 20, binding)
  report({ registered: cc })
  const ready = () => {
    const app = fresh()
    return app?.sessionId === sessionId && app.status === 'idle' && binding() === cc && idle(agy)
  }
  // A newly allocated desktop session may be listening on FileChanged
  // before its very first turn. Do not require a previous Stop to contact it.
  await until('initial-idle', 120, () => ready() && (idle(cc) ||
    h.get('SELECT kind FROM lifecycle WHERE sid=? ORDER BY id DESC LIMIT 1', cc)?.kind === 'start'))
  if (!collaborationEnabled() || h.bound('agy-' + target.uuid) !== agy) throw new Error('Target or authorization changed')
  const sender = h.nativeSid('codex') ?? (joined = h.register('codex', 'codex-' + thread, { threadId: thread }))
  const token = randomBytes(6).toString('hex').toUpperCase()
  const from = cursor()
  stage = 'send'
  const { id } = h.call(sender, 'send', { to: [cc], text:
    `请用你自己的 CA 身份向本项目反重力桌面会话 ${agy} 发送一条普通消息「PING ${token}，请只用 CA reply 回复本条 ACK-${token}，随后挂机」。发完结束本轮，等回复自动唤醒后收信即可。无需回我，不改文件。` })
  report({ request: id })
  const exchange = await until('reply-and-receipt', 180, () => h.get(`
    SELECT m.id AS ping, a.id AS ack, r.taken AS readPing, d.taken AS readAck, m.sent, a.sent AS replied
    FROM receipts req JOIN messages m ON m.sender=? AND m.sent>=req.taken
    JOIN receipts r ON r.message=m.id AND r.recipient=?
    JOIN messages a ON a.id=r.reply AND a.sender=r.recipient AND a.sent>=r.taken
    JOIN receipts d ON d.message=a.id AND d.recipient=m.sender AND d.taken>=a.sent
    WHERE req.message=? AND req.recipient=m.sender AND instr(m.text,?)>0 AND a.text=?`,
  cc, agy, id, token, 'ACK-' + token))
  report(exchange)
  await until('both-idle', 60, () => ready() && idle(cc))
  const events = h.all('SELECT sid,kind,at FROM lifecycle WHERE id>? AND sid IN (?,?) ORDER BY id', from, cc, agy)
  const has = (sid, kind, after, before = Infinity) =>
    events.some(e => e.sid === sid && e.kind === kind && e.at >= Math.floor(after) && e.at <= before)
  if (!has(agy, 'busy', exchange.sent, exchange.readPing) || !has(agy, 'stop', exchange.replied) ||
      !has(cc, 'stop', exchange.sent, exchange.replied) || !has(cc, 'busy', exchange.replied, exchange.readAck) ||
      !has(cc, 'stop', exchange.readAck)) throw new Error('Incomplete wake/standby evidence')
  report({ passed: true, events })
} catch (err) {
  report({ passed: false, error: err.message })
  process.exitCode = 1
} finally {
  if (joined) h.call(joined, 'leave')
  h.close()
}
