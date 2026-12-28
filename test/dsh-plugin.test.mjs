import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Hub } from '../src/hub.mjs'
import { apply as applyDshPlugin, name as pluginName, isSubagent } from '../src/dsh-plugin.mjs'

function makeMockCordis() {
  const listeners = new Map()
  const cleanups = []
  return {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    emit(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    dispose() {
      for (const fn of cleanups.splice(0)) fn()
    },
  }
}

function makeMockAgent({ id, cwd, status = 'idle', origin, parentSession, delegationDepth, failFollowup = false }) {
  const injected = []
  const followups = []
  const agent = {
    status,
    inbox: [],
    session: {
      id,
      header: { id, cwd, ...(origin ? { origin } : {}), ...(parentSession ? { parentSession } : {}), ...(delegationDepth ? { delegationDepth } : {}) },
    },
    inject(msg) {
      injected.push(msg)
    },
    followup(msg) {
      if (failFollowup) throw new Error('Simulated followup failure')
      followups.push(msg)
      agent.status = 'running'
    },
    injected,
    followups,
  }
  return agent
}

test('DSH plugin stays dormant on non-CrossAgents workspaces and ignores subagents', async (t) => {
  const plainDir = mkdtempSync(join(tmpdir(), 'ca-dsh-plain-'))
  const caDir = mkdtempSync(join(tmpdir(), 'ca-dsh-sub-'))
  t.after(() => {
    rmSync(plainDir, { recursive: true, force: true })
    rmSync(caDir, { recursive: true, force: true })
  })
  Hub.init(caDir)
  assert.equal(pluginName, 'crossagents')

  const ctx = makeMockCordis()
  t.after(() => ctx.dispose())
  applyDshPlugin(ctx, { pollMs: 300, cooldownMs: 200, initialDelayMs: 20 })

  const plainAgent = makeMockAgent({ id: 'dsh-plain-1', cwd: plainDir })
  const childAgent = makeMockAgent({ id: 'dsh-child-1', cwd: caDir, origin: 'subagent', delegationDepth: 1 })
  const parentedAgent = makeMockAgent({ id: 'dsh-child-2', cwd: caDir, parentSession: 'dsh-root-1' })

  assert.equal(isSubagent(childAgent), true)
  assert.equal(isSubagent(parentedAgent), true)
  assert.equal(isSubagent(plainAgent), false)

  ctx.emit('agent/created', { agent: plainAgent })
  ctx.emit('agent/created', { agent: childAgent })
  ctx.emit('agent/created', { agent: parentedAgent })
  await delay(60)

  assert.equal(plainAgent.injected.length, 0)
  assert.equal(childAgent.injected.length, 0)
  assert.equal(parentedAgent.injected.length, 0)
  const hub = new Hub(caDir)
  t.after(() => hub.close())
  assert.equal(hub.all("SELECT id FROM sessions WHERE host='dsh'").length, 0)
})

test('DSH plugin registers session, wakes idle agent via followup on peer message, respects busy state, and cleans up', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-dsh-live-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  Hub.init(dir)
  const hub = new Hub(dir)
  t.after(() => hub.close())

  const ctx = makeMockCordis()
  t.after(() => ctx.dispose())
  applyDshPlugin(ctx, { pollMs: 400, cooldownMs: 200, initialDelayMs: 20 })

  const dshAgent = makeMockAgent({ id: 'dsh-session-main', cwd: dir, status: 'idle' })
  ctx.emit('agent/created', { agent: dshAgent })

  // Registered immediately, injected non-waking intro notice once, monitoring presence visible
  assert.equal(dshAgent.injected.length, 1)
  assert.equal(dshAgent.injected[0].source.kind, 'plugin:crossagents')
  assert.equal(dshAgent.injected[0].source.form, 'notice')
  assert.equal(Object.isFrozen(dshAgent.injected[0]), true)
  assert.equal(dshAgent.followups.length, 0)

  const agySid = hub.join('agy')
  const snap = hub.call(agySid, 'status')
  const dshSession = snap.sessions.find((s) => s.host === 'dsh')
  assert.ok(dshSession)
  assert.equal(dshSession.meta.dshSessionId, 'dsh-session-main')
  assert.equal(dshSession.presence, 'monitoring')

  // Peer sends a normal message -> doorbell wakes idle DSH agent via followup() and acks wake
  hub.call(agySid, 'send', { to: [dshSession.id], text: 'DSH please inspect the API contract' })
  for (let i = 0; i < 30 && dshAgent.followups.length === 0; i++) await delay(30)
  assert.equal(dshAgent.followups.length, 1)
  const wakeMsg = dshAgent.followups[0]
  assert.equal(wakeMsg.role, 'user')
  assert.equal(wakeMsg.source.kind, 'plugin:crossagents')
  assert.equal(wakeMsg.source.form, 'relay')
  assert.match(wakeMsg.content[0].text, /inbox/)
  assert.equal(hub.all("SELECT state FROM wakes WHERE dest=? AND state='queued'", dshSession.id).length, 0)

  // While DSH agent is running, new peer message MUST NOT interrupt/pile up until status flips back to idle
  assert.equal(dshAgent.status, 'running')
  hub.call(dshSession.id, 'inbox') // simulate agent reading first message
  hub.call(agySid, 'send', { to: [dshSession.id], text: 'Second message while DSH is busy' })
  await delay(250)
  assert.equal(dshAgent.followups.length, 1)
  assert.equal(hub.all("SELECT state FROM wakes WHERE dest=? AND state='queued'", dshSession.id).length, 1)

  // Once turn ends and status returns to idle, second message wakes DSH immediately
  dshAgent.status = 'idle'
  ctx.emit('agent/status', { agent: dshAgent, status: 'idle' })
  for (let i = 0; i < 30 && dshAgent.followups.length < 2; i++) await delay(30)
  assert.equal(dshAgent.followups.length, 2)
  assert.equal(hub.all("SELECT state FROM wakes WHERE dest=? AND state='queued'", dshSession.id).length, 0)

  // Disposal removes monitoring state cleanly
  ctx.emit('agent/disposed', { agent: dshAgent })
  assert.equal(hub.all('SELECT sid FROM native_sessions WHERE sid=?', dshSession.id).length, 0)
})

test('DSH plugin preserves queued wake if followup throws and auto-attaches after mid-session ca init', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-dsh-late-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const ctx = makeMockCordis()
  t.after(() => ctx.dispose())
  applyDshPlugin(ctx, { pollMs: 300, cooldownMs: 200, initialDelayMs: 20 })

  // Agent starts BEFORE ca init
  const lateAgent = makeMockAgent({ id: 'dsh-late-1', cwd: dir, status: 'running', failFollowup: true })
  ctx.emit('agent/created', { agent: lateAgent })
  assert.equal(lateAgent.injected.length, 0)

  // Mid-session ca init happens, then agent becomes idle -> auto-attaches!
  Hub.init(dir)
  lateAgent.status = 'idle'
  ctx.emit('agent/status', { agent: lateAgent, status: 'idle' })
  assert.equal(lateAgent.injected.length, 1)

  const hub = new Hub(dir)
  t.after(() => hub.close())
  const dshSid = hub.all("SELECT id FROM sessions WHERE host='dsh'")[0]?.id
  assert.ok(dshSid)
  const peerSid = hub.join('codex')
  hub.call(peerSid, 'ask', { to: [dshSid], text: 'Retryable wake' })
  await delay(120)
  // Because followup threw, wake MUST remain queued (never lost)
  assert.equal(hub.all("SELECT state FROM wakes WHERE dest=? AND state='queued'", dshSid).length, 1)
  let attempts = 0
  lateAgent.followup = async () => {
    attempts++
    throw new Error('async delivery failed')
  }
  ctx.emit('agent/status', { agent: lateAgent, status: 'idle' })
  for (let i = 0; i < 30 && !attempts; i++) await delay(30)
  assert.ok(attempts > 0)
  assert.equal(hub.get("SELECT count(*) n FROM wakes WHERE dest=? AND state='queued'", dshSid).n, 1)
  lateAgent.followup = async () => true
  ctx.emit('agent/status', { agent: lateAgent, status: 'idle' })
  for (let i = 0; i < 30 && hub.get("SELECT 1 FROM wakes WHERE state='queued'"); i++) await delay(30)
  assert.equal(hub.get("SELECT count(*) n FROM wakes WHERE dest=? AND state='queued'", dshSid).n, 0)
})
