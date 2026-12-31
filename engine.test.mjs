import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createEngine, replay } from './engine.mjs'
import { appendGraph } from './harness.mjs'
import { installHarnesses } from './harness-fixture.mjs'
import { seeds } from './seeds.mjs'
import { installSkills } from './skill-fixture.mjs'
import { summarizeUsage } from './usage.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'graphs-'))
  const original = process.env.NSTACK_GRAPH_WORKERS
  const timeout = process.env.NSTACK_GRAPH_WORKER_TIMEOUT_MS
  const inherited = {}
  for (const key of ['NSTACK_STEP_CWD', 'NSTACK_WORKSPACE_ROOT', 'NSTACK_WORKSPACE', 'NSTACK_REX']) {
    inherited[key] = process.env[key]
    delete process.env[key]
  }
  delete process.env.NSTACK_GRAPH_WORKER_TIMEOUT_MS
  const engines = []
  delete process.env.NSTACK_GRAPH_WORKERS
  t.after(() => {
    for (const engine of engines) engine.close()
    if (timeout === undefined) delete process.env.NSTACK_GRAPH_WORKER_TIMEOUT_MS
    else process.env.NSTACK_GRAPH_WORKER_TIMEOUT_MS = timeout
    if (original === undefined) delete process.env.NSTACK_GRAPH_WORKERS
    else process.env.NSTACK_GRAPH_WORKERS = original
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const open = (routes) => {
    process.env.NSTACK_GRAPH_WORKERS = JSON.stringify(routes ?? {})
    const engine = createEngine(dir)
    engines.push(engine)
    return engine
  }
  return { dir, open }
}

async function settled(engine, { id }) {
  const end = Date.now() + 5000
  while (Date.now() < end) {
    const run = engine.get(id)
    if (run.status !== 'running') return run
    await delay(10)
  }
  assert.fail('Run did not settle')
}

function graph(nodes, edges = []) {
  return {
    id: 'g',
    version: 1,
    nodes: nodes.map(([id, kind, prompt, model]) => ({ id, kind, prompt, model })),
    edges: edges.map(([source, target, loop]) => ({ source, target, ...(loop ? { loop } : {}) })),
  }
}

test('frozen skill instructions survive a server restart, local edits and branch reruns', async (t) => {
  const { dir, open } = fixture(t)
  const old = process.env.NSTACK_SKILLS_DIR
  t.after(() => {
    if (old) process.env.NSTACK_SKILLS_DIR = old
    else delete process.env.NSTACK_SKILLS_DIR
  })
  const root = installSkills(dir)
  const worker = join(dir, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const {skills}=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
require('node:assert/strict').deepEqual(skills.map(s=>s.id),['layout','playbook:design-ui','norb:precedence'])
require('node:assert/strict').match(skills[0].body,/Private layout instructions/)
console.log('Verified frozen selection')`,
    { mode: 0o700 },
  )
  const g = graph(
    [
      ['gate', 'approval'],
      ['apply', 'agent', 'screen', 'local'],
    ],
    [['gate', 'apply']],
  )
  g.norbMode = true
  const engine = open({ local: worker })
  const run = engine.start(g, 'test')
  engine.close()
  rmSync(root, { recursive: true })
  const next = open({ local: worker })
  const done = await settled(
    next,
    next.action(run.id, { action: 'pass', attempt: 1, nodeId: 'gate', output: 'approved' }),
  )
  assert.equal(done.steps.apply.output, 'Verified frozen selection')
  assert.equal(
    (await settled(next, next.action(run.id, { action: 'restart', nodeId: 'apply' }))).status,
    'passed',
  )
})

test('run numbers span versions and survive migration, restarts and other graphs', (t) => {
  const { dir, open } = fixture(t)
  const engine = open()
  const g = graph([['a', 'note', 'done']])
  const first = engine.start(g, 'first')
  assert.equal(first.runNumber, 1)
  assert.equal(engine.start({ ...g, id: 'other' }, 'another').runNumber, 1)
  assert.equal(engine.start({ ...g, version: 2 }, 'second').runNumber, 2)
  engine.close()
  const db = new DatabaseSync(join(dir, 'runs.sqlite'))
  db.exec(`DROP INDEX runs_by_number; UPDATE runs SET data=json_remove(data,'$.runNumber')`)
  db.close()
  const reopened = open()
  assert.equal(reopened.action(first.id, { action: 'restart', nodeId: 'a' }).runNumber, 1)
  assert.equal(open().start(g, 'third').runNumber, 3)
  assert.deepEqual(
    reopened.list(g.id).map((r) => r.runNumber),
    [3, 2, 1],
  )
  assert.equal(reopened.list('other')[0].runNumber, 1)
})

test('parallel branches, durable decisions, gate retry, snapshot and replay', (t) => {
  const { open } = fixture(t)
  const first = open()
  const g = graph(
    [
      ['ship', 'approval'],
      ['review', 'review'],
      ['a', 'agent'],
      ['b', 'agent'],
    ],
    [
      ['a', 'review'],
      ['b', 'review'],
      ['review', 'ship'],
    ],
  )
  const initial = first.start(g, 'Build')
  g.version++
  assert.equal(initial.steps.a.status, 'waiting')
  assert.equal(initial.steps.b.status, 'waiting')
  const engine = open()
  const act = (action, nodeId, output) =>
    engine.action(initial.id, {
      action,
      nodeId,
      output,
      attempt: engine.get(initial.id).steps[nodeId]?.attempts,
    })
  assert.equal(act('pass', 'b', 'B').steps.review.status, 'pending')
  assert.throws(() => act('pass', 'review', 'skip'), /pending/)
  assert.equal(act('pass', 'a', 'A').steps.review.status, 'waiting')
  assert.throws(() => act('pass', 'review', ' '), /evidence/)
  const failure = act('fail', 'review', 'Regression')
  assert.equal(failure.status, 'failed')
  assert.equal(act('retry', 'review').steps.review.attempts, 2)
  assert.equal(act('pass', 'review', 'Verified').steps.ship.status, 'waiting')
  const done = act('pass', 'ship', 'Approved')
  assert.equal(done.status, 'passed')
  assert.equal(done.graph.version, 1)
  assert.deepEqual(replay(done, failure.events.length), failure)
  assert.deepEqual(replay(done), done)
  assert.deepEqual(first.get(done.id), done)
  assert.deepEqual(engine.list('other'), [])
  assert.equal(first.start(g, 'Again').id, engine.list('g')[0].id)
  assert.throws(() => act('cancel'), /passed/)
})

test('cancel and resume preserve evidence, attempts and blocked dependents', (t) => {
  const engine = fixture(t).open()
  const { id } = engine.start(
    graph(
      [
        ['a', 'note', 'First'],
        ['b', 'agent'],
        ['c', 'approval'],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    ),
    'Task',
  )
  const cancelled = engine.action(id, { action: 'cancel' })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.steps.b.status, 'cancelled')
  assert.throws(() => engine.action(id, { action: 'pass', nodeId: 'b', output: 'ok' }), /cancelled/)
  const run = engine.action(id, { action: 'resume' })
  assert.equal(run.steps.a.output, 'First')
  assert.equal(run.steps.b.status, 'waiting')
  assert.equal(run.steps.b.attempts, 1)
  assert.equal(run.steps.c.status, 'pending')
})

test('only explicit deterministic checks run; prose tests require evidence', (t) => {
  const engine = fixture(t).open()
  const run = engine.start(
    graph(
      [
        ['empty', 'test'],
        ['note', 'note', 'artifact'],
        ['match', 'test', 'contains: art'],
        ['miss', 'test', 'contains: missing'],
        ['manual', 'test', 'Exercise user paths'],
      ],
      [
        ['note', 'match'],
        ['note', 'miss'],
      ],
    ),
    'Task',
  )
  assert.equal(run.steps.empty.status, 'passed')
  assert.equal(run.steps.match.status, 'passed')
  assert.equal(run.steps.manual.status, 'waiting')
  assert.equal(run.steps.miss.status, 'failed')
  assert.equal(run.status, 'failed')
})

test('rejects invalid graphs before saving', (t) => {
  const engine = fixture(t).open()
  const nodes = [
    ['a', 'agent'],
    ['b', 'test'],
  ]
  for (const g of [
    graph([]),
    graph([...nodes, nodes[0]]),
    graph(nodes, [['unknown', 'b']]),
    graph(nodes, [
      ['a', 'b'],
      ['b', 'a'],
    ]),
    graph([['a', 'shell']]),
  ]) {
    assert.throws(() => engine.start(g, 'Task'))
  }
  assert.deepEqual(engine.list(), [])
})

test('real local executables run concurrently, receive JSON, retry and stop at approval', async (t) => {
  const { dir, open } = fixture(t)
  const path = join(dir, 'test worker')
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require('node:fs')
const { node, task, inputs, attempt } = JSON.parse(fs.readFileSync(0, 'utf8'))
const prefix = ${JSON.stringify(dir)} + '/'
fs.writeFileSync(prefix + node.id, '')
const end = Date.now() + 3000
while (!fs.existsSync(prefix + (node.id === 'a' ? 'b' : 'a'))) {
  if (Date.now() > end) process.exit(2)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
}
if (node.id === 'a' && attempt === 1) {
  console.error('retry me')
  process.exit(1)
}
console.log(JSON.stringify([task, node.prompt, inputs]))
`,
    { mode: 0o700 },
  )
  assert.throws(() => open({ local: 'relative' }), /absolute/)
  const engine = open({ local: path })
  const task = '$(echo hello); *'
  const initial = engine.start(
    graph(
      [
        ['input', 'note', 'artifact'],
        ['a', 'agent', 'a', 'local'],
        ['b', 'agent', task, 'local'],
        ['gate', 'approval', '', 'local'],
        ['other', 'agent', '', path],
      ],
      [
        ['input', 'a'],
        ['input', 'b'],
        ['a', 'gate'],
        ['b', 'gate'],
      ],
    ),
    task,
  )
  assert.equal(initial.status, 'running')
  assert.equal(initial.steps.a.status, 'running')
  assert.equal(initial.steps.b.status, 'running')
  const run = await settled(engine, initial)
  assert.equal(run.steps.a.output, 'retry me')
  assert.deepEqual(JSON.parse(run.steps.b.output), [task, task, { input: 'artifact' }])
  assert.equal(run.steps.other.status, 'waiting')
  const retry = await settled(engine, engine.action(run.id, { action: 'retry', nodeId: 'a' }))
  assert.equal(retry.steps.a.status, 'passed')
  assert.equal(retry.steps.a.attempts, 2)
  assert.equal(retry.steps.b.attempts, 1)
  assert.equal(retry.steps.gate.status, 'waiting')
})

test('a concurrent cancellation wins over late worker results without rerunning on resume', async (t) => {
  const { dir, open } = fixture(t)
  const path = join(dir, 'cancel.mjs')
  writeFileSync(
    path,
    `#!${process.execPath}
import { createEngine } from ${JSON.stringify(new URL('./engine.mjs', import.meta.url).href)}
import { readFileSync } from 'node:fs'
const engine = createEngine(${JSON.stringify(dir)})
const { runId } = JSON.parse(readFileSync(0, 'utf8'))
engine.action(runId, { action: 'cancel' })
engine.close()
console.log('late result')
`,
    { mode: 0o700 },
  )
  const engine = open({ local: path })
  const run = await settled(engine, engine.start(graph([['a', 'agent', '', 'local']]), 'Task'))
  assert.equal(run.status, 'cancelled')
  const resumed = engine.action(run.id, { action: 'resume' })
  assert.equal(resumed.steps.a.status, 'waiting')
  assert.equal(resumed.steps.a.attempts, 1)
  assert.match(resumed.steps.a.output, /Interrupted/)
})

test('restart invalidates the branch and joined gates, retaining previous evidence and attempts', (t) => {
  const engine = fixture(t).open()
  const { id } = engine.start(
    graph(
      [
        ['a', 'agent'],
        ['b', 'agent'],
        ['check', 'test', 'contains: good'],
        ['gate', 'approval'],
      ],
      [
        ['a', 'check'],
        ['check', 'gate'],
        ['b', 'gate'],
      ],
    ),
    'Task',
  )
  const act = (action, nodeId, output) =>
    engine.action(id, { action, nodeId, output, attempt: engine.get(id).steps[nodeId].attempts })
  assert.throws(() => act('restart', 'a'), /waiting/)
  act('pass', 'b', 'B')
  const failed = act('pass', 'a', 'bad')
  assert.equal(act('restart', 'check').steps.check.status, 'failed')
  const reset = act('restart', 'a', 'fix input')
  assert.equal(reset.steps.check.status, 'pending')
  assert.deepEqual(reset.steps.b, failed.steps.b)
  assert.deepEqual(replay(reset, failed.events.length), failed)
  act('pass', 'a', 'good')
  const done = act('pass', 'gate', 'verified')
  assert.equal(done.status, 'passed')
  const again = act('restart', 'a')
  assert.equal(again.steps.gate.status, 'pending')
  assert.equal(again.steps.gate.output, '')
  assert.equal(again.steps.a.attempts, 3)
  assert.equal(act('pass', 'a', 'good again').steps.gate.attempts, 2)
  assert.deepEqual(replay(again, done.events.length), done)
})

test('review and prose test require strict JSON verdicts; built-ins and approval stay local', async (t) => {
  const { dir, open } = fixture(t)
  const path = join(dir, 'verdict')
  writeFileSync(
    path,
    `#!${process.execPath}
const { node } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
console.log(node.prompt)
`,
    { mode: 0o700 },
  )
  const engine = open({ local: path })
  const yes = '{"passed":true,"output":"verified"}'
  const no = '{"passed":false,"output":"regression"}'
  const bad = [
    'yes',
    '{}',
    'null',
    '{"passed":"true","output":"ok"}',
    '{"passed":true,"output":" "}',
    '{"passed":true,"output":"ok","extra":1}',
  ]
  const run = await settled(
    engine,
    engine.start(
      graph([
        ['ok', 'review', yes, 'local'],
        ['reject', 'test', no, 'local'],
        ['gate', 'approval', yes, 'local'],
        ['builtin', 'test', 'nonempty', 'local'],
        ...bad.map((value, i) => [`bad${i}`, i % 2 ? 'review' : 'test', value, 'local']),
      ]),
      'Task',
    ),
  )
  assert.equal(run.steps.gate.status, 'waiting')
  assert.equal(run.steps.builtin.status, 'passed')
  assert.equal(run.steps.ok.status, 'passed')
  assert.equal(run.steps.ok.output, 'verified')
  assert.equal(run.steps.reject.status, 'failed')
  assert.equal(run.steps.reject.output, 'regression')
  bad.forEach((_, i) => {
    assert.equal(run.steps[`bad${i}`].status, 'failed')
    assert.match(run.steps[`bad${i}`].output, /Invalid verdict/)
  })
})

test('fallback preserves negative verdicts, restarts from primary and stops at the last backup', async (t) => {
  const { dir, open } = fixture(t)
  const env = { ...process.env }
  t.after(() => {
    for (const key of ['PATH', 'NSTACK_HARNESSES', 'NSTACK_WORKSPACE_ROOT']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  installHarnesses(dir)
  process.env.NSTACK_WORKSPACE_ROOT = join(dir, 'scratch')
  const engine = open()
  const g = graph([['a', 'review', 'Verify the change']])
  const signedOut = { harness: 'claude', model: 'opus', effort: 'high' }
  const review = { harness: 'opencode', model: 'test/chat', effort: 'low' }
  const last = { harness: 'agy', model: 'gemini', effort: 'high' }
  Object.assign(g.nodes[0], signedOut, { backups: [review, last] })
  const result = await settled(engine, engine.start(g, 'test'))
  assert.equal(result.steps.a.output, 'Review rejected')
  assert.equal(result.steps.a.status, 'failed')
  assert.equal(result.steps.a.attempts, 2)
  assert.equal(result.steps.a.backup, 1)
  assert.deepEqual(replay(result), result)
  const retry = await settled(engine, engine.action(result.id, { action: 'retry', nodeId: 'a' }))
  assert.equal(retry.steps.a.attempts, 4)
  assert.match(
    retry.events.find((e) => e.attempts === 3 && e.status === 'failed').output,
    /signed out/,
  )
  Object.assign(g.nodes[0], { kind: 'agent', backups: [{ ...review, effort: 'high' }, last] })
  const success = await settled(engine, engine.start(g, 'test'))
  assert.equal(success.steps.a.output, 'Final backup')
  assert.equal(success.steps.a.backup, 2)
  assert.match(
    success.events.find((e) => e.status === 'failed' && e.backup === 1).output,
    /Unsupported effort/,
  )
  g.nodes[0].backups.pop()
  const exhausted = await settled(engine, engine.start(g, 'test'))
  assert.equal(exhausted.status, 'failed')
  assert.equal(exhausted.steps.a.attempts, 2)
  g.nodes[0].backups = [{ harness: 'grokbot', model: 'Grok Bot' }]
  const external = await settled(engine, engine.start(g, 'Browser handoff'))
  assert.equal(external.steps.a.status, 'waiting')
  assert.equal(external.steps.a.backup, 1)
  assert.equal(engine.grokHandoff(external.id, 'a', 2).task, 'Browser handoff')
  engine.action(external.id, { action: 'cancel' })
  assert.throws(() => engine.grokHandoff(external.id, 'a', 2), /no matching/)
  const cancelled = engine.start(g, 'test')
  engine.action(cancelled.id, { action: 'cancel' })
  await delay(20)
  assert.equal(engine.get(cancelled.id).status, 'cancelled')
  assert.equal(engine.get(cancelled.id).steps.a.attempts, 1)
})

test('a review loop returns feedback to the agent and submits after approval', async (t) => {
  const { dir, open } = fixture(t)
  const worker = join(dir, 'loop-worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const { node, inputs, correction } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
if (node.id === 'doer') {
  if (!correction) console.log('first draft')
  else if (!/missing evidence/.test(correction)) process.exit(3)
  else console.log('fixed work')
} else if (node.id === 'reviewer') {
  const ok = inputs.doer === 'fixed work'
  console.log(JSON.stringify({ passed: ok, output: ok ? 'approved' : 'missing evidence' }))
} else if (node.id === 'submit') {
  console.log('submitted: ' + inputs.reviewer)
}
`,
    { mode: 0o700 },
  )
  const engine = open({ local: worker })
  const run = await settled(
    engine,
    engine.start(
      graph(
        [
          ['doer', 'agent', 'Do', 'local'],
          ['reviewer', 'review', 'Review', 'local'],
          ['submit', 'agent', 'Submit', 'local'],
        ],
        [
          ['doer', 'reviewer'],
          ['reviewer', 'submit'],
          ['reviewer', 'doer', 3],
        ],
      ),
      'Build it',
    ),
  )
  assert.equal(run.status, 'passed')
  assert.equal(run.steps.doer.attempts, 2)
  assert.equal(run.steps.reviewer.attempts, 2)
  assert.equal(run.steps.submit.status, 'passed')
  assert.equal(run.steps.submit.output, 'submitted: approved')
  assert.equal(
    run.events.find((event) => event.nodeId === 'reviewer' && event.status === 'failed').output,
    'missing evidence',
  )
  assert.equal(
    run.events.find((event) => event.nodeId === 'doer' && event.correction)?.correction,
    'missing evidence',
  )
  assert.deepEqual(replay(run), run)
})

test('Ship a change collects parallel findings once and verifies the corrected work', async (t) => {
  const { dir, open } = fixture(t)
  const worker = join(dir, 'parallel')
  writeFileSync(worker, `#!${process.execPath}
const { node, inputs, correction } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
if (node.id === 'scope') console.log('criteria')
else if (node.id === 'implement') {
  if (correction && (!correction.includes('test failed') || !correction.includes('bad diff'))) process.exit(1)
  console.log(correction ? 'fixed' : 'draft')
} else {
  const passed = inputs.implement === 'fixed'
  const output = passed ? 'checked fix' : node.id === 'review' ? 'bad diff' : 'test failed'
  console.log(JSON.stringify({ passed, output }))
}`, { mode: 0o700 })
  const ship = seeds.find((s) => s.name === 'Ship a change')
  const g = graph(ship.nodes.map((n) => [n.id, n.kind, n.prompt, 'local']),
    ship.edges.map((e) => [e.source, e.target, e.loop]))
  const engine = open({ local: worker })
  const run = await settled(engine, engine.start(g, 'Fix both issues'))
  assert.equal(run.status, 'passed')
  assert.equal(run.steps.scope.attempts, 1)
  assert.equal(run.steps.implement.attempts, 2)
  for (const id of ['verify', 'review']) {
    assert.equal(run.steps[id].attempts, 2)
    assert.equal(run.steps[id].output, 'checked fix')
    assert.equal(run.events.filter((e) => e.nodeId === id && e.round === 1).length, 1)
  }
  assert.deepEqual(replay(run), run)
})

test('parallel corrections survive reopen and respect exhausted checks and human decisions', (t) => {
  const { open } = fixture(t)
  const g = graph(
    [['edit', 'agent'], ['test', 'test', 'Run suite'], ['review', 'review'], ['gate', 'approval']],
    [['edit', 'test'], ['edit', 'review'], ['review', 'gate'], ['test', 'edit', 2], ['review', 'edit', 3]],
  )
  let engine = open()
  const { id } = engine.start(g, 'Keep the gate')
  const decide = (nodeId, action, attempt) => engine.action(id, { nodeId, action, attempt, output: nodeId })
  decide('edit', 'pass', 1)
  assert.equal(decide('test', 'fail', 1).steps.review.status, 'waiting')
  engine.close()
  engine = open()
  const next = decide('review', 'fail', 1)
  assert.match(next.steps.edit.correction, /test/)
  assert.match(next.steps.edit.correction, /review/)
  decide('edit', 'pass', 2)
  decide('test', 'fail', 2)
  const failed = decide('review', 'fail', 2)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.steps.edit.attempts, 2)
  assert.equal(failed.steps.gate.status, 'pending')
  assert.deepEqual(replay(failed), failed)
})

test('a concurrent rejection cannot erase a decision or replay an approved step', (t) => {
  const engine = fixture(t).open()
  for (const action of ['pass', 'fail']) {
    const { id } = engine.start(graph(
      [['edit', 'agent'], ['check', 'review'], ['gate', 'approval']],
      [['edit', 'check'], ['edit', 'gate'], ['check', 'edit', 3]],
    ), 'Preserve decision')
    engine.action(id, { nodeId: 'edit', action: 'pass', attempt: 1, output: 'draft' })
    engine.action(id, { nodeId: 'gate', action, attempt: 1, output: 'decision' })
    const run = engine.action(id, { nodeId: 'check', action: 'fail', attempt: 1, output: 'broken' })
    assert.equal(run.status, 'failed')
    assert.equal(run.steps.gate.output, 'decision')
    assert.equal(run.steps.edit.attempts, 1)
  }
})

test('UI craft pass sends visual defects back to Build and keeps the original baseline', (t) => {
  const ui = seeds.find((s) => s.name === 'UI craft pass')
  const engine = fixture(t).open()
  const { id } = engine.start(graph(ui.nodes.map((n) => [n.id, n.kind, n.prompt]),
    ui.edges.map((e) => [e.source, e.target, e.loop])), 'Fix overflow')
  for (const nodeId of ['capture', 'build'])
    engine.action(id, { nodeId, action: 'pass', attempt: 1, output: 'screens' })
  const run = engine.action(id, { nodeId: 'qa', action: 'fail', attempt: 1, output: 'overflow at 320px' })
  assert.equal(run.steps.build.correction, 'overflow at 320px')
  assert.equal(run.steps.capture.attempts, 1)
  assert.equal(run.steps.build.attempts, 2)
})

test('a review loop stops at its pass limit and blocks submit', async (t) => {
  const { dir, open } = fixture(t)
  const worker = join(dir, 'reject-worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const { node, correction } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
if (node.id === 'doer') console.log(correction ? 'fixed' : 'draft')
else if (node.id === 'reviewer') console.log(JSON.stringify({ passed: false, output: 'still broken' }))
else console.log('submit must not run')
`,
    { mode: 0o700 },
  )
  const engine = open({ local: worker })
  const run = await settled(
    engine,
    engine.start(
      graph(
        [
          ['doer', 'agent', 'Do', 'local'],
          ['reviewer', 'review', 'Review', 'local'],
          ['submit', 'agent', 'Submit', 'local'],
        ],
        [
          ['doer', 'reviewer'],
          ['reviewer', 'submit'],
          ['reviewer', 'doer', 2],
        ],
      ),
      'Build it',
    ),
  )
  assert.equal(run.status, 'failed')
  assert.equal(run.steps.doer.attempts, 2)
  assert.equal(run.steps.reviewer.attempts, 2)
  assert.equal(run.steps.reviewer.status, 'failed')
  assert.equal(run.steps.submit.status, 'pending')
})

test('review loop preserves correction across backup fallback and excludes provider failures from loop cap', async (t) => {
  const { dir, open } = fixture(t)
  const env = { ...process.env }
  t.after(() => {
    for (const key of ['PATH', 'NSTACK_HARNESSES', 'NSTACK_WORKSPACE_ROOT']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  installHarnesses(dir)
  process.env.NSTACK_WORKSPACE_ROOT = join(dir, 'scratch')
  const agyPath = join(dir, 'agy')
  writeFileSync(
    agyPath,
    `#!${process.execPath}
const args = process.argv.slice(2)
const prompt = args[args.indexOf('-p') + 1] || ''
if (args[0] === 'models') {
  console.log('gemini-high\\tGemini (High)\\ngemini-low\\tGemini (Low)')
  process.exit(0)
}
let text
if (prompt.includes('Step: doer')) {
  text = prompt.includes('"correction":"needs fix"') ? 'fixed work' : 'first draft'
} else if (prompt.includes('Step: reviewer')) {
  const ok = prompt.includes('"doer":"fixed work"')
  text = JSON.stringify({ passed: ok, output: ok ? 'approved' : 'needs fix' })
} else {
  text = 'done'
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: text }))
`,
    { mode: 0o700 },
  )
  const engine = open()
  const signedOut = { harness: 'claude', model: 'opus', effort: 'high' }
  const backup = { harness: 'agy', model: 'gemini', effort: 'high' }
  const g = graph(
    [
      ['doer', 'agent', 'Do'],
      ['reviewer', 'review', 'Review'],
      ['submit', 'agent', 'Submit'],
    ],
    [
      ['doer', 'reviewer'],
      ['reviewer', 'submit'],
      ['reviewer', 'doer', 2],
    ],
  )
  Object.assign(g.nodes[0], { label: 'doer' }, signedOut, { backups: [backup] })
  Object.assign(g.nodes[1], { label: 'reviewer' }, signedOut, { backups: [backup] })
  Object.assign(g.nodes[2], { label: 'submit' }, backup)
  const run = await settled(engine, engine.start(g, 'Loop with backups'))
  assert.equal(run.status, 'passed')
  assert.equal(run.steps.doer.output, 'fixed work')
  assert.equal(run.steps.doer.attempts, 4)
  assert.equal(run.steps.reviewer.attempts, 4)
  assert.equal(run.steps.submit.status, 'passed')
  assert.deepEqual(replay(run), run)
})

test('appendGraph ignores loop edges so looped seed workflows connect properly', () => {
  const base = graph(
    [
      ['prep', 'agent', 'Prep'],
      ['gate', 'approval', 'Approve'],
    ],
    [['prep', 'gate']],
  )
  let seq = 0
  const uid = () => `n${++seq}`
  for (const name of ['Adversarial loop', 'UI from inspiration']) {
    const seed = seeds.find((s) => s.name === name)
    assert.ok(seed, `missing seed ${name}`)
    const combined = appendGraph(base, seed, uid)
    assert.ok(combined)
    const linksFromGate = combined.edges.filter((e) => !e.loop && e.source === 'gate')
    assert.equal(linksFromGate.length, 1, `${name} should connect after gate`)
    const rootNode = combined.nodes.find((n) => n.id === linksFromGate[0].target)
    assert.equal(rootNode.label, seed.nodes[0].label)
    const chained = appendGraph(combined, base, uid)
    assert.ok(chained)
    const chainedLinks = chained.edges.filter(
      (e) => !e.loop && !combined.edges.some((prev) => prev.id === e.id) && e.source !== e.target,
    )
    assert.ok(
      chainedLinks.some((e) => combined.nodes.some((n) => n.id === e.source) && e.source !== 'gate'),
      `${name} should expose an exit node when followed by another graph`,
    )
  }
})

test('nested gates can both loop back to the same agent', async (t) => {
  const { dir, open } = fixture(t)
  const worker = join(dir, 'dual-loop-worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const { node, inputs, correction } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
if (node.id === 'doer') {
  if (!correction) console.log('draft')
  else if (correction.includes('style')) console.log('styled')
  else if (correction.includes('e2e')) console.log('fixed')
  else process.exit(4)
} else if (node.id === 'reviewer') {
  const ok = inputs.doer === 'styled' || inputs.doer === 'fixed'
  console.log(JSON.stringify({ passed: ok, output: ok ? 'looks good' : 'style issue' }))
} else if (node.id === 'tester') {
  const ok = inputs.doer === 'fixed'
  console.log(JSON.stringify({ passed: ok, output: ok ? 'e2e green' : 'e2e broken' }))
}
`,
    { mode: 0o700 },
  )
  const engine = open({ local: worker })
  const run = await settled(
    engine,
    engine.start(
      graph(
        [
          ['doer', 'agent', 'Build', 'local'],
          ['reviewer', 'review', 'Quality', 'local'],
          ['tester', 'test', 'E2E', 'local'],
        ],
        [
          ['doer', 'reviewer'],
          ['doer', 'tester'],
          ['reviewer', 'tester'],
          ['reviewer', 'doer', 3],
          ['tester', 'doer', 3],
        ],
      ),
      'Build UI',
    ),
  )
  assert.equal(run.status, 'passed')
  assert.equal(run.steps.doer.attempts, 3)
  assert.equal(run.steps.reviewer.attempts, 3)
  assert.equal(run.steps.tester.attempts, 2)
  assert.equal(run.steps.tester.output, 'e2e green')
  const corrections = run.events
    .filter((event) => event.nodeId === 'doer' && event.correction)
    .map((event) => event.correction)
  assert.deepEqual(corrections, ['style issue', 'e2e broken'])
})

test('loop edges require a review or prose test returning to an earlier agent', (t) => {
  const engine = fixture(t).open()
  const pair = [
    ['doer', 'agent', 'Do'],
    ['reviewer', 'review', 'Review'],
  ]
  for (const bad of [
    graph(pair, [['reviewer', 'doer', 3]]),
    graph(
      [
        ['a', 'agent', 'Do'],
        ['b', 'agent', 'Do'],
      ],
      [
        ['a', 'b'],
        ['b', 'a', 2],
      ],
    ),
    graph(pair, [
      ['doer', 'reviewer'],
      ['reviewer', 'doer', 0],
    ]),
    graph(pair, [
      ['doer', 'reviewer'],
      ['reviewer', 'doer', 21],
    ]),
    graph(
      [
        ['doer', 'agent', 'Do'],
        ['reviewer', 'test', 'nonempty'],
      ],
      [
        ['doer', 'reviewer'],
        ['reviewer', 'doer', 2],
      ],
    ),
  ])
    assert.throws(() => engine.start(bad, 'Task'))
  assert.throws(
    () =>
      engine.start(
        graph(pair, [
          ['doer', 'reviewer'],
          ['reviewer', 'doer'],
        ]),
        'Task',
      ),
    /cycle/,
  )
  const run = engine.start(
    graph(pair, [
      ['doer', 'reviewer'],
      ['reviewer', 'doer', 2],
    ]),
    'Task',
  )
  assert.equal(run.steps.doer.status, 'waiting')
})

test('timeouts, live cancellation, restart during execution and recovery after close', async (t) => {  const { dir, open } = fixture(t)
  const path = join(dir, 'slow')
  writeFileSync(
    path,
    `#!${process.execPath}
setTimeout(() => console.log('late result'), 60000)
`,
    { mode: 0o700 },
  )
  process.env.NSTACK_GRAPH_WORKER_TIMEOUT_MS = '50'
  assert.throws(() => open({ slow: { path, timeoutMs: -1 } }), /timeout/)
  const engine = open({ slow: path, long: { path, timeoutMs: 20000 } })
  const timed = await settled(engine, engine.start(graph([['a', 'agent', '', 'slow']]), 'Task'))
  assert.match(timed.steps.a.output, /timed out after 50 ms/)
  const { id } = engine.start(
    graph(
      [
        ['a', 'note'],
        ['b', 'agent', '', 'long'],
        ['c', 'agent', '', 'long'],
      ],
      [['a', 'b']],
    ),
    'Task',
  )
  assert.throws(() => engine.action(id, { action: 'resume' }), /busy/)
  const changed = engine.action(id, { action: 'restart', nodeId: 'a' })
  assert.equal(changed.steps.b.attempts, 2)
  assert.equal(changed.steps.c.attempts, 1)
  assert.equal(engine.action(id, { action: 'cancel' }).status, 'cancelled')
  const interrupted = engine.start(graph([['x', 'agent', '', 'long']]), 'Task')
  engine.close()
  const reopened = open()
  const restored = reopened.action(interrupted.id, { action: 'resume' })
  assert.equal(restored.steps.x.status, 'waiting')
  assert.equal(restored.steps.x.attempts, 1)
  assert.equal(reopened.get(id).status, 'cancelled')
})

function installSlowUsageHarness(dir, { emitUsage = true } = {}) {
  writeFileSync(
    join(dir, 'opencode'),
    `#!${process.execPath}
    const args = process.argv.slice(2)
    if (args[0] === 'api') {
      console.log(JSON.stringify({data:[{enabled:true,providerID:'test',type:'chat',id:'chat',name:'Test Chat',variants:[{id:'low'}]}]}))
    } else {
      ${emitUsage ? "console.log(JSON.stringify({type:'step_finish',part:{tokens:{input:150,output:20,cache:{read:0,write:0}},cost:0.03}}))" : ''}
      console.log(JSON.stringify({type:'text',part:{text:'working'}}))
      setInterval(() => {}, 1000)
    }
  `,
    { mode: 0o700 },
  )
}

test('timeout recovers a running worker checkpoint without waiting for the finally block', async (t) => {
  const { dir, open } = fixture(t)
  const env = { ...process.env }
  t.after(() => {
    for (const key of [
      'PATH',
      'NSTACK_HARNESSES',
      'NSTACK_WORKSPACE_ROOT',
      'NSTACK_GRAPH_WORKER_TIMEOUT_MS',
    ]) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  installSlowUsageHarness(dir)
  process.env.PATH = `${dir}:${process.env.PATH}`
  process.env.NSTACK_HARNESSES = 'opencode'
  process.env.NSTACK_WORKSPACE_ROOT = join(dir, 'scratch')
  process.env.NSTACK_GRAPH_WORKER_TIMEOUT_MS = '500'
  const engine = open()
  const g = graph([['work', 'agent', 'Do work']])
  Object.assign(g.nodes[0], { harness: 'opencode', model: 'test/chat', effort: 'low' })
  const run = await settled(engine, engine.start(g, 'timeout usage'))
  const failed = run.events.find((event) => event.nodeId === 'work' && event.status === 'failed')
  assert.ok(failed?.usage, JSON.stringify(run.events))
  assert.equal(failed.usage.models[0].tokens.input, 150)
  assert.equal(failed.usage.models[0].tokens.output, 20)
  assert.equal(failed.usage.reportedCostUSD, 0.03)
  const summary = summarizeUsage(run, {})
  assert.equal(summary.state, 'complete')
  assert.equal(summary.attempts, 1)
  assert.equal(summary.total, 170)
  assert.equal(summary.cost, 0.03)
  assert.equal(summary.costSource, 'provider')
})

test('closing and reopening recovers interrupted usage checkpoints and keeps manual decisions counted', async (t) => {
  const { dir, open } = fixture(t)
  const env = { ...process.env }
  t.after(() => {
    for (const key of ['PATH', 'NSTACK_HARNESSES', 'NSTACK_WORKSPACE_ROOT']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  installSlowUsageHarness(dir)
  process.env.PATH = `${dir}:${process.env.PATH}`
  process.env.NSTACK_HARNESSES = 'opencode'
  process.env.NSTACK_WORKSPACE_ROOT = join(dir, 'scratch')
  const engine = open()
  const g = graph([['work', 'agent', 'Do work']])
  Object.assign(g.nodes[0], { harness: 'opencode', model: 'test/chat', effort: 'low' })
  const run = engine.start(g, 'interrupted usage')
  const usageDir = join(dir, 'usage')
  const end = Date.now() + 3000
  while (Date.now() < end) {
    let files = []
    try {
      files = readdirSync(usageDir)
    } catch {}
    if (files.length) break
    await delay(20)
  }
  assert.ok(readdirSync(usageDir).length > 0, 'checkpoint was not written')
  engine.close()
  const reopened = open()
  const interrupted = summarizeUsage(reopened.get(run.id), {})
  assert.equal(interrupted.state, 'unknown')
  assert.equal(interrupted.attempts, 1)
  assert.equal(interrupted.missingAttempts, 1)
  const resumed = reopened.action(run.id, { action: 'resume' })
  assert.equal(resumed.steps.work.status, 'waiting')
  assert.equal(resumed.steps.work.attempts, 1)
  const recovered = summarizeUsage(resumed, {})
  assert.equal(recovered.state, 'complete')
  assert.equal(recovered.attempts, 1)
  assert.equal(recovered.total, 170)
  assert.equal(recovered.cost, 0.03)
  assert.equal(recovered.costSource, 'provider')
  const passed = reopened.action(run.id, {
    action: 'pass',
    nodeId: 'work',
    attempt: 1,
    output: 'verified manually',
  })
  assert.equal(passed.status, 'passed')
  const after = summarizeUsage(passed, {})
  assert.equal(after.state, 'complete')
  assert.equal(after.attempts, 1)
  assert.equal(after.total, 170)
  assert.equal(after.cost, 0.03)
})

test('model worker usage persists per attempt across loops, replay and restart', async (t) => {
  const { dir, open } = fixture(t)
  const env = { ...process.env }
  t.after(() => {
    for (const key of ['PATH', 'NSTACK_HARNESSES', 'NSTACK_WORKSPACE_ROOT']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  installHarnesses(dir)
  process.env.NSTACK_WORKSPACE_ROOT = join(dir, 'scratch')
  const engine = open()
  const g = graph(
    [
      ['doer', 'agent', 'Do the work'],
      ['reviewer', 'review', 'Review the work'],
    ],
    [
      ['doer', 'reviewer'],
      ['reviewer', 'doer', 2],
    ],
  )
  const selection = { harness: 'opencode', model: 'test/chat', effort: 'low' }
  Object.assign(g.nodes[0], selection)
  Object.assign(g.nodes[1], selection)
  const run = await settled(engine, engine.start(g, 'Loop usage'))
  assert.equal(run.steps.doer.attempts, 2)
  assert.equal(run.steps.reviewer.attempts, 2)
  const usageEvents = run.events.filter((event) => event.usage)
  assert.equal(usageEvents.length, 4)
  for (const event of usageEvents) {
    assert.equal(event.modelAttempt, true)
    assert.equal(event.usage.reportedCostUSD, 0.0123)
    assert.equal(event.usage.models[0].model, 'test/chat')
    assert.equal(event.usage.models[0].tokens.input, 1200)
    assert.equal(event.usage.models[0].tokens.cacheRead, 400)
    assert.equal(event.usage.models[0].tokens.output, 350)
    assert.equal(event.usage.models[0].tokens.reasoning, 50)
  }
  const beforeClose = summarizeUsage(run, {})
  assert.equal(beforeClose.state, 'complete')
  assert.equal(beforeClose.attempts, 4)
  assert.equal(beforeClose.total, 4 * 1950)
  assert.equal(Number(beforeClose.cost.toFixed(4)), 0.0492)
  assert.equal(beforeClose.costSource, 'provider')
  assert.equal(beforeClose.steps.length, 2)
  assert.equal(beforeClose.steps.find((step) => step.id === 'doer').attempts.length, 2)
  const partialReplay = replay(run, run.events.indexOf(usageEvents[0]) + 1)
  assert.equal(summarizeUsage(partialReplay, {}).attempts, 1)
  assert.deepEqual(replay(run), run)
  engine.close()
  const reopened = open()
  const stored = reopened.get(run.id)
  assert.deepEqual(stored, run)
  assert.deepEqual(summarizeUsage(stored, {}), beforeClose)
})

test('follow fails closed when a frozen skill document cannot be loaded', async (t) => {
  const { dir, open } = fixture(t)
  const old = process.env.NSTACK_SKILLS_DIR
  t.after(() => {
    if (old) process.env.NSTACK_SKILLS_DIR = old
    else delete process.env.NSTACK_SKILLS_DIR
  })
  installSkills(dir)
  const worker = join(dir, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const {skills}=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
console.log('echo:' + skills[0].body)`,
    { mode: 0o700 },
  )
  const engine = open({ local: worker })
  const g = graph([['echo', 'agent', 'echo skills', 'local']])
  g.nodes[0].skills = { mode: 'pinned', pins: ['layout', 'audit'] }
  const run = await settled(engine, engine.start(g, 'follow frozen skills'))
  assert.equal(run.status, 'passed')
  assert.match(run.steps.echo.output, /Private layout instructions/)
  const db = new DatabaseSync(join(dir, 'runs.sqlite'))
  assert.equal(
    db.prepare('DELETE FROM skill_documents WHERE body LIKE ?').run('%Private audit instructions%')
      .changes,
    1,
  )
  db.close()
  const followed = await engine.follow(run.id, { after: 0 })
  assert.equal(followed.steps.find((item) => item.nodeId === 'echo').output, '[redacted]')
  assert.equal(
    followed.events.find((event) => event.nodeId === 'echo' && event.status === 'passed').output,
    '[redacted]',
  )
  assert.ok(!JSON.stringify(followed).includes('Private layout instructions'))
})
