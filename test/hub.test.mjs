import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub, findProjectRoot } from '../src/hub.mjs'
import { wake } from '../src/standby.mjs'

function makeHub(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ca-hub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  Hub.init(dir)
  const hub = new Hub(dir)
  t.after(() => hub.close())
  return { dir, hub }
}

test('upward project root discovery works from nested subdirectories', (t) => {
  const { dir } = makeHub(t)
  const nested = join(dir, 'packages', 'api', 'src')
  mkdirSync(nested, { recursive: true })
  assert.equal(findProjectRoot(nested), findProjectRoot(dir))
  const unrelated = mkdtempSync(join(tmpdir(), 'ca-no-hub-'))
  t.after(() => rmSync(unrelated, { recursive: true, force: true }))
  assert.equal(findProjectRoot(unrelated), null)
})

test('a second host can join between database creation and the first schema commit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-start-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, '.crossagents'))
  writeFileSync(join(dir, '.crossagents', 'hub.sqlite'), '')
  const modulePath = new URL('../src/hub.mjs', import.meta.url).href
  const creator = spawn(process.execPath, ['--input-type=module', '-e',
    `import { Hub } from ${JSON.stringify(modulePath)}; Hub.init(process.argv[1])`, dir])
  const closed = once(creator, 'close')
  const hub = new Hub(dir)
  try {
    assert.equal((await closed)[0], 0)
    assert.equal(hub.briefEnabled(), true)
    assert.deepEqual(hub.snapshot().sessions, [])
  } finally { hub.close() }
})

test('legacy notification schema upgrades in place without dropping pending mail or unrelated signals', t => {
  const { dir, hub } = makeHub(t)
  const a = hub.join('sender')
  const b = hub.join('agy')
  const c = hub.join('peer')
  const msg = hub.call(a, 'ask', { to: [b], text: 'unread' })
  const explicit = wake(hub, c, b)
  hub.db.exec('ALTER TABLE wakes DROP COLUMN message')
  const updated = new Hub(dir)
  t.after(() => updated.close())
  assert.equal(updated.call(b, 'inbox')[0].id, msg.id)
  assert.deepEqual(updated.all("SELECT id FROM wakes WHERE state='queued'").map(r => r.id), [explicit.wake])
  assert.equal(updated.call(a, 'receipts', { message: msg.id })[0].state, 'read')
})

test('legacy work keys retain their original destination and local reservations cannot take a directed task', t => {
  const { hub } = makeHub(t)
  const a = hub.join('sender')
  const b = hub.join('recipient')
  const c = hub.join('peer')
  const job = { key: 'old-key', goal: 'review', milestone: '1', acceptance: 'tested', dest: b }
  assert.throws(() => hub.call(a, 'reserve', job), /no dest/)
  const task = hub.call(a, 'post', job)
  hub.run("UPDATE packages SET spec=json_remove(spec,'$.dest','$.worktree') WHERE task=?", task)
  assert.equal(hub.call(a, 'post', job), task)
  assert.throws(() => hub.call(a, 'post', { ...job, dest: c }), /different scope/)
  assert.throws(() => hub.call(a, 'post', { ...job, worktree: true }), /different scope/)
})

test('atomic claim prevents double-claim, enforces DAG dependencies, and verifies evidence', (t) => {
  const { hub } = makeHub(t)
  const coord = hub.join('codex')
  const workerA = hub.join('antigravity')
  const workerB = hub.join('claude-desktop')

  const t1 = hub.call(coord, 'post', {
    key: 'core/schema',
    milestone: 'M1',
    goal: 'Define core schema',
    acceptance: 'Tests pass',
    writes: ['src/schema.mjs'],
  })
  const t2 = hub.call(coord, 'post', {
    key: 'core/service',
    milestone: 'M1',
    goal: 'Implement service using schema',
    acceptance: 'Integration tests pass',
    writes: ['src/service.mjs'],
    depends: [t1],
  })

  // Coordinator cannot claim own work package; dependent task blocked until t1 is done
  assert.throws(() => hub.call(coord, 'claim', { task: t1 }), /needs another session/)
  assert.throws(() => hub.call(workerA, 'claim', { task: t2 }), /Unfinished dependency/)

  // Concurrent race: only workerA wins
  const tokenA = hub.call(workerA, 'claim', { task: t1 })
  assert.ok(tokenA)
  assert.throws(() => hub.call(workerB, 'claim', { task: t1 }), /Task unavailable/)

  // Wrong token or wrong session rejected on submit
  assert.throws(() => hub.call(workerB, 'submit', { task: t1, token: tokenA, result: 'x' }), /Stale lease/)
  assert.throws(() => hub.call(workerA, 'submit', { task: t1, token: 'bad', result: 'x' }), /Stale lease/)

  // Submit & verify unlocks t2
  hub.call(workerA, 'submit', { task: t1, token: tokenA, result: '{"tests":"passed"}' })
  assert.throws(() => hub.call(workerB, 'claim', { task: t2 }), /Unfinished dependency/)
  hub.call(coord, 'verify', { task: t1, accept: true })

  const tokenB = hub.call(workerB, 'claim', { task: t2 })
  assert.ok(tokenB)
  hub.call(workerB, 'submit', { task: t2, token: tokenB, result: '{"tests":"passed"}' })
  hub.call(coord, 'verify', { task: t2, accept: true })
  assert.equal(hub.call(coord, 'task', { task: t2 }).state, 'done')
})

test('write locks block overlapping shared-tree writes, but allow parallel worktree:true tasks', (t) => {
  const { hub } = makeHub(t)
  const coord = hub.join('codex')
  const devA = hub.join('antigravity')
  const devB = hub.join('claude-desktop')

  const shared1 = hub.call(coord, 'post', {
    key: 'shared/a',
    milestone: 'M1',
    goal: 'Edit src/app.mjs',
    acceptance: 'pass',
    writes: ['src/app.mjs'],
    worktree: false,
  })
  const shared2 = hub.call(coord, 'post', {
    key: 'shared/b',
    milestone: 'M1',
    goal: 'Also edit src/',
    acceptance: 'pass',
    writes: ['src'],
    worktree: false,
  })
  const tok1 = hub.call(devA, 'claim', { task: shared1 })
  assert.throws(() => hub.call(devB, 'claim', { task: shared2 }), /Write conflict/)
  hub.call(devA, 'submit', { task: shared1, token: tok1, result: 'ok' })
  hub.call(coord, 'verify', { task: shared1, accept: true })

  // Parallel worktree tasks touching the same file are both claimable!
  const wt1 = hub.call(coord, 'post', {
    key: 'wt/a',
    milestone: 'M2',
    goal: 'Feature A in worktree',
    acceptance: 'pass',
    writes: ['src/app.mjs'],
    worktree: true,
  })
  const wt2 = hub.call(coord, 'post', {
    key: 'wt/b',
    milestone: 'M2',
    goal: 'Feature B in worktree',
    acceptance: 'pass',
    writes: ['src/app.mjs'],
    worktree: true,
  })
  assert.ok(hub.call(devA, 'claim', { task: wt1 }))
  assert.ok(hub.call(devB, 'claim', { task: wt2 }))
})

test('messaging supports priority (fyi/normal/urgent), peek, ask, reply, and receipts', (t) => {
  const { hub } = makeHub(t)
  const a = hub.join('antigravity')
  const b = hub.join('codex')

  const fyi = hub.call(a, 'send', { to: [b], text: 'Build green', priority: 'fyi' })
  assert.equal(fyi.priority, 'fyi')
  const ask = hub.call(a, 'ask', { to: [b], text: 'Please review src/hub.mjs' })
  assert.equal(ask.priority, 'urgent')

  const peeked = hub.call(b, 'inbox', { peek: true })
  assert.equal(peeked.length, 2)
  const consumed = hub.call(b, 'inbox')
  assert.equal(consumed.length, 2)
  assert.equal(hub.call(b, 'inbox').length, 0)

  const reply = hub.call(b, 'reply', { message: ask.id, text: 'LGTM, 0 issues' })
  const receipts = hub.call(a, 'receipts', { message: ask.id })
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].reply, reply.id)
})

test('routed capabilities require matching offer and valid route receipt on submit', (t) => {
  const { hub } = makeHub(t)
  const coord = hub.join('odai')
  const artist = hub.join('dsh')
  const coder = hub.join('codex')
  const imgRoute = { host: 'dsh', channel: 'art', model: 'imagen', capability: 'image.generate' }

  hub.call(artist, 'offer', { route: imgRoute })
  const tImg = hub.call(coord, 'post', {
    key: 'art/hero-banner',
    milestone: 'M1',
    goal: 'Generate hero banner',
    acceptance: '16:9 PNG saved',
    writes: ['assets/hero.png'],
    route: imgRoute,
  })

  assert.throws(() => hub.call(coder, 'claim', { task: tImg }), /Route does not match/)
  const tok = hub.call(artist, 'claim', { task: tImg })
  assert.throws(() => hub.call(artist, 'submit', { task: tImg, token: tok, result: '"plain"' }), /Expected route|Invalid route receipt/)
  hub.call(artist, 'submit', {
    task: tImg,
    token: tok,
    result: JSON.stringify({ route: imgRoute, receipt: 'req_001', artifact: 'assets/hero.png' }),
  })
  hub.call(coord, 'verify', { task: tImg, accept: true })
  assert.equal(hub.call(coord, 'task', { task: tImg }).state, 'done')
})

test('same work key rejects changing dest recipient', (t) => {
  const { hub } = makeHub(t)
  const coord = hub.join('codex')
  const a = hub.join('antigravity')
  const b = hub.join('claude-desktop')

  const base = { key: 'dest/check', milestone: 'M1', goal: 'Targeted work', acceptance: 'ok', writes: ['a.mjs'] }
  const t1 = hub.call(coord, 'post', { ...base, dest: a })
  assert.equal(hub.call(coord, 'post', { ...base, dest: a }), t1)
  assert.throws(() => hub.call(coord, 'post', { ...base, dest: b }), /different scope/)
})

test('non-fyi send queues wake, fyi stays silent, inbox clears stale message wakes, and CODEX_THREAD_ID auto-binds', (t) => {
  const { hub } = makeHub(t)
  const prevTid = process.env.CODEX_THREAD_ID
  process.env.CODEX_THREAD_ID = '01a27956-auto-bind-test'
  t.after(() => {
    if (prevTid === undefined) delete process.env.CODEX_THREAD_ID
    else process.env.CODEX_THREAD_ID = prevTid
  })

  const agy = hub.join('agy')
  const codex = hub.join('codex')
  const snap = hub.snapshot()
  const codexRow = snap.sessions.find((s) => s.id === codex)
  assert.equal(codexRow.meta.threadId, '01a27956-auto-bind-test')

  // FYI stays silent (no wake queued)
  hub.call(agy, 'send', { to: [codex], text: 'Silent status note', priority: 'fyi' })
  assert.equal(hub.all("SELECT * FROM wakes WHERE dest=? AND state='queued'", codex).length, 0)

  // Normal send queues a wake automatically
  hub.call(agy, 'send', { to: [codex], text: 'Please check architecture' })
  assert.equal(hub.all("SELECT * FROM wakes WHERE dest=? AND state='queued'", codex).length, 1)

  // Peek does NOT clear the wake; consuming inbox DOES clear message wakes
  hub.call(codex, 'inbox', { peek: true })
  assert.equal(hub.all("SELECT * FROM wakes WHERE dest=? AND state='queued'", codex).length, 1)
  hub.call(codex, 'inbox')
  assert.equal(hub.all("SELECT * FROM wakes WHERE dest=? AND state='queued'", codex).length, 0)
})
