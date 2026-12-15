import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Hub } from '../src/hub.mjs'
import { connectPlugin } from '../src/plugin-client.mjs'
import { isThreadBusy, runCodexWakeBridge } from '../src/codex-wake.mjs'

test('connectPlugin serves arbitrary routed capabilities (e.g. image.generate) over stdio bridge', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-prov-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  Hub.init(dir)
  const hub = new Hub(dir)
  t.after(() => hub.close())

  const imgRoute = { host: 'dsh', channel: 'art', model: 'imagen-4', capability: 'image.generate' }
  const conn = await connectPlugin({
    node: process.execPath,
    root: dir,
    provider: imgRoute,
    async respond(goal) {
      return JSON.stringify({ route: imgRoute, receipt: 'img_007', artifact: `out/${goal.slice(0, 8)}.png` })
    },
  })
  t.after(async () => {
    conn.dispose()
    await conn.done
  })

  const coord = hub.join('codex')
  const taskId = hub.call(coord, 'post', {
    key: 'art/cover',
    milestone: 'M1',
    goal: 'cover_bg',
    acceptance: 'PNG saved',
    writes: ['out/cover_bg.png'],
    route: imgRoute,
  })

  // Wait for provider bridge to claim & submit
  let task
  for (let i = 0; i < 40; i++) {
    task = hub.call(coord, 'task', { task: taskId })
    if (task.state === 'submitted') break
    await delay(100)
  }
  assert.equal(task.state, 'submitted')
  const proof = JSON.parse(task.result)
  assert.equal(proof.receipt, 'img_007')
  hub.call(coord, 'verify', { task: taskId, accept: true })
  assert.equal(hub.call(coord, 'task', { task: taskId }).state, 'done')
})

test('codex-wake bridge detects idle/busy rollout and queues wake cleanly in dryRun mode', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-cwake-'))
  const sessDir = mkdtempSync(join(tmpdir(), 'ca-codex-sess-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(sessDir, { recursive: true, force: true })
  })

  // Create a rollout with terminal event -> not busy (once older than 12s, or verify logic via fresh vs terminal)
  const tid = '01a27774-dead-beef-0001'
  mkdirSync(join(sessDir, '2026', '12', '15'), { recursive: true })
  const rollout = join(sessDir, '2026', '12', '15', `rollout-2026-12-15T10-00-00-${tid}.jsonl`)
  writeFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n')
  assert.equal(isThreadBusy(tid, sessDir), true)

  Hub.init(dir)
  const hub = new Hub(dir)
  t.after(() => hub.close())
  const codexSid = hub.register('codex', 'codex-dryrun-thread', { threadId: 'nonexistent-rollout-id' })
  const agySid = hub.join('antigravity')
  hub.call(agySid, 'ask', { to: [codexSid], text: 'Ping Codex!' })

  const ac = new AbortController()
  const events = []
  await runCodexWakeBridge({
    root: dir,
    intervalMs: 100,
    cooldownSec: 5,
    dryRun: true,
    signal: ac.signal,
    onEvent(ev) {
      events.push(ev)
      ac.abort()
    },
  })
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'queued')
  assert.equal(events[0].sid, codexSid)
  assert.equal(events[0].threadId, 'nonexistent-rollout-id')
  // dryRun MUST NOT write pid file and MUST NOT consume/lose the queued wake!
  assert.equal(existsSync(join(dir, '.crossagents', 'codex-wake.pid')), false)
  const remaining = hub.all("SELECT state FROM wakes WHERE dest=? AND state='queued'", codexSid)
  assert.equal(remaining.length, 1)
})
