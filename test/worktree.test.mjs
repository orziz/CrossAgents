import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorktree, listWorktrees, diffWorktree, mergeWorktree, cleanWorktree } from '../src/worktree.mjs'
import { Hub } from '../src/hub.mjs'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ca-wt-repo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@crossagents.local')
  git(dir, 'config', 'user.name', 'CrossAgents Test')
  writeFileSync(join(dir, 'README.md'), '# Demo\n')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-q', '-m', 'init')
  return dir
}

test('registration and worktree creation leave shared Git excludes untouched', (t) => {
  const repo = makeRepo(t)
  const shared = join(repo, '.git', 'shared-exclude')
  const exclude = join(repo, '.git', 'info', 'exclude')
  writeFileSync(shared, '# personal exclusions\n')
  for (const [i, link] of [linkSync, symlinkSync].entries()) {
    rmSync(exclude, { force: true })
    link(shared, exclude)
    Hub.init(repo)
    createWorktree(repo, i + 1)
    assert.equal(readFileSync(shared, 'utf8'), '# personal exclusions\n')
  }
})

test('two agents edit real files concurrently in isolated worktrees and merge cleanly', (t) => {
  const repo = makeRepo(t)
  const wt1 = createWorktree(repo, 1)
  const wt2 = createWorktree(repo, 2)
  assert.equal(listWorktrees(repo).length, 2)

  // Agent A writes math.mjs in worktree 1
  writeFileSync(join(wt1.path, 'math.mjs'), 'export const add = (a, b) => a + b\n')
  git(wt1.path, 'add', 'math.mjs')
  git(wt1.path, 'commit', '-q', '-m', 'feat: add math.mjs')

  // Agent B writes format.mjs in worktree 2
  writeFileSync(join(wt2.path, 'format.mjs'), 'export const fmt = (n) => `#${n}`\n')
  git(wt2.path, 'add', 'format.mjs')
  git(wt2.path, 'commit', '-q', '-m', 'feat: add format.mjs')

  const diff1 = diffWorktree(repo, 1)
  assert.deepEqual(diff1.files, ['math.mjs'])
  assert.equal(diff1.dirty, false)

  const m1 = mergeWorktree(repo, 1, { cleanup: true })
  const m2 = mergeWorktree(repo, 2, { cleanup: true })
  assert.equal(m1.merged, true)
  assert.equal(m2.merged, true)
  assert.equal(listWorktrees(repo).length, 0)
  assert.match(readFileSync(join(repo, 'math.mjs'), 'utf8'), /add/)
  assert.match(readFileSync(join(repo, 'format.mjs'), 'utf8'), /fmt/)
})

test('mergeWorktree safely aborts on merge conflict without leaving repo in broken state', (t) => {
  const repo = makeRepo(t)
  const wt1 = createWorktree(repo, 10)
  const wt2 = createWorktree(repo, 11)

  writeFileSync(join(wt1.path, 'README.md'), '# Change from A\n')
  git(wt1.path, 'add', 'README.md')
  git(wt1.path, 'commit', '-q', '-m', 'A')

  writeFileSync(join(wt2.path, 'README.md'), '# Change from B\n')
  git(wt2.path, 'add', 'README.md')
  git(wt2.path, 'commit', '-q', '-m', 'B')

  mergeWorktree(repo, 10, { cleanup: true })
  assert.throws(() => mergeWorktree(repo, 11), /Merge conflict/)
  // Main tree stays clean (aborted merge)
  assert.equal(git(repo, 'status', '--porcelain'), '')
  cleanWorktree(repo, 11, { force: true })
})

test('createWorktree rejects branch mismatch and mergeWorktree gates on verified hub task & commit SHA', (t) => {
  const repo = makeRepo(t)
  Hub.init(repo)
  const hub = new Hub(repo)
  t.after(() => hub.close())

  const coord = hub.join('codex')
  const dev = hub.join('antigravity')
  const tid = hub.call(coord, 'post', {
    key: 'wt/gated',
    milestone: 'M1',
    goal: 'Gated merge',
    acceptance: 'ok',
    writes: ['gated.mjs'],
    worktree: true,
  })
  const tok = hub.call(dev, 'claim', { task: tid })
  const wt = createWorktree(repo, tid)

  // Branch mismatch inside existing worktree must be rejected on reuse
  git(wt.path, 'checkout', '-q', '-b', 'wrong-branch')
  assert.throws(() => createWorktree(repo, tid), /not a registered worktree on branch/)
  assert.throws(() => cleanWorktree(repo, tid, { force: true }), /not a registered worktree on branch/)
  assert.throws(() => diffWorktree(repo, tid), /not a registered worktree on branch/)
  git(wt.path, 'checkout', '-q', wt.branch)
  assert.equal(createWorktree(repo, tid).reused, true)

  writeFileSync(join(wt.path, 'gated.mjs'), 'export const v = 1\n')
  git(wt.path, 'add', 'gated.mjs')
  git(wt.path, 'commit', '-q', '-m', 'feat: v1')
  const verifiedSha = git(wt.path, 'rev-parse', 'HEAD')
  for (const result of ['plain text', '{}', JSON.stringify({ commit: verifiedSha.slice(0, 10) })]) {
    assert.throws(() => hub.call(dev, 'submit', { task: tid, token: tok, result }), /full commit SHA/)
  }

  // Unverified submitted task cannot merge when hub gate is active
  hub.call(dev, 'submit', { task: tid, token: tok, result: JSON.stringify({ commit: verifiedSha }) })
  assert.throws(() => mergeWorktree(repo, tid, { hub }), /not verified/)
  assert.throws(() => mergeWorktree(repo, tid), /not verified/)

  // Verify task, then mutate branch after verify -> SHA mismatch must block merge!
  hub.call(coord, 'verify', { task: tid, accept: true })
  writeFileSync(join(wt.path, 'gated.mjs'), 'export const v = 2\n')
  git(wt.path, 'add', 'gated.mjs')
  git(wt.path, 'commit', '-q', '-m', 'sneaky post-verify commit')
  assert.throws(() => mergeWorktree(repo, tid, { hub }), /does not match verified commit/)
  const movedHead = git(wt.path, 'rev-parse', 'HEAD')
  assert.throws(() => mergeWorktree(repo, tid, { hub, expectedCommit: movedHead }), /does not match verified commit/)
  hub.run("UPDATE tasks SET result='{}' WHERE id=?", tid)
  assert.throws(() => mergeWorktree(repo, tid, { expectedCommit: movedHead }), /full commit SHA/)
  hub.run('UPDATE tasks SET result=? WHERE id=?', JSON.stringify({ commit: verifiedSha }), tid)

  // Reset back to verified SHA -> merge succeeds
  git(wt.path, 'reset', '--hard', '-q', verifiedSha)
  const merged = mergeWorktree(repo, tid, { hub, cleanup: true })
  assert.equal(merged.merged, true)
})
