import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorkspaces, projectSkills, projectContext } from './workspaces.mjs'

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  ).trim()
const write = (cwd, name, value) => writeFileSync(join(cwd, name), value)
const read = (cwd, name) => readFileSync(join(cwd, name), 'utf8')
const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString()

function fixture(t, edges = []) {
  const dir = mkdtempSync(join(tmpdir(), 'graphs-workspaces-'))
  const root = join(dir, 'project')
  const state = join(dir, 'state')
  for (const name of ['NSTACK_PROJECTS', 'NSTACK_WORKSPACE_ROOT']) {
    const old = process.env[name]
    delete process.env[name]
    t.after(() => {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    })
  }
  t.after(() => rmSync(dir, { recursive: true }))
  git(dir, 'init', '-b', 'main', root)
  write(root, 'tracked', 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  process.env.NSTACK_PROJECTS = JSON.stringify({ demo: root })
  const run = {
    id: 'run-1',
    project: 'demo',
    status: 'passed',
    updatedAt: ago(0),
    steps: {},
    graph: { edges: edges.map(([source, target, loop]) => ({ source, target, ...(loop ? { loop } : {}) })) },
  }
  const ws = createWorkspaces(state)
  ws.init(run)
  function start(id, kind = 'agent', attempt = 1) {
    const request = { node: { id, kind }, runId: run.id, attempt }
    run.steps[id] = { attempts: attempt }
    return { ...ws.prepare(run, request), finish: (ok = true) => ws.finish(run, request, ok) }
  }
  return { dir, root, state, run, ws, start }
}

test('project verification reads only the selected Git snapshot', (t) => {
  const { root, ws } = fixture(t)
  const verify = '.agents/skills/verify-ui'
  mkdirSync(join(root, verify), { recursive: true })
  write(root, verify + '/SKILL.md', 'check the UI')
  write(root, 'Package.swift', '')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'verify')
  const snapshot = ws.describe('demo')
  assert.match(projectContext(snapshot), /Swift/)
  write(root, verify + '/SKILL.md', 'new instructions')
  git(root, 'commit', '-am', 'update')
  assert.equal(projectSkills(snapshot).get('verify-ui')(), 'check the UI')
})

test('only allowlisted Git roots; scratch is opt-in and separate per run', (t) => {
  const { dir, state, ws, run, root } = fixture(t)
  assert.deepEqual(ws.list(), ['demo'])
  assert.throws(() => ws.init({ ...run, project: root }), /Unknown project/)
  const child = join(root, 'child')
  mkdirSync(child)
  for (const invalid of ['relative', child]) {
    process.env.NSTACK_PROJECTS = JSON.stringify({ demo: invalid })
    assert.throws(() => createWorkspaces(state), /Git root/)
  }
  delete process.env.NSTACK_PROJECTS
  const request = { node: { kind: 'test' } }
  delete run.project
  assert.deepEqual(ws.prepare(run, request), {})
  assert.deepEqual(ws.finish(run, request, true), {})
  process.env.NSTACK_WORKSPACE_ROOT = join(dir, 'scratch')
  const scratch = createWorkspaces(state)
  const first = scratch.prepare(run, request)
  assert.equal(first.readOnly, true)
  assert.ok(existsSync(first.cwd))
  assert.notEqual(first.cwd, scratch.prepare({ id: 'run-2' }, request).cwd)
  scratch.clean(run)
  assert.ok(!existsSync(first.cwd))
  write(scratch.prepare(run, request).cwd, 'result', 'unsaved')
  scratch.clean(run)
  assert.equal(read(first.cwd, 'result'), 'unsaved')
  assert.throws(() => scratch.prepare({ id: '..' }, request))
})

test('parallel attempts combine through manual nodes, pin HEAD and retain evidence after cleanup', (t) => {
  const { root, state, run, ws, start } = fixture(t, [
    ['a', 'approval'],
    ['approval', 'review'],
    ['b', 'review'],
    ['review', 'next'],
  ])
  write(root, 'later', 'unrelated commit')
  git(root, 'add', 'later')
  git(root, 'commit', '-m', 'after run start')
  write(root, 'tracked', 'private edits')
  const a = start('a')
  const b = start('b')
  assert.notEqual(a.cwd, b.cwd)
  assert.equal(a.readOnly, false)
  assert.equal(read(a.cwd, 'tracked'), 'original\n')
  assert.ok(!existsSync(join(a.cwd, 'later')))
  write(a.cwd, 'one', 'alpha\n')
  assert.ok(!existsSync(join(b.cwd, 'one')))
  write(b.cwd, 'two', 'beta\n')
  git(b.cwd, 'add', 'two')
  git(b.cwd, 'commit', '-m', 'worker commit')
  const evidence = a.finish()
  assert.match(b.finish().diff, /\+beta/)
  run.steps.approval = { attempts: 1 }
  const review = start('review', 'review')
  assert.equal(review.readOnly, true)
  assert.equal(read(review.cwd, 'one'), 'alpha\n')
  assert.equal(read(review.cwd, 'two'), 'beta\n')
  const combined = review.finish()
  assert.equal(combined.diff, '')
  assert.equal(read(root, 'tracked'), 'private edits')
  assert.equal(git(root, 'status', '--porcelain'), 'M tracked')
  ws.clean(run)
  assert.ok(existsSync(a.cwd))
  git(root, 'merge', '--no-edit', combined.branch)
  ws.clean(run)
  for (const { cwd } of [a, b, review]) assert.ok(!existsSync(cwd))
  assert.match(evidence.diff, /new file mode[\s\S]*\+alpha/)
  assert.equal(read(root, 'tracked'), 'private edits')
  const next = createWorkspaces(state).prepare(run, {
    node: { id: 'next', kind: 'test' },
    attempt: 1,
  })
  assert.equal(read(next.cwd, 'two'), 'beta\n')
})

test('model tests build the dependency snapshot without publishing outputs to reviews', (t) => {
  const { root, run, ws, start } = fixture(t, [
    ['implement', 'verify'],
    ['verify', 'review'],
  ])
  const edit = start('implement')
  const base = git(edit.cwd, 'rev-parse', 'HEAD')
  write(edit.cwd, 'tracked', 'implemented')
  edit.finish()
  const tip = git(edit.cwd, 'rev-parse', 'HEAD')
  for (const attempt of [1, 2]) {
    const request = { node: { id: 'verify', kind: 'test', harness: 'opencode' }, attempt }
    run.steps.verify = { attempts: attempt }
    const { cwd, readOnly, testCwd } = ws.prepare(run, request)
    assert.equal(readOnly, true)
    assert.ok(testCwd && testCwd !== cwd)
    assert.equal(git(testCwd, 'rev-parse', 'HEAD'), tip)
    assert.equal(git(testCwd, 'merge-base', base, 'HEAD'), base)
    assert.equal(git(testCwd, 'diff', '--name-only', base, 'HEAD'), 'tracked')
    assert.equal(read(testCwd, 'tracked'), 'implemented')
    mkdirSync(join(testCwd, 'var'))
    write(testCwd, 'var/result', 'proof')
    assert.equal(existsSync(join(cwd, 'var')), false)
    assert.equal(ws.finish(run, request, attempt === 2).diff, '')
    assert.equal(existsSync(testCwd), false)
  }
  const review = ws.prepare(run, {
    node: { id: 'review', kind: 'review', harness: 'opencode' },
    attempt: 1,
  })
  assert.equal(review.readOnly, true)
  assert.equal(review.testCwd, undefined)
  assert.equal(git(review.cwd, 'rev-parse', 'HEAD'), tip)
  assert.equal(existsSync(join(review.cwd, 'var')), false)
  assert.equal(read(root, 'tracked'), 'original\n')
})

for (const success of [true, false]) {
  test(`cleanup removes read-only build caches without following links (success=${success})`, (t) => {
    const { dir, run, ws } = fixture(t)
    const request = { node: { id: 'verify', kind: 'test', harness: 'opencode' }, attempt: 1 }
    const { testCwd } = ws.prepare(run, request)
    const cache = join(testCwd, 'var/cache')
    const outside = join(dir, 'outside')
    mkdirSync(cache, { recursive: true })
    mkdirSync(outside)
    write(cache, 'result', 'proof')
    write(outside, 'keep', 'untouched')
    symlinkSync(outside, join(cache, 'link'))
    chmodSync(outside, 0o555)
    chmodSync(cache, 0o555)
    try {
      assert.equal(ws.finish(run, request, success).diff, '')
      assert.ok(!existsSync(testCwd))
      assert.equal(statSync(outside).mode & 0o777, 0o555)
      assert.equal(read(outside, 'keep'), 'untouched')
    } finally {
      chmodSync(outside, 0o755)
      if (existsSync(cache)) chmodSync(cache, 0o755)
    }
  })
}

test('a passing test cannot replace tracked inputs in its disposable checkout', (t) => {
  const { run, ws } = fixture(t)
  const request = { node: { id: 'verify', kind: 'test', harness: 'opencode' }, attempt: 1 }
  const { cwd, testCwd } = ws.prepare(run, request)
  write(testCwd, 'tracked', 'tampered')
  assert.throws(() => ws.finish(run, request, true), /changed tracked files/)
  assert.equal(read(cwd, 'tracked'), 'original\n')
  assert.ok(!existsSync(testCwd))
})

test('model test checkout keeps full ancestry for history checks', (t) => {
  const { root, run, ws, start } = fixture(t, [['work', 'verify']])
  const base = git(root, 'rev-parse', 'HEAD')
  const work = start('work')
  write(work.cwd, 'change', 'one\n')
  git(work.cwd, 'add', '.')
  git(work.cwd, 'commit', '-m', 'agent change')
  const tip = git(work.cwd, 'rev-parse', 'HEAD')
  work.finish()
  const request = {
    node: { id: 'verify', kind: 'test', harness: 'opencode' },
    runId: run.id,
    attempt: 1,
  }
  run.steps.verify = { attempts: 1 }
  const { testCwd } = ws.prepare(run, request)
  assert.notEqual(base, tip)
  assert.equal(git(testCwd, 'rev-parse', 'HEAD'), tip)
  assert.equal(git(testCwd, 'merge-base', '--is-ancestor', base, 'HEAD'), '')
  assert.equal(ws.finish(run, request, true).diff, '')
})

test('loop corrections build on the previous attempt snapshot', (t) => {
  const { run, ws, start } = fixture(t, [
    ['doer', 'reviewer'],
    ['reviewer', 'doer', 2],
  ])
  const first = start('doer')
  write(first.cwd, 'work', 'first\n')
  first.finish()
  const review = start('reviewer', 'review')
  assert.equal(read(review.cwd, 'work'), 'first\n')
  review.finish()
  const request = {
    node: { id: 'doer', kind: 'agent' },
    runId: run.id,
    attempt: 2,
    correction: 'fix it',
  }
  run.steps.doer = { attempts: 2 }
  const retry = ws.prepare(run, request)
  assert.equal(read(retry.cwd, 'work'), 'first\n')
  write(retry.cwd, 'work', 'fixed\n')
  const done = ws.finish(run, request, true)
  assert.match(done.diff, /\+fixed/)
})

test('loop corrections walk back past failed attempts without a tip', (t) => {
  const { run, ws, start } = fixture(t, [
    ['doer', 'reviewer'],
    ['reviewer', 'doer', 2],
  ])
  const first = start('doer')
  write(first.cwd, 'work', 'first\n')
  first.finish()
  const failedAttempt = {
    node: { id: 'doer', kind: 'agent' },
    runId: run.id,
    attempt: 2,
    correction: 'fix it',
  }
  run.steps.doer = { attempts: 2 }
  const second = ws.prepare(run, failedAttempt)
  write(second.cwd, 'work', 'broken\n')
  ws.finish(run, failedAttempt, false)
  const backupAttempt = {
    node: { id: 'doer', kind: 'agent' },
    runId: run.id,
    attempt: 3,
    correction: 'fix it',
  }
  run.steps.doer = { attempts: 3 }
  const backup = ws.prepare(run, backupAttempt)
  assert.equal(read(backup.cwd, 'work'), 'first\n')
  write(backup.cwd, 'work', 'fixed\n')
  const done = ws.finish(run, backupAttempt, true)
  assert.match(done.diff, /\+fixed/)
})

test('read-only retries with feedback use current dependency snapshots', (t) => {
  const { run, ws, start } = fixture(t, [
    ['work', 'review'],
    ['work', 'check'],
  ])
  const first = start('work', 'agent', 1)
  write(first.cwd, 'old-only', 'superseded\n')
  first.finish()
  for (const [id, kind] of [
    ['review', 'review'],
    ['check', 'test'],
  ]) {
    const initial = start(id, kind, 1)
    assert.equal(read(initial.cwd, 'old-only'), 'superseded\n')
    initial.finish()
  }
  const second = start('work', 'agent', 2)
  write(second.cwd, 'current-only', 'latest\n')
  second.finish()
  for (const [id, kind] of [
    ['review', 'review'],
    ['check', 'test'],
  ]) {
    const request = {
      node: { id, kind },
      runId: run.id,
      attempt: 2,
      correction: 'use current feedback',
    }
    run.steps[id] = { attempts: 2 }
    const retry = ws.prepare(run, request)
    assert.equal(existsSync(join(retry.cwd, 'old-only')), false)
    assert.equal(read(retry.cwd, 'current-only'), 'latest\n')
    ws.finish(run, request, true)
  }
})

test('merge conflicts stop before launch; retry uses the latest attempt only', (t) => {
  const { start, root } = fixture(t, [
    ['left', 'test'],
    ['right', 'test'],
  ])
  for (const id of ['left', 'right']) {
    const worker = start(id)
    write(worker.cwd, 'tracked', id)
    worker.finish()
  }
  assert.throws(() => start('test', 'test'), /Cannot combine dependencies:[\s\S]*CONFLICT/)
  assert.equal(read(root, 'tracked'), 'original\n')
  const retry = start('right', 'agent', 2)
  write(retry.cwd, 'added', 'new')
  retry.finish()
  const gate = start('test', 'test', 2)
  assert.equal(read(gate.cwd, 'tracked'), 'left')
  assert.equal(read(gate.cwd, 'added'), 'new')
})

test('failed work retains staged and untracked edits; cleanup respects age and ownership', (t) => {
  const { root, run, ws, start, dir } = fixture(t)
  const other = join(dir, 'user')
  git(root, 'worktree', 'add', '-b', 'user', other)
  const dirty = start('dirty')
  write(dirty.cwd, 'tracked', 'staged')
  git(dirty.cwd, 'add', 'tracked')
  write(dirty.cwd, 'untracked', 'keep')
  const before = git(dirty.cwd, 'status', '--porcelain')
  const { diff } = dirty.finish(false)
  assert.match(diff, /\+keep/)
  assert.match(diff, /\+staged/)
  assert.equal(git(dirty.cwd, 'status', '--porcelain'), before)
  const unmerged = start('unmerged')
  write(unmerged.cwd, 'unique', 'keep')
  unmerged.finish()
  for (const [status, hours] of [
    ['failed', 48],
    ['cancelled', 168],
    ['abandoned', 168],
  ]) {
    const job = start(status)
    job.finish(false)
    ws.clean({ ...run, status, updatedAt: ago(hours - 1) })
    assert.ok(existsSync(job.cwd))
    ws.clean({ ...run, status, updatedAt: ago(hours) })
    assert.ok(!existsSync(job.cwd))
  }
  for (const cwd of [dirty.cwd, unmerged.cwd, other, root]) assert.ok(existsSync(cwd))
})

test('rejects a modified gate and skips locked worktrees and ignored files', (t) => {
  const { root, run, start, ws } = fixture(t)
  const gate = start('review', 'review')
  write(gate.cwd, 'tracked', 'modified')
  assert.throws(() => gate.finish(), /Read-only worker/)
  const locked = start('locked')
  locked.finish()
  git(root, 'worktree', 'lock', locked.cwd)
  const ignored = start('ignored')
  ignored.finish()
  write(root, '.git/info/exclude', 'local-cache\n')
  write(ignored.cwd, 'local-cache', 'cached')
  ws.clean(run)
  assert.equal(read(gate.cwd, 'tracked'), 'modified')
  assert.equal(read(ignored.cwd, 'local-cache'), 'cached')
  assert.ok(existsSync(locked.cwd))
})
