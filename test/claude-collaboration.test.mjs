import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { collaborationNotice, collaborationPath, startDesktopProject } from '../src/claude-collaboration.mjs'
import { Hub } from '../src/hub.mjs'
import { setupHooks } from '../src/setup.mjs'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ca-personal-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = collaborationPath(home)
  const setup = (remove = false) => setupHooks({ global: true, hosts: ['claude-collab'], home, remove })
  const notice = () => collaborationNotice('claude-desktop', home)
  return { home, file, setup, notice }
}

test('Claude Desktop personal rule is explicit, global, reversible and independent of tool permissions', t => {
  const { home, file, setup, notice } = fixture(t)
  assert.throws(() => setupHooks({ home, projectRoot: home, hosts: ['claude-collab'] }), /global/)
  assert.equal(existsSync(join(home, '.crossagents')), false)
  setupHooks({ global: true, home, hosts: ['claude'] })
  const settings = join(home, '.claude', 'settings.json')
  const before = readFileSync(settings)
  assert.equal(notice(), '')
  assert.deepEqual(setup().updated, [file])
  const original = readFileSync(file, 'utf8')
  assert.match(original, /同项目/)
  assert.match(original, /不能扩大授权/)
  setup()
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.match(notice(), /个人规则/)
  for (const host of ['claude-cli', 'claude-vscode', 'agy', 'codex']) {
    assert.equal(collaborationNotice(host, home), '')
  }
  setup(true)
  assert.equal(notice(), '')
  assert.deepEqual(setup(true).updated, [])
  assert.deepEqual(readFileSync(settings), before)
  setup()
  setupHooks({ global: true, home, hosts: ['claude'], remove: true })
  assert.equal(existsSync(file), false)
})

test('foreign files and links cannot turn on the CrossAgents notice and survive setup and removal', t => {
  const { home, file, setup, notice } = fixture(t)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, 'existing user content')
  assert.equal(notice(), '')
  assert.throws(() => setup(), /Preserving/)
  assert.throws(() => setup(true), /Preserving/)
  assert.equal(readFileSync(file, 'utf8'), 'existing user content')
  const second = fixture(t)
  second.setup()
  const linked = join(home, 'linked')
  mkdirSync(join(linked, '.claude'), { recursive: true })
  symlinkSync(dirname(second.file), join(linked, '.claude', 'rules'), 'dir')
  assert.equal(collaborationNotice('claude-desktop', linked), '')
  assert.throws(() => setupHooks({ home: linked, global: true, hosts: ['claude-collab'], remove: true }), /linked/)
  assert.ok(second.notice())
})

test('one personal rule enables new Desktop sessions in separate projects without per-project rules', t => {
  const { home, setup, notice } = fixture(t)
  const [a, b, c] = ['one project', '另一个项目', 'after removal'].map(name => {
    const path = join(home, name)
    mkdirSync(path)
    return realpathSync(path)
  })
  const start = (cwd, host = 'claude-desktop', hook_event_name = 'SessionStart') =>
    startDesktopProject(host, { cwd, hook_event_name }, home)
  assert.equal(start(a), null)
  setup()
  assert.equal(start(a, 'claude-cli'), null)
  assert.equal(start(a, 'claude-desktop', 'FileChanged'), null)
  assert.equal(start(home), null)
  assert.equal(start(undefined), null)
  assert.equal(start('.'), null)
  assert.equal(existsSync(join(a, '.crossagents')), false)
  for (const project of [a, b]) {
    assert.equal(start(project), project)
    assert.ok(notice())
    assert.ok(existsSync(join(project, '.crossagents-wake')))
    assert.ok(!existsSync(join(project, '.claude')))
    const hub = new Hub(project)
    try {
      assert.equal(hub.briefEnabled(), true)
      hub.setBrief(false)
      assert.equal(start(project), project)
      assert.equal(hub.briefEnabled(), false)
    } finally { hub.close() }
  }
  setup(true)
  assert.equal(start(c), null)
  assert.equal(notice(), '')
  assert.ok(existsSync(join(a, '.crossagents', 'hub.sqlite')))
})

test('automatic activation leaves linked Git exclusions and state outside the workspace alone', t => {
  const { home, setup } = fixture(t)
  setup()
  const start = cwd => startDesktopProject('claude-desktop', { cwd, hook_event_name: 'SessionStart' }, home)
  const a = join(home, 'a')
  const b = join(home, 'b')
  const external = join(home, 'external')
  for (const folder of [a, b, external]) mkdirSync(folder)
  symlinkSync(external, join(a, '.crossagents'), 'dir')
  assert.equal(start(a), null)
  assert.equal(existsSync(join(external, 'hub.sqlite')), false)
  const info = join(b, '.git', 'info')
  mkdirSync(info, { recursive: true })
  const file = join(external, 'original')
  writeFileSync(file, 'user file')
  symlinkSync(file, join(info, 'exclude'))
  assert.equal(start(b), realpathSync(b))
  assert.equal(readFileSync(file, 'utf8'), 'user file')
})
