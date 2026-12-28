#!/usr/bin/env node
import readline from 'node:readline'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Hub, findProjectRoot } from '../src/hub.mjs'

const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
import { gate } from '../src/native.mjs'
import { wait, wake } from '../src/standby.mjs'
import { createWorktree, listWorktrees, diffWorktree, mergeWorktree, cleanWorktree } from '../src/worktree.mjs'

const [directory, label] = process.argv.slice(2)
const host = label || process.env.CA_HOST || 'mcp'
const targetDir = directory || process.env.CA_ROOT || findProjectRoot(process.cwd()) || process.cwd()
const root = findProjectRoot(targetDir) || Hub.init(resolve(targetDir), { autoBrief: true })

const PROTOCOLS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
const DEFAULT_PROTOCOL = '2025-06-18'
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isId = (v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
const int = { type: 'integer' }
const str = { type: 'string' }
const bool = { type: 'boolean' }
const schema = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
})

const routeSchema = schema({ host: str, channel: str, model: str, capability: str }, ['host', 'channel', 'model', 'capability'])

const TOOLS = [
  { name: 'brief', description: 'Refresh project task IDs, states, and ownership without consuming messages.', inputSchema: schema() },
  { name: 'status', description: 'Get active sessions, offers, and tasks on the board.', inputSchema: schema() },
  { name: 'task', description: 'Read a single task by ID.', inputSchema: schema({ task: int }, ['task']) },
  { name: 'send', description: 'Direct mail to session IDs or a unique host such as agy. No prior wake needed, even when idle. Omit to only for broadcast.', inputSchema: schema({ text: str, to: { type: 'array', items: str }, priority: { type: 'string', enum: ['fyi', 'normal', 'urgent'] } }, ['text']) },
  { name: 'ask', description: 'Send urgent direct mail. Notification is automatic. Use receipts to check read/reply state.', inputSchema: schema({ to: { type: 'array', items: str }, text: str }, ['to', 'text']) },
  { name: 'inbox', description: 'Read unread messages (set peek:true to inspect without consuming).', inputSchema: schema({ peek: bool }) },
  { name: 'reply', description: 'Reply once to a received message.', inputSchema: schema({ message: int, text: str }, ['message', 'text']) },
  { name: 'receipts', description: 'Check delivery and reply receipts for a message you sent.', inputSchema: schema({ message: int }, ['message']) },
  { name: 'offer', description: 'Advertise a capability route (or remove:true to withdraw).', inputSchema: schema({ route: routeSchema, remove: bool }, ['route']) },
  { name: 'post', description: 'Post a task or keyed work package (supports writes locks, depends DAG, worktree:true, dest, route).', inputSchema: schema({ goal: str, key: str, milestone: str, acceptance: str, writes: { type: 'array', items: str }, replay: bool, worktree: bool, dest: str, route: routeSchema, depends: { type: 'array', items: int } }, ['goal']) },
  { name: 'claim', description: 'Atomically claim an open task and obtain a lease token.', inputSchema: schema({ task: int }, ['task']) },
  { name: 'renew', description: 'Extend lease for a claimed task.', inputSchema: schema({ task: int, token: str }, ['task', 'token']) },
  { name: 'release', description: 'Release a claimed task lease.', inputSchema: schema({ task: int, token: str }, ['task', 'token']) },
  { name: 'submit', description: 'Submit completed work evidence and verification proof.', inputSchema: schema({ task: int, token: str, result: str }, ['task', 'token', 'result']) },
  { name: 'verify', description: 'Accept or reject (accept:false) a submitted task.', inputSchema: schema({ task: int, accept: bool }, ['task']) },
  { name: 'defer', description: 'Decline an automatic invitation with reason.', inputSchema: schema({ task: int, reason: str }, ['task', 'reason']) },
  { name: 'handoff', description: 'Transfer coordinator role for a work package.', inputSchema: schema({ task: int, dest: str }, ['task', 'dest']) },
  { name: 'adopt', description: 'Adopt coordination after the previous coordinator left.', inputSchema: schema({ task: int, reason: str }, ['task', 'reason']) },
  { name: 'resume', description: 'Reopen a held task after reconciling prior effects.', inputSchema: schema({ task: int, reason: str }, ['task', 'reason']) },
  { name: 'history', description: 'Read audit event timeline for a task.', inputSchema: schema({ task: int }, ['task']) },
  { name: 'wake', description: 'Queue a standalone signal. Unnecessary before or after send, ask or reply.', inputSchema: schema({ dest: str, task: int }, ['dest']) },
  { name: 'wait', description: 'Wait for a directed wake signal.', inputSchema: schema({ timeout: { type: 'integer', minimum: 1, maximum: 86400 } }) },
  { name: 'gate', description: 'One-shot wait for wake, review, or eligible open task.', inputSchema: schema({ timeout: { type: 'integer', minimum: 1, maximum: 86400 }, onlyRoute: bool }) },
  { name: 'watch', description: 'Wait for board event cursor change.', inputSchema: schema({ cursor: { type: 'integer', minimum: 0 }, timeout: { type: 'integer', minimum: 0, maximum: 60 } }, ['cursor']) },
  { name: 'worktree', description: 'Manage isolated Git worktrees for parallel real-file editing (action: create|list|diff|merge|clean).', inputSchema: schema({ action: { type: 'string', enum: ['create', 'list', 'diff', 'merge', 'clean'] }, task: int, baseRef: str, cleanup: bool, force: bool }, ['action']) },
]

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name))
const hub = new Hub(root)
const native = hub.nativeSid(label || process.env.CA_HOST)
let sid
try {
  sid = native || hub.join(host)
} catch (err) {
  try {
    hub.close()
  } catch {}
  process.stderr.write(`${err instanceof Error ? err.message : err}\n`)
  process.exit(1)
}

let closed = false
const waits = new Map()
const shutdown = (leave) => {
  if (closed) return
  closed = true
  for (const controller of waits.values()) controller.abort()
  if (leave && !native) {
    try {
      hub.call(sid, 'leave')
    } catch {}
  }
  try {
    hub.close()
  } catch {}
}

const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const ok = (id, result) => write({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })

const handle = async (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return fail(null, -32700, 'Parse error')
  }
  if (!isObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
    const id = isObj(msg) && Object.hasOwn(msg, 'id') && isId(msg.id) ? msg.id : null
    return fail(id, -32600, 'Invalid Request')
  }
  if (!Object.hasOwn(msg, 'id')) {
    if (msg.method === 'notifications/cancelled') waits.get(msg.params?.requestId)?.abort()
    return
  }
  if (!isId(msg.id)) return fail(null, -32600, 'Invalid Request')
  if (msg.params !== undefined && !isObj(msg.params)) return fail(msg.id, -32602, 'Invalid params')
  const params = msg.params ?? {}

  if (msg.method === 'initialize') {
    const protocolVersion = PROTOCOLS.has(params.protocolVersion) ? params.protocolVersion : DEFAULT_PROTOCOL
    const instructions = hub.introduction(sid)
    return ok(msg.id, {
      ...(instructions ? { instructions } : {}),
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'crossagents', version: pkgVersion },
    })
  }
  if (msg.method === 'ping') return ok(msg.id, {})
  if (msg.method === 'tools/list') return ok(msg.id, { tools: TOOLS })
  if (msg.method === 'tools/call') {
    if (typeof params.name !== 'string' || !TOOL_NAMES.has(params.name)) return fail(msg.id, -32602, 'Unknown tool')
    if (params.arguments !== undefined && !isObj(params.arguments)) return fail(msg.id, -32602, 'Invalid arguments')
    try {
      const args = params.arguments ?? {}
      let value
      if (params.name === 'wait' || params.name === 'gate') {
        if (waits.size) throw new Error('Already waiting')
        const controller = new AbortController()
        waits.set(msg.id, controller)
        try {
          value =
            params.name === 'gate'
              ? await gate(hub, sid, args.timeout ?? 20, controller.signal, args.onlyRoute ?? false)
              : await wait(hub, sid, args.timeout ?? 30, controller.signal)
        } finally {
          waits.delete(msg.id)
        }
        if (closed || controller.signal.aborted) return
      } else if (params.name === 'wake') {
        value = wake(hub, sid, args.dest, args.task)
      } else if (params.name === 'worktree') {
        if (!['list', 'create', 'diff', 'merge', 'clean'].includes(args.action)) throw new Error('Invalid worktree action')
        if (args.action !== 'list' && (!Number.isSafeInteger(args.task) || args.task <= 0)) throw new Error('Expected task ID')
        if (['force', 'cleanup'].some((k) => args[k] !== undefined && typeof args[k] !== 'boolean')) throw new Error('Expected boolean flags')
        if (args.action === 'list') value = listWorktrees(root)
        else if (args.action === 'create') value = createWorktree(root, args.task, { baseRef: args.baseRef || 'HEAD' })
        else if (args.action === 'diff') value = diffWorktree(root, args.task)
        else if (args.action === 'merge') value = mergeWorktree(root, args.task, { cleanup: !!args.cleanup, hub })
        else if (args.action === 'clean') value = cleanWorktree(root, args.task, { force: !!args.force })
      } else {
        value = hub.call(sid, params.name, args)
      }
      return ok(msg.id, { content: [{ type: 'text', text: JSON.stringify(value ?? null) }] })
    } catch (err) {
      if (closed) return
      return ok(msg.id, { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true })
    }
  }
  return fail(msg.id, -32601, 'Method not found')
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', handle)
rl.on('close', () => shutdown(true))
process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') {
    shutdown(true)
    rl.close()
  }
})
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    shutdown(true)
    rl.close()
    process.stdin.pause()
  })
}
