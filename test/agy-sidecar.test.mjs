import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Hub } from '../src/hub.mjs'
import { setupHooks } from '../src/setup.mjs'
import { deliverAppMail, listenForAppMail, registerAppIdle, sidecarPath } from '../src/agy-sidecar.mjs'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ca-app-'))
  const hub = new Hub(Hub.init(home))
  t.after(() => {
    hub.close()
    rmSync(home, { recursive: true, force: true })
  })
  const id = randomUUID()
  const sid = hub.register('agy', 'agy-' + id, { conversationId: id })
  const sender = hub.join('claude-desktop')
  const entry = { root: hub.root, sid, id }
  const app = join(home, '.gemini', 'antigravity')
  const input = { conversationId: id, artifactDirectoryPath: join(app, 'brain', id) }
  const data = join(app, 'sidecar_data', 'crossagents', 'data')
  const setup = (remove = false) => setupHooks({ global: true, hosts: ['agy-push'], home, remove })
  const idle = () => hub.run("INSERT OR REPLACE INTO native_sessions VALUES(?, 'agy-idle', 1, ?)", sid, Date.now() / 1000)
  return { home, hub, sender, entry, input, data, setup, idle }
}

test('App sidecar is opt-in, keeps other settings and only accepts App hook paths', t => {
  const { home, hub, entry, input, setup } = fixture(t)
  const file = join(home, '.gemini', 'config', 'config.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
  writeFileSync(file, JSON.stringify({ sidecars: { another: { enabled: true } }, model: 'kept' }))
  assert.equal(registerAppIdle(hub, entry.sid, input, home), false)
  setup()
  setup()
  assert.equal(read().sidecars.crossagents.enabled, true)
  assert.equal(JSON.parse(readFileSync(sidecarPath(home), 'utf8')).agent_permissions, undefined)
  assert.equal(registerAppIdle(hub, entry.sid, { ...input, artifactDirectoryPath: '/cli' }, home), false)
  assert.equal(registerAppIdle(hub, entry.sid, input, home), true)
  setup(true)
  assert.equal(existsSync(sidecarPath(home)), false)
  assert.equal(read().sidecars.crossagents.enabled, false)
  assert.equal(read().sidecars.another.enabled, true)
  assert.equal(read().model, 'kept')
})

test('App delivery targets one idle binding, preserves mail on failure, and never sends the payload to agentapi', async t => {
  const { hub, entry, sender, idle } = fixture(t)
  const calls = []
  const notify = async (...args) => { calls.push(args) }
  const message = hub.call(sender, 'send', { to: [entry.sid], text: 'private message' })
  assert.equal(await deliverAppMail(entry, notify), false)
  idle()
  assert.equal(await deliverAppMail({ ...entry, id: randomUUID() }, notify), false)
  assert.equal(await deliverAppMail({ ...entry, sid: sender }, notify), false)
  await assert.rejects(deliverAppMail(entry, async () => { throw new Error('unavailable') }), /unavailable/)
  assert.equal(hub.get("SELECT count(*) n FROM wakes WHERE state='queued'").n, 1)
  const attempts = await Promise.all([deliverAppMail(entry, notify), deliverAppMail(entry, notify)])
  assert.deepEqual(attempts, [true, false])
  assert.equal(await deliverAppMail(entry, notify), false)
  assert.deepEqual(calls, [[entry.id, entry.sid]])
  assert.equal(hub.call(sender, 'receipts', { message: message.id })[0].state, 'unread')
  assert.equal(hub.call(entry.sid, 'inbox')[0].text, 'private message')
})

test('App listener picks up live registrations and real doorbells without waking on fyi', async t => {
  const { hub, home, entry, input, sender, data, setup } = fixture(t)
  setup()
  const env = { HOME: home, PATH: process.env.PATH, CA_DISABLE_CODEX_AUTO_WAKE: '1' }
  const cli = (sid, ...args) => execFileSync(process.execPath,
    [resolve(import.meta.dirname, '..', 'bin', 'ca.mjs'), '--root', home, '--sid', sid, ...args], { env, timeout: 3000 })
  const calls = []
  const close = listenForAppMail(data, async (...args) => { calls.push(args) })
  try {
    const hook = resolve(import.meta.dirname, '..', 'src', 'hook.mjs')
    execFileSync(process.execPath, [hook, 'agy', 'stop'], {
      env, input: JSON.stringify({ ...input, cwd: home, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }), timeout: 3000,
    })
    assert.equal(JSON.parse(readFileSync(join(data, entry.id + '.json'), 'utf8')).sid, entry.sid)
    cli(sender, 'send', '--to', 'agy', '--fyi', 'note')
    await delay(950)
    assert.equal(calls.length, 0)
    const ask = JSON.parse(cli(sender, 'ask', entry.sid, 'check'))
    const codex = hub.register('codex', 'codex-test-0001', { threadId: 'test-0001' })
    cli(codex, 'send', '--to', 'agy', 'also check')
    for (let i = 0; i < 50 && !calls.length; i++) await delay(40)
    assert.deepEqual(calls, [[entry.id, entry.sid]])
    assert.equal(JSON.parse(cli(sender, 'receipts', ask.id))[0].state, 'unread')
    assert.equal(JSON.parse(cli(entry.sid, 'inbox')).length, 3)
    cli(entry.sid, 'reply', ask.id, 'ack')
    assert.equal(JSON.parse(cli(sender, 'receipts', ask.id))[0].state, 'replied')
  } finally {
    close()
  }
})

test('in-App send uses the existing conversation and exact agentapi arguments without a sidecar', t => {
  const { hub, home, entry, idle } = fixture(t)
  const origin = randomUUID()
  hub.register('agy', 'agy-' + origin, { conversationId: origin, app: true })
  hub.setMeta(entry.sid, { app: true })
  idle()
  const bin = join(home, '.gemini', 'antigravity', 'bin')
  mkdirSync(bin, { recursive: true })
  const log = join(home, 'agentapi-call.json')
  writeFileSync(join(bin, 'agentapi'), `#!/usr/bin/env node
require('fs').writeFileSync(process.env.CALL_LOG, JSON.stringify(process.argv.slice(2)))
console.log('{"ok":true}')
`, { mode: 0o700 })
  const env = {
    HOME: home, CALL_LOG: log, PATH: process.env.PATH, CA_DISABLE_CODEX_AUTO_WAKE: '1',
    ANTIGRAVITY_CONVERSATION_ID: origin, ANTIGRAVITY_LS_ADDRESS: 'test-only',
  }
  const ca = resolve(import.meta.dirname, '..', 'bin', 'ca.mjs')
  execFileSync(process.execPath, [ca, '--root', home, 'send', '--to', entry.sid, 'private-body'], { env, timeout: 3000 })
  const args = JSON.parse(readFileSync(log, 'utf8'))
  assert.deepEqual(args.slice(0, 3), ['send-message', '--title=CrossAgents', entry.id])
  assert.equal(args.length, 4)
  assert.ok(args[3].includes(entry.sid))
  assert.doesNotMatch(args[3], /private-body/)
  assert.equal(hub.get("SELECT count(*) n FROM wakes WHERE state='queued'").n, 0)
  assert.equal(hub.call(entry.sid, 'inbox')[0].text, 'private-body')
})
