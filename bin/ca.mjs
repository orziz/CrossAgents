#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
import { Hub, findProjectRoot } from '../src/hub.mjs'
import { wait, wake } from '../src/standby.mjs'
import { monitor, gate } from '../src/native.mjs'
import { setupHooks, mcpConfigFor } from '../src/setup.mjs'
import { createWorktree, listWorktrees, diffWorktree, mergeWorktree, cleanWorktree } from '../src/worktree.mjs'

const help = `ca [--root DIR] [--sid ID | --session KEY] <command>

Project & Setup:
  init [DIR]                           Initialize .crossagents/hub.sqlite in project
  setup --global [--hosts a,b] [--remove]   Install/remove global opt-in hooks (claude,claude-vscode,agy,codex)
  setup --global --hosts agy-push [--remove]  Enable/disable the optional Antigravity App idle mail sidecar
  setup --global --hosts claude-collab [--remove]  Enable/disable Claude Desktop collaboration and new project auto-join
  setup --project [DIR] [--hosts a,b] [--remove]  Install/remove project-local hooks
  setup mcp <host> [DIR]               Print MCP config snippet (gemini-cli|vscode|opencode|claude|agy)
  handoff-context on|off               Toggle automatic project brief on SessionStart

Sessions & Standby:
  status | who                         Show active sessions and tasks
  join [HOST]                          Register a session and print its ID
  chat [HOST]                          Interactive terminal chat/board session
  run HOST PROGRAM [ARG ...]           Launch a program with CA_ROOT/CA_SID/CA_CLI
  wait HOST [SECONDS]                  Wait for an explicit wake signal
  gate HOST [SECONDS]                  One-shot wait for wake, review, or open task
  monitor HOST                         Continuous non-claiming event stream
  wake-bridge codex [--cooldown SEC] [--dry-run]  Non-blocking Codex App queue bridge
  provider ROUTE_JSON [--append] ABS_PROG [ARG ...]  Run a routed capability provider
  bridge ROUTE_JSON                    Run stdio JSON-lines bridge provider

Worktree Isolation (Git repos):
  worktree create TASK_ID [BASE_REF]   Create isolated worktree .crossagents/worktrees/task-ID
  worktree list                        List active CrossAgents worktrees
  worktree diff TASK_ID                Inspect changed files & diff stat
  worktree merge TASK_ID [--cleanup]   Merge verified task branch back into current branch
  worktree clean TASK_ID [--force]     Remove task worktree and branch

Collaboration (native binding, --sid, CA_SID, or --session):
  brief | leave | inbox [--peek] | watch CURSOR [SECONDS]
  send --all|--to ID[,ID] [--fyi|--urgent] TEXT
  ask ID[,ID] TEXT | reply MSG_ID TEXT | receipts MSG_ID
  ID can be a unique host (e.g. agy). Send directly even when idle.
  No wake/gate required. Only inbox without --peek marks mail read.
  offer ROUTE_JSON | withdraw ROUTE_JSON
  post GOAL [--dest SID] [--route ROUTE_JSON] [DEP_ID ...]
  package JSON | task ID | history ID | wake SID [TASK_ID]
  claim ID | renew ID TOKEN | release ID TOKEN | submit ID TOKEN RESULT
  verify ID [--reject] | defer ID REASON | handoff ID SID | adopt ID REASON | resume ID REASON`

const print = (r) => console.log(typeof r === 'string' ? r : JSON.stringify(r, null, 2))

async function chat(hub, host) {
  const sid = hub.join(host)
  const lines = createInterface({ input: process.stdin, output: process.stdout })
  const poll = () => {
    for (const m of hub.call(sid, 'inbox')) console.log(m.sender, JSON.stringify(m.text))
  }
  console.log('Session', sid, '· /who /tasks /to ID[,ID] TEXT /all TEXT /post GOAL /wake ID [TASK] /quit')
  const timer = setInterval(() => {
    try {
      poll()
    } catch (e) {
      console.error(e.message)
      lines.close()
    }
  }, 1500)
  try {
    for await (const line of lines) {
      const [cmd, ...rest] = line.trim().split(/ +/)
      try {
        if (cmd === '/quit') break
        if (cmd === '/who' || cmd === '/tasks') print(hub.call(sid, 'status')[cmd === '/who' ? 'sessions' : 'tasks'])
        else if (cmd === '/wake') print(wake(hub, sid, rest[0], rest[1] ? Number(rest[1]) : undefined))
        else if (cmd === '/post') print(hub.call(sid, 'post', { goal: rest.join(' ') }))
        else if (cmd === '/to' || cmd === '/all') {
          const to = cmd === '/to' ? (rest.shift() || '').split(',') : undefined
          print(hub.call(sid, 'send', { to, text: rest.join(' ') }))
        } else console.log('Use /to ID TEXT or /all TEXT')
      } catch (e) {
        console.error(e.message)
      }
    }
  } finally {
    clearInterval(timer)
    lines.close()
    hub.call(sid, 'leave')
  }
}

async function launch(hub, root, host, program, argv) {
  if (!program) throw new Error(help)
  const sid = hub.join(host)
  try {
    const child = spawn(program, argv, {
      cwd: resolve(root),
      stdio: 'inherit',
      env: { ...process.env, CA_ROOT: resolve(root), CA_SID: sid, CA_CLI: fileURLToPath(import.meta.url) },
    })
    const interrupt = () => child.kill('SIGINT')
    const terminate = () => child.kill('SIGTERM')
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', terminate)
    try {
      process.exitCode = await new Promise((done, fail) => {
        child.once('error', fail)
        child.once('exit', (code) => done(code ?? 1))
      })
    } finally {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', terminate)
    }
  } finally {
    hub.call(sid, 'leave')
  }
}

function handleSetup(rest, defaultRoot) {
  if (rest[0] === 'mcp') {
    const [, host, dir] = rest
    if (!host) throw new Error('Usage: ca setup mcp <host> [DIR]')
    return print(mcpConfigFor(host, dir || defaultRoot || process.cwd()))
  }
  let global = false
  let remove = false
  let hosts = ['claude', 'agy', 'codex']
  let projectRoot = defaultRoot
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]
    if (tok === '--global') global = true
    else if (tok === '--project') {
      global = false
      if (rest[i + 1] && !rest[i + 1].startsWith('--')) projectRoot = rest[++i]
    } else if (tok === '--remove') remove = true
    else if (tok === '--hosts') hosts = (rest[++i] || '').split(',').filter(Boolean)
    else throw new Error('Unknown setup option: ' + tok)
  }
  return print(setupHooks({ global, projectRoot: projectRoot || process.cwd(), hosts, remove }))
}

function handleWorktree(rest, root) {
  const [sub, id, ...flags] = rest
  if (sub === 'list') return print(listWorktrees(root))
  if (!id) throw new Error('Usage: ca worktree create|list|diff|merge|clean [TASK_ID]')
  if (sub === 'create') return print(createWorktree(root, id, { baseRef: flags[0] || 'HEAD' }))
  if (sub === 'diff') return print(diffWorktree(root, id))
  if (sub === 'merge') {
    if (flags.some((f) => !['--ff-only', '--cleanup'].includes(f))) throw new Error('Expected --ff-only or --cleanup')
    return print(mergeWorktree(root, id, { ffOnly: flags.includes('--ff-only'), cleanup: flags.includes('--cleanup') }))
  }
  if (sub === 'clean') return print(cleanWorktree(root, id, { force: flags.includes('--force') }))
  throw new Error('Unknown worktree command: ' + sub)
}

async function main(args) {
  let explicitRoot = process.env.CA_ROOT || null
  let sid = process.env.CA_SID
  let session = process.env.CA_SESSION

  while (['--root', '--sid', '--session'].includes(args[0])) {
    const flag = args.shift()
    if (!args[0]) throw new Error(help)
    if (flag === '--root') explicitRoot = args.shift()
    else if (flag === '--session') {
      session = args.shift()
      sid = undefined
    }
    else sid = args.shift()
  }

  const [op, ...rest] = args
  if (op === '--version' || op === '-v') return print(pkgVersion)
  if (!op || op === '--help' || op === '-h' || (rest.length === 1 && ['--help', '-h'].includes(rest[0]))) return print(help)
  if (op === 'setup') return handleSetup(rest, explicitRoot)
  if (op === 'init') {
    const dir = rest[0] || explicitRoot || process.cwd()
    const abs = Hub.init(dir)
    return print({ initialized: abs, db: resolve(abs, '.crossagents', 'hub.sqlite') })
  }

  const root = explicitRoot ? resolve(explicitRoot) : findProjectRoot(process.cwd()) || process.cwd()
  if (op === 'worktree') return handleWorktree(rest, root)

  if (op === 'wake-bridge') {
    const [target, ...flags] = rest
    if (target !== 'codex') throw new Error('Usage: ca wake-bridge codex [--cooldown SEC] [--idle-exit SEC] [--dry-run]')
    let cooldownSec = 10
    let idleExitSec = 0
    let codexBin = ''
    let dryRun = false
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--cooldown') cooldownSec = Number(flags[++i])
      else if (flags[i] === '--idle-exit') idleExitSec = Number(flags[++i])
      else if (flags[i] === '--codex') codexBin = flags[++i]
      else if (flags[i] === '--dry-run') dryRun = true
    }
    const { runCodexWakeBridge } = await import('../src/codex-wake.mjs')
    const controller = new AbortController()
    const stop = () => controller.abort()
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try {
      await runCodexWakeBridge({
        root,
        codexBin,
        cooldownSec,
        idleExitSec,
        dryRun,
        signal: controller.signal,
        onEvent: (ev) => console.log(JSON.stringify(ev)),
      })
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
    return
  }

  const hub = new Hub(root)
  try {
    const [x, y, z] = rest
    if (op === 'handoff-context') {
      if (rest.length !== 1 || !['on', 'off'].includes(x)) throw new Error('Usage: ca handoff-context on|off')
      hub.setBrief(x === 'on')
      return print({ brief: x === 'on' })
    }
    if (op === 'provider' || op === 'bridge') {
      const { serveProvider } = await import('../src/provider.mjs')
      return await serveProvider(hub, op, rest)
    }
    if (op === 'join') {
      const host = x || process.env.CA_HOST
      return print(session ? hub.register(host || 'local', session) : hub.nativeSid(host) || hub.join(host || 'local'))
    }
    if (op === 'run') return await launch(hub, root, x, y, rest.slice(2))
    if (op === 'chat') return await chat(hub, x || 'local')
    if (op === 'signals') return print(hub.all('SELECT * FROM wakes ORDER BY id DESC LIMIT 50'))
    if (op === 'lifecycle') return print(hub.all('SELECT * FROM lifecycle ORDER BY id DESC LIMIT 50'))
    if (op === 'who') return print(hub.snapshot().sessions)
    const listening = ['wait', 'monitor', 'gate'].includes(op)
    if (!sid && !session) sid = hub.nativeSid(listening ? x : undefined)
    if (op === 'status' && !sid && !session) return print(hub.snapshot())

    if (listening) {
      const controller = new AbortController()
      const stop = () => controller.abort()
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      try {
        const timeout = Number(y ?? 300)
        if (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400) {
          throw new Error('Timeout must be 1..86400 seconds')
        }
        const host = x || process.env.CA_HOST || 'local'
        sid ||= session ? hub.register(host, session) : hub.join(host)
        if (op === 'gate') return print(await gate(hub, sid, timeout, controller.signal))
        if (op === 'monitor') {
          const state = await monitor(hub, sid, controller.signal, (ev) => console.log('CrossAgents ' + JSON.stringify(ev)))
          if (state === 'busy') throw new Error('Already monitoring')
          return
        }
        console.log(JSON.stringify({ sid }))
        console.log(JSON.stringify(await wait(hub, sid, timeout, controller.signal)))
        return
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
    }

    if (session && !sid) sid = hub.register(process.env.CA_HOST || 'local', session)
    if (!sid) throw new Error('Set --sid, CA_SID, or --session first')
    if (process.env.CODEX_THREAD_ID) {
      const s = hub.get('SELECT host, meta FROM sessions WHERE id=? AND active=1', sid)
      if (s?.host === 'codex') {
        const cur = s.meta ? JSON.parse(s.meta) : {}
        if (!cur.threadId) hub.setMeta(sid, { threadId: process.env.CODEX_THREAD_ID })
      }
    }

    const task = Number(x)
    const call = (a) => print(hub.call(sid, op, a))
    switch (op) {
      case 'wake':
        return print(wake(hub, sid, x, y === undefined ? undefined : Number(y)))
      case 'brief':
      case 'status':
      case 'leave':
        return call()
      case 'inbox':
        return call({ peek: rest.includes('--peek') })
      case 'watch':
        return call({ cursor: task, timeout: y === undefined ? 20 : Number(y) })
      case 'offer':
      case 'withdraw':
        return print(hub.call(sid, 'offer', { route: JSON.parse(x), remove: op === 'withdraw' }))
      case 'package':
        return print(hub.call(sid, 'post', JSON.parse(x)))
      case 'handoff':
        return call({ task, dest: y })
      case 'defer':
      case 'adopt':
      case 'resume':
        return call({ task, reason: y })
      case 'reply':
        return call({ message: task, text: y })
      case 'receipts':
        return call({ message: task })
      case 'ask':
        if (rest.length === 2) return call({ to: x.split(','), text: y })
        break
      case 'post': {
        const goal = x
        let dest
        let routeObj
        const deps = []
        for (let i = 1; i < rest.length; i++) {
          if (rest[i] === '--dest') {
            if (dest !== undefined || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error('Expected one --dest SID')
            dest = rest[++i]
          }
          else if (rest[i] === '--route') routeObj = JSON.parse(rest[++i])
          else deps.push(Number(rest[i]))
        }
        return call({ goal, ...(dest ? { dest } : {}), ...(routeObj ? { route: routeObj } : {}), depends: deps })
      }
      case 'send': {
        let to
        let audience = false
        let priority = 'normal'
        const texts = []
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === '--') {
            texts.push(...rest.slice(i + 1))
            break
          }
          if (rest[i] === '--all' || rest[i] === '--to') {
            if (audience) throw new Error('Use exactly one of --to SID or --all')
            audience = true
            if (rest[i] === '--to') {
              if (!rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error('Expected --to SID')
              to = rest[++i].split(',')
            }
          } else if (rest[i] === '--fyi') priority = 'fyi'
          else if (rest[i] === '--urgent') priority = 'urgent'
          else if (rest[i].startsWith('--')) throw new Error('Unknown send option: ' + rest[i])
          else texts.push(rest[i])
        }
        if (!audience) throw new Error('Specify --to SID or --all. No prior wake is required.')
        return call({ ...(to ? { to } : {}), priority, text: texts.join(' ') })
      }
      case 'task':
      case 'history':
      case 'claim':
        return call({ task })
      case 'renew':
      case 'release':
        return call({ task, token: y })
      case 'submit':
        if (rest.length === 3) return call({ task, token: y, result: z })
        break
      case 'verify':
        if (rest.length === 1 || (rest.length === 2 && y === '--reject')) return call({ task, accept: !y })
        break
    }
    throw new Error(help)
  } finally {
    hub.close()
  }
}

main(process.argv.slice(2)).catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
