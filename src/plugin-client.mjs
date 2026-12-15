// Separate-process bridge client so editor plugins (e.g. VS Code extensions) need no SQLite bindings.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isAbsolute } from 'node:path'
import { route } from './route.mjs'

const caBin = fileURLToPath(new URL('../bin/ca.mjs', import.meta.url))

export async function connectPlugin({ node, root, provider, respond }) {
  route(provider)
  if (!isAbsolute(root) || !isAbsolute(node) || typeof respond !== 'function') {
    throw new Error('Expected absolute Node and project paths and a respond function')
  }
  const child = spawn(node, [caBin, '--root', root, 'bridge', JSON.stringify(provider)], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const running = new Map()
  let closed = false
  let ready = false
  const dispose = () => {
    if (closed) return
    closed = true
    for (const req of running.values()) req.abort()
    child.stdin.end()
  }
  child.stdin.on('error', dispose)
  const done = new Promise((resolve) =>
    child.once('close', (code) => {
      dispose()
      resolve(code)
    }),
  )
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    done.then(() => {
      if (!ready) reject(new Error('Provider bridge failed to start'))
    })
    lines.on('line', async (line) => {
      if (closed) return
      let m
      try {
        m = JSON.parse(line)
      } catch {
        dispose()
        return
      }
      if (m.type === 'ready') {
        ready = true
        resolve({ dispose, done })
        return
      }
      if (m.type === 'cancel') {
        running.get(m.id)?.abort()
        return
      }
      if (m.type !== 'request' || typeof m.goal !== 'string' || !m.id || running.has(m.id)) {
        dispose()
        return
      }
      const controller = new AbortController()
      running.set(m.id, controller)
      let answer
      try {
        answer = await respond(m.goal, controller.signal)
      } catch {
        answer = null
      } finally {
        running.delete(m.id)
      }
      if (!closed && !controller.signal.aborted) {
        child.stdin.write(JSON.stringify({ id: m.id, answer: typeof answer === 'string' ? answer : null }) + '\n')
      }
    })
  })
}

export function connectVSCode({ vscode, folder, model, node }) {
  if (
    !vscode.workspace.isTrusted ||
    folder?.uri?.scheme !== 'file' ||
    !vscode.workspace.workspaceFolders?.some((f) => f.uri.toString() === folder.uri.toString())
  ) {
    throw new Error('Expected an open trusted local workspace folder')
  }
  return connectPlugin({
    node,
    root: folder.uri.fsPath,
    provider: { host: 'vscode', channel: 'lm-' + model.vendor, model: model.id, capability: 'text-only' },
    async respond(goal, signal) {
      const token = new vscode.CancellationTokenSource()
      const cancel = () => token.cancel()
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const response = await model.sendRequest([vscode.LanguageModelChatMessage.User(goal)], {}, token.token)
        let answer = ''
        for await (const chunk of response.text) {
          signal.throwIfAborted()
          answer += chunk
          if (Buffer.byteLength(answer) > 1048576) {
            cancel()
            throw new Error('Response too large')
          }
        }
        return answer
      } finally {
        signal.removeEventListener('abort', cancel)
        token.dispose()
      }
    },
  })
}
