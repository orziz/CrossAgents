import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const mcpBin = resolve(import.meta.dirname, '..', 'bin', 'ca-mcp.mjs')

function startClient(dir, label) {
  const child = spawn(process.execPath, [mcpBin, dir, label], { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: child.stdout })
  const pending = new Map()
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
  const close = () =>
    new Promise((resolve) => {
      child.once('close', resolve)
      child.stdin.end()
    })
  return { rpc, call, close }
}

test('two MCP clients collaborate end-to-end across initialize, send, post, claim, submit, verify', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-mcp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const a = startClient(dir, 'antigravity')
  const b = startClient(dir, 'claude')
  t.after(async () => {
    await a.close()
    await b.close()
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
