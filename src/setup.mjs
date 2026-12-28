// Idempotent, non-destructive setup for global or project-local hooks and MCP configs.
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync, renameSync, statSync, chmodSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Hub } from './hub.mjs'
import { bell } from './standby.mjs'
import { sidecarPath } from './agy-sidecar.mjs'
import { collaborationEnabled, setupClaudeCollaboration } from './claude-collaboration.mjs'

const srcDir = dirname(fileURLToPath(import.meta.url))
const hookScript = resolve(srcDir, 'hook.mjs')
const mcpScript = resolve(srcDir, '..', 'bin', 'ca-mcp.mjs')
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'"
const isCaCommand = (cmd) =>
  typeof cmd === 'string' && (cmd.includes(quote(hookScript)) || /[\\/]crossagents[\\/](?:src[\\/])?hook\.mjs/i.test(cmd))

function hookCmd(host, phase, projectRoot = null) {
  const parts = [process.execPath, hookScript, host, phase]
  if (projectRoot) parts.push(projectRoot)
  return parts.map(quote).join(' ')
}

function readJsonOrEmpty(path) {
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, 'utf8').trim()
  if (!raw) return {}
  const data = JSON.parse(raw)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Expected JSON object in ' + path)
  }
  return data
}

function writeJsonAtomic(path, obj, defaultMode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : defaultMode
  const tmp = `${path}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode, flag: 'wx' })
  chmodSync(tmp, mode)
  renameSync(tmp, path)
}

function stripCaFromGroupList(list) {
  if (!Array.isArray(list)) return []
  return list
    .map((group) => {
      if (!group || typeof group !== 'object') return group
      if (!Array.isArray(group.hooks)) return group
      const kept = group.hooks.filter((h) => !isCaCommand(h?.command))
      return kept.length ? { ...group, hooks: kept } : null
    })
    .filter(Boolean)
}

function buildClaudeHooks(projectRoot) {
  return {
    SessionStart: [{ hooks: [{ type: 'command', command: hookCmd('claude', 'start', projectRoot) }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: hookCmd('claude', 'busy', projectRoot) }] }],
    PostToolUse: [{ hooks: [{ type: 'command', command: hookCmd('claude', 'activity', projectRoot) }] }],
    Stop: [
      {
        hooks: [
          {
            type: 'command',
            command: hookCmd('claude', 'stop', projectRoot),
            asyncRewake: true,
            timeout: 20 * 86400,
          },
        ],
      },
    ],
    SessionEnd: [{ hooks: [{ type: 'command', command: hookCmd('claude', 'end', projectRoot) }] }],
    FileChanged: [
      {
        matcher: bell,
        hooks: [
          {
            type: 'command',
            command: hookCmd('claude', 'signal', projectRoot),
            asyncRewake: true,
            timeout: 30,
          },
        ],
      },
    ],
  }
}

function buildCodexHooks(projectRoot) {
  // Non-blocking Stop (timeout 10s, exits immediately after marking idle for codex-wake).
  return {
    SessionStart: [{ hooks: [{ type: 'command', command: hookCmd('codex', 'start', projectRoot), timeout: 10 }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: hookCmd('codex', 'busy', projectRoot), timeout: 10 }] }],
    Stop: [{ hooks: [{ type: 'command', command: hookCmd('codex', 'stop', projectRoot), timeout: 10 }] }],
    SessionEnd: [{ hooks: [{ type: 'command', command: hookCmd('codex', 'end', projectRoot), timeout: 10 }] }],
  }
}

function buildAgyHooks(projectRoot) {
  // Antigravity hooks.json: top-level named hook object; all events non-blocking (<=10s).
  return {
    SessionStart: [{ type: 'command', command: hookCmd('agy', 'start', projectRoot), timeout: 10 }],
    PreInvocation: [{ type: 'command', command: hookCmd('agy', 'busy', projectRoot), timeout: 10 }],
    Stop: [{ type: 'command', command: hookCmd('agy', 'stop', projectRoot), timeout: 10 }],
  }
}

function mergeGroupedHooksFile(path, desiredHooks, { remove = false } = {}) {
  const doc = readJsonOrEmpty(path)
  if (doc.hooks !== undefined && (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks))) {
    throw new Error('Unrecognized hooks structure in ' + path)
  }
  const hooks = doc.hooks && typeof doc.hooks === 'object' ? { ...doc.hooks } : {}
  const allEvents = new Set([...Object.keys(hooks), ...Object.keys(desiredHooks)])
  for (const ev of allEvents) {
    if (hooks[ev] !== undefined && !Array.isArray(hooks[ev])) {
      if (!Object.hasOwn(desiredHooks, ev)) continue
      throw new Error('Expected a hook list for ' + ev + ' in ' + path)
    }
    const cleaned = stripCaFromGroupList(hooks[ev])
    const merged = remove ? cleaned : [...cleaned, ...(desiredHooks[ev] || [])]
    if (merged.length) hooks[ev] = merged
    else delete hooks[ev]
  }
  if (Object.keys(hooks).length) doc.hooks = hooks
  else delete doc.hooks
  writeJsonAtomic(path, doc)
  return path
}

// Explicit opt-in. The App owns the process and grants no new agent permissions.
function setupAgyPush(home, remove) {
  const file = sidecarPath(home)
  const settings = join(home, '.gemini', 'config', 'config.json')
  const script = join(srcDir, 'agy-sidecar.mjs')
  const manifest = readJsonOrEmpty(file)
  if (existsSync(file) && manifest.args?.[0] !== script) throw new Error('Unrecognized existing sidecar at ' + file)
  if (remove && !existsSync(file)) return []
  const cfg = readJsonOrEmpty(settings)
  cfg.sidecars ??= {}
  const previous = cfg.sidecars.crossagents
  if (typeof cfg.sidecars !== 'object' || Array.isArray(cfg.sidecars) ||
      (previous !== undefined && (!previous || typeof previous !== 'object' || Array.isArray(previous)))) {
    throw new Error('Unrecognized sidecar settings in ' + settings)
  }
  if (!remove) {
    writeJsonAtomic(file, {
      display_name: 'CrossAgents',
      description: 'Notify existing Antigravity App sessions about local CrossAgents mail.',
      command: process.execPath, args: [script], restart_policy: 'on-failure',
    })
  }
  cfg.sidecars.crossagents = { ...previous, enabled: !remove }
  writeJsonAtomic(settings, cfg)
  if (remove) unlinkSync(file)
  return [file, settings]
}

function mergeAgyHooksFile(path, desiredHook, { remove = false } = {}) {
  const doc = readJsonOrEmpty(path)
  if (remove) delete doc.CrossAgents
  else doc.CrossAgents = desiredHook
  writeJsonAtomic(path, doc)
  return path
}

export function setupHooks({
  global = false,
  projectRoot = null,
  hosts = ['claude', 'agy', 'codex'],
  remove = false,
  home = homedir(),
} = {}) {
  const updated = []
  let absProject = null
  if (!global) {
    if (hosts.includes('claude-collab')) throw new Error('claude-collab is a personal rule. Use --global.')
    absProject = realpathSync(resolve(projectRoot || process.cwd()))
    if (!remove) Hub.init(absProject, { autoBrief: true })
  }
  const seen = new Set()
  const addTarget = (path, updater) => {
    if (seen.has(path)) return
    seen.add(path)
    updated.push(updater(path))
  }
  for (const host of hosts) {
    if (host === 'claude') {
      const target = global ? join(home, '.claude', 'settings.json') : join(absProject, '.claude', 'settings.local.json')
      addTarget(target, (p) => mergeGroupedHooksFile(p, buildClaudeHooks(global ? null : absProject), { remove }))
      // Auto-include VS Code Claude Code (~/.claude-vscode) when that config directory already exists.
      if (global && existsSync(join(home, '.claude-vscode'))) {
        const vsTarget = join(home, '.claude-vscode', 'settings.json')
        addTarget(vsTarget, (p) => mergeGroupedHooksFile(p, buildClaudeHooks(null), { remove }))
      }
      if (global && remove && collaborationEnabled(home)) {
        updated.push(...setupClaudeCollaboration(home, true))
      }
    } else if (host === 'claude-collab') {
      updated.push(...setupClaudeCollaboration(home, remove))
    } else if (host === 'claude-vscode') {
      if (!global) throw new Error('claude-vscode uses ~/.claude-vscode/settings.json; pass --global')
      const vsTarget = join(home, '.claude-vscode', 'settings.json')
      addTarget(vsTarget, (p) => mergeGroupedHooksFile(p, buildClaudeHooks(null), { remove }))
    } else if (host === 'codex') {
      const target = global ? join(home, '.codex', 'hooks.json') : join(absProject, '.codex', 'hooks.json')
      addTarget(target, (p) => mergeGroupedHooksFile(p, buildCodexHooks(global ? null : absProject), { remove }))
    } else if (host === 'agy') {
      const target = global ? join(home, '.gemini', 'config', 'hooks.json') : join(absProject, '.agents', 'hooks.json')
      addTarget(target, (p) => mergeAgyHooksFile(p, buildAgyHooks(global ? null : absProject), { remove }))
      if (global && remove && existsSync(sidecarPath(home))) updated.push(...setupAgyPush(home, true))
    } else if (host === 'agy-push') {
      if (!global) throw new Error('agy-push is an Antigravity App sidecar. Use --global.')
      updated.push(...setupAgyPush(home, remove))
    } else {
      throw new Error('Unknown host for setup: ' + host)
    }
  }
  return { mode: global ? 'global' : 'project', remove, updated }
}

export function mcpConfigFor(host, projectRoot) {
  const abs = realpathSync(resolve(projectRoot || process.cwd()))
  const command = process.execPath
  const args = [mcpScript, abs, host]
  const mcpServers = { crossagents: { command, args } }
  const map = {
    'gemini-cli': { file: '.gemini/settings.json', config: { mcpServers } },
    vscode: { file: '.vscode/mcp.json', config: { servers: { crossagents: { type: 'stdio', command, args } } } },
    opencode: { file: 'opencode.json', config: { mcp: { crossagents: { type: 'local', command: [command, ...args] } } } },
    claude: { file: '.mcp.json', config: { mcpServers } },
    agy: { file: '.agents/mcp_config.json', config: { mcpServers } },
  }
  if (!map[host]) throw new Error('Supported MCP hosts: ' + Object.keys(map).join(', '))
  return { path: join(abs, map[host].file), ...map[host] }
}
