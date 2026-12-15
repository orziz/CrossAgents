import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Hub } from '../src/hub.mjs'
import { setupHooks, mcpConfigFor } from '../src/setup.mjs'
import { claudeOrigin } from '../src/native.mjs'

const hookScript = resolve(import.meta.dirname, '..', 'src', 'hook.mjs')

function runHook(host, phase, payload, extraArgs = []) {
  const start = performance.now()
  const stdout = execFileSync(process.execPath, [hookScript, host, phase, ...extraArgs], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 5000,
  })
  return { stdout: stdout.trim(), elapsedMs: performance.now() - start }
}

test('global hooks stay dormant (<500ms no-op) on non-CrossAgents projects', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-unrelated-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const agy = runHook('agy', 'start', { conversationId: 'conv-123456', cwd: dir })
  assert.equal(agy.stdout, '{}')
  assert.ok(agy.elapsedMs < 1500)

  const codex = runHook('codex', 'start', { session_id: 'thread-123456', cwd: dir })
  assert.equal(codex.stdout, '')
})

test('Antigravity hooks auto-discover hub, emit valid injectSteps, and never block in Stop', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-agy-hook-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  Hub.init(dir)
  const sub = join(dir, 'apps', 'web')
  mkdirSync(sub, { recursive: true })

  // SessionStart auto-registers from nested subdir & emits valid Antigravity injectSteps
  const start = runHook('agy', 'start', { conversationId: 'agy-conv-999999', cwd: sub })
  const parsed = JSON.parse(start.stdout)
  assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length === 1)
  assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /CrossAgents connected/)

  // Stop returns immediately without sleeping 300s!
  const stop = runHook('agy', 'stop', { conversationId: 'agy-conv-999999', cwd: sub })
  assert.equal(stop.stdout, '{}')
  assert.ok(stop.elapsedMs < 1500, `Expected non-blocking Stop, took ${stop.elapsedMs}ms`)

  // Another session posts a task -> PreInvocation (invocationNum=0) delivers it via injectSteps
  const hub = new Hub(dir)
  t.after(() => hub.close())
  const codexSid = hub.join('codex')
  hub.call(codexSid, 'post', { goal: 'Review API contract' })

  const busy = runHook('agy', 'busy', { conversationId: 'agy-conv-999999', cwd: sub, invocationNum: 0 })
  const busyJson = JSON.parse(busy.stdout)
  assert.ok(busyJson.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('task 1'))

  // invocationNum > 0 does not re-inject inside tool loops
  const busy2 = runHook('agy', 'busy', { conversationId: 'agy-conv-999999', cwd: sub, invocationNum: 2 })
  assert.equal(busy2.stdout, '{}')
})

test('Codex hooks bind threadId in meta and exit Stop immediately for codex-wake', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-codex-hook-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  Hub.init(dir)

  const start = runHook('codex', 'start', { session_id: '01a27774-test-thread', cwd: dir })
  const startJson = JSON.parse(start.stdout)
  assert.equal(startJson.hookSpecificOutput.hookEventName, 'SessionStart')

  const stop = runHook('codex', 'stop', { session_id: '01a27774-test-thread', cwd: dir })
  assert.equal(stop.stdout, '')
  assert.ok(stop.elapsedMs < 1500)

  const hub = new Hub(dir)
  t.after(() => hub.close())
  const snap = hub.snapshot()
  const sess = snap.sessions.find((s) => s.host === 'codex')
  assert.ok(sess)
  assert.equal(sess.meta.threadId, '01a27774-test-thread')
  assert.equal(sess.presence, 'monitoring')
})

test('setupHooks --global merges non-destructively and --remove cleanly uninstalls only CrossAgents', (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'ca-home-'))
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }))

  // Seed pre-existing user hooks & permissions with strict 0600 mode
  mkdirSync(join(fakeHome, '.claude'), { recursive: true })
  const claudeSettingsPath = join(fakeHome, '.claude', 'settings.json')
  writeFileSync(
    claudeSettingsPath,
    JSON.stringify({
      permissions: { allow: ['Bash(git status)'] },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] },
    }),
    { mode: 0o600 },
  )
  chmodSync(claudeSettingsPath, 0o600)
  mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true })
  writeFileSync(
    join(fakeHome, '.gemini', 'config', 'hooks.json'),
    JSON.stringify({ UserGuard: { PreInvocation: [{ type: 'command', command: 'echo keep-me' }] } }),
  )

  const res = setupHooks({ global: true, home: fakeHome })
  assert.equal(res.updated.length, 3)

  // Verify idempotency (running twice doesn't duplicate entries)
  setupHooks({ global: true, home: fakeHome })

  const claudeCfg = JSON.parse(readFileSync(join(fakeHome, '.claude', 'settings.json'), 'utf8'))
  assert.equal(statSync(claudeSettingsPath).mode & 0o777, 0o600)
  assert.equal(statSync(join(fakeHome, '.codex', 'hooks.json')).mode & 0o777, 0o600)
  assert.deepEqual(claudeCfg.permissions, { allow: ['Bash(git status)'] })
  assert.equal(claudeCfg.hooks.SessionStart.length, 2)
  assert.equal(claudeCfg.hooks.Stop[0].hooks[0].asyncRewake, true)

  const agyCfg = JSON.parse(readFileSync(join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'))
  assert.ok(agyCfg.UserGuard)
  assert.ok(agyCfg.CrossAgents.SessionStart)
  assert.equal(agyCfg.CrossAgents.Stop[0].timeout, 10)

  const codexCfg = JSON.parse(readFileSync(join(fakeHome, '.codex', 'hooks.json'), 'utf8'))
  assert.equal(codexCfg.hooks.Stop[0].hooks[0].timeout, 10)

  // Uninstall removes ONLY CrossAgents hooks
  setupHooks({ global: true, home: fakeHome, remove: true })
  const claudeAfter = JSON.parse(readFileSync(join(fakeHome, '.claude', 'settings.json'), 'utf8'))
  assert.equal(claudeAfter.hooks.SessionStart.length, 1)
  assert.equal(claudeAfter.hooks.SessionStart[0].hooks[0].command, 'echo user-hook')
  assert.equal(claudeAfter.hooks.Stop, undefined)

  const agyAfter = JSON.parse(readFileSync(join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'))
  assert.ok(agyAfter.UserGuard)
  assert.equal(agyAfter.CrossAgents, undefined)

  // MCP config generator sanity check
  const mcp = mcpConfigFor('vscode', fakeHome)
  assert.ok(mcp.config.servers.crossagents.args[0].endsWith('ca-mcp.mjs'))
})

test('setupHooks --global auto-includes ~/.claude-vscode when present and claudeOrigin detects claude-vscode', (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'ca-vscode-home-'))
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }))

  // Without ~/.claude-vscode, setupHooks does NOT create it
  const withoutVs = setupHooks({ global: true, home: fakeHome })
  assert.equal(withoutVs.updated.length, 3)

  // Once ~/.claude-vscode exists, setupHooks automatically merges into it while preserving settings
  mkdirSync(join(fakeHome, '.claude-vscode'), { recursive: true })
  const vsSettings = join(fakeHome, '.claude-vscode', 'settings.json')
  writeFileSync(vsSettings, JSON.stringify({ modelSettings: { demo: { effortLevel: 'high' } } }), { mode: 0o600 })
  chmodSync(vsSettings, 0o600)

  const withVs = setupHooks({ global: true, home: fakeHome })
  assert.equal(withVs.updated.length, 4)
  assert.ok(withVs.updated.includes(vsSettings))
  const parsed = JSON.parse(readFileSync(vsSettings, 'utf8'))
  assert.deepEqual(parsed.modelSettings, { demo: { effortLevel: 'high' } })
  assert.equal(parsed.hooks.Stop[0].hooks[0].asyncRewake, true)

  // --remove cleans up ~/.claude-vscode too
  setupHooks({ global: true, home: fakeHome, remove: true })
  const cleaned = JSON.parse(readFileSync(vsSettings, 'utf8'))
  assert.deepEqual(cleaned.modelSettings, { demo: { effortLevel: 'high' } })
  assert.equal(cleaned.hooks, undefined)

  // claudeOrigin detects VS Code parent chain vs Desktop vs CLI
  assert.equal(
    claudeOrigin(100, (p) =>
      p === 100
        ? { ppid: 50, path: '/usr/local/bin/claude' }
        : p === 50
          ? { ppid: 1, path: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron' }
          : undefined,
    ),
    'claude-vscode',
  )
  assert.equal(
    claudeOrigin(100, (p) =>
      p === 100
        ? { ppid: 50, path: '/Applications/Claude.app/Contents/MacOS/Claude' }
        : undefined,
    ),
    'claude-desktop',
  )
})
