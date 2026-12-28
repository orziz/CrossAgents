import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Hub } from '../src/hub.mjs'

const mcpBin = resolve(import.meta.dirname, '..', 'bin', 'ca-mcp.mjs')

function startClient(dir, label, env = {}) {
  const child = spawn(process.execPath, [mcpBin, dir, label], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CA_DISABLE_CODEX_AUTO_WAKE: '1', ...env },
  })
  const rl = createInterface({ input: child.stdout })
  const pending = new Map()
  let failure, stderr = ''
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-4096) })
  const fail = error => {
    failure ??= error
    for (const { reject } of pending.values()) reject(failure)
    pending.clear()
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    fail(new Error(`MCP ${label} exited (${signal || code}): ${stderr}`))
    resolve()
  }))
  let nextId = 1
  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    const entry = pending.get(msg.id)
    if (entry) {
      pending.delete(msg.id)
      entry.resolve(msg)
    }
  })
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure)
      const id = nextId++
      pending.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  const call = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args })
    assert.ok(!res.error, JSON.stringify(res.error))
    assert.ok(!res.result.isError, res.result.content[0].text)
    return JSON.parse(res.result.content[0].text)
  }
  const close = () => {
    child.stdin.end()
    return closed
  }
  return { rpc, call, close }
}

test('MCP reuses the exact native session and disconnecting leaves it and the project preference intact', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-mcp-native-'))
  const hub = new Hub(Hub.init(dir))
  t.after(() => { hub.close(); rmSync(dir, { recursive: true, force: true }) })
  hub.setBrief(false)
  const sid = hub.register('agy', 'agy-window-0001', { conversationId: 'window-0001' })
  const other = hub.register('agy', 'agy-window-0002', { conversationId: 'window-0002' })
  const client = startClient(dir, 'agy', { ANTIGRAVITY_CONVERSATION_ID: 'window-0001' })
  try {
    const status = await client.call('status')
    assert.equal(status.me, sid)
    assert.equal(status.sessions.length, 2)
    const mail = await client.call('send', { to: ['agy'], text: 'check' })
    assert.deepEqual(mail.recipients, [other])
    const bad = await client.rpc('tools/call', { name: 'worktree', arguments: { action: 'clean', task: 1, force: 'false' } })
    assert.ok(bad.result.isError)
  } finally {
    await client.close()
  }
  assert.equal(hub.bound('agy-window-0001'), sid)
  assert.equal(hub.briefEnabled(), false)
  assert.equal(hub.call(other, 'inbox')[0].sender, sid)
})

test('two MCP clients collaborate end-to-end across initialize, send, post, claim, submit, verify', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-mcp-'))

  const a = startClient(dir, 'antigravity')
  const b = startClient(dir, 'claude')
  t.after(async () => {
    await Promise.all([a.close(), b.close()])
    rmSync(dir, { recursive: true, force: true })
  })

  const initA = await a.rpc('initialize', { protocolVersion: '2025-06-18' })
  assert.equal(initA.result.serverInfo.name, 'crossagents')
  assert.match(initA.result.serverInfo.version, /^\d+\.\d+\.\d+/)
  const tools = await a.rpc('tools/list')
  assert.ok(tools.result.tools.some((x) => x.name === 'worktree'))

  const statusB = await b.call('status')
  const sidB = statusB.me
  await a.call('send', { to: [sidB], text: 'Ready for task 1' })
  const msgs = await b.call('inbox')
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0].text, 'Ready for task 1')

  const taskId = await a.call('post', {
    key: 'feat/demo',
    milestone: 'M1',
    goal: 'Build demo module',
    acceptance: 'Tests pass',
    writes: ['src/demo.mjs'],
  })
  const token = await b.call('claim', { task: taskId })
  await b.call('submit', { task: taskId, token, result: 'done: 5/5 tests passed' })
  await a.call('verify', { task: taskId, accept: true })
  const finalTask = await a.call('task', { task: taskId })
  assert.equal(finalTask.state, 'done')
})
