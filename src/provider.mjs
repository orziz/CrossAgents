// Generic CLI and stdio JSON-lines bridge for specialized routed capabilities
// (e.g. DSH custom channel/model, image generation, read-only text queries).
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { monitor } from './native.mjs'
import { route } from './route.mjs'

const run = promisify(execFile)

export function commandProvider(program, args = [], { append = false, timeoutMs = 240000 } = {}) {
  if (!isAbsolute(program || '')) throw new Error('Use an absolute path to a trusted CLI')
  return async (goal, signal) => {
    const dir = mkdtempSync(join(tmpdir(), 'ca-cli-'))
    try {
      const env = { ...process.env }
      for (const key of Object.keys(env)) {
        if (key.startsWith('CA_')) delete env[key]
      }
      const child = run(program, append ? [...args, goal] : args, {
        cwd: dir,
        env,
        signal,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        killSignal: 'SIGKILL',
      })
      child.child.stdin?.on('error', () => {})
      child.child.stdin?.end(append ? '' : goal)
      return (await child).stdout.trim()
    } catch {
      throw new Error('Provider command failed or timed out')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

export async function standbyProvider(h, signal, respond, provider) {
  const key = route(provider)
  const sid = h.join(provider.host, { route: provider })
  try {
    h.call(sid, 'offer', { route: provider })
    await monitor(
      h,
      sid,
      signal,
      async (e) => {
        if (e.wake || e.state || !e.task || signal.aborted) return
        const task = e.task
        const job = h.get(
          `SELECT goal FROM tasks JOIN requirements ON task=id
           WHERE id=? AND state='open' AND route=?`,
          task,
          key,
        )
        if (!job) return
        let token
        try {
          token = h.call(sid, 'claim', { task })
        } catch {
          return
        }
        const local = new AbortController()
        const checkState = () => h.get('SELECT state FROM tasks WHERE id=?', task)?.state
        const poll = setInterval(() => {
          try {
            if (checkState() !== 'working') local.abort()
          } catch {
            local.abort()
          }
        }, 250)
        try {
          const result = await respond(job.goal, AbortSignal.any([signal, local.signal]))
          signal.throwIfAborted()
          if (checkState() !== 'cancelled') {
            h.call(sid, 'submit', { task, token, result: typeof result === 'string' ? result : JSON.stringify(result) })
          }
        } catch (error) {
          if (checkState() === 'cancelled') return
          if (checkState() === 'working') {
            const isPkg = !!h.get('SELECT 1 FROM packages WHERE task=?', task)
            h.call(sid, isPkg ? 'release' : 'providerFailed', { task, token })
          }
          throw error
        } finally {
          clearInterval(poll)
        }
      },
      undefined,
      true,
      false,
    )
  } finally {
    h.call(sid, 'leave')
  }
}

export async function serveProvider(h, mode, args) {
  const [raw, ...rest] = args
  const provider = JSON.parse(raw)
  route(provider)
  const controller = new AbortController()
  const stop = () => controller.abort()
  const { signal } = controller
  let lines
  let pending
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, stop)
  try {
    let respond
    if (mode === 'bridge') {
      if (rest.length) throw new Error('Unexpected bridge arguments')
      lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
      lines.once('close', stop)
      lines.on('line', (line) => {
        let reply
        try {
          reply = JSON.parse(line)
        } catch {
          return
        }
        if (!pending || reply?.id !== pending.id) return
        if (typeof reply.answer !== 'string' || !reply.answer.trim() || Buffer.byteLength(reply.answer) > 2 * 1024 * 1024) {
          pending.reject(new Error('Invalid provider response'))
        } else {
          pending.resolve(reply.answer)
        }
      })
      respond = async (goal, requestSignal) => {
        const id = randomUUID()
        const limit = AbortSignal.any([requestSignal, AbortSignal.timeout(240000)])
        const cancel = () => {
          send({ type: 'cancel', id })
          pending?.reject(new Error('Request cancelled'))
        }
        try {
          return await new Promise((resolve, reject) => {
            pending = { id, resolve, reject }
            limit.addEventListener('abort', cancel, { once: true })
            send({ type: 'request', id, goal })
          })
        } finally {
          limit.removeEventListener('abort', cancel)
          pending = null
        }
      }
    } else {
      const append = rest[0] === '--append'
      if (append) rest.shift()
      const program = rest.shift()
      respond = commandProvider(program, rest, { append })
    }
    const loop = standbyProvider(h, signal, respond, provider)
    if (lines) send({ type: 'ready', route: provider })
    await loop
  } catch (e) {
    if (!signal.aborted) throw e
  } finally {
    lines?.close()
    if (lines) process.stdin.pause()
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(sig, stop)
  }
}
