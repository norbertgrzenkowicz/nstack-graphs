import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { seeds } from './seeds.mjs'
import { createApp } from './server.mjs'
import { installSkills } from './skill-fixture.mjs'

const draft = {
  name: 'Release <check>',
  nodes: [
    {
      id: 'check',
      label: '<script>hi</script>',
      kind: 'approval',
      model: '',
      prompt: '',
      x: -42,
      y: 1,
    },
  ],
  edges: [],
}

async function serve(t, dir) {
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'graphs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
  }
  const app = createApp(dir)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    app.locals.close()
  })
  const url = `http://127.0.0.1:${server.address().port}`
  async function api(path, body, expected = 200, method = body ? 'POST' : 'GET') {
    const response = await fetch(url + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify(body),
    })
    const value = await response.json()
    assert.equal(response.status, expected, JSON.stringify(value))
    if (expected >= 400) assert.equal(typeof value.error, 'string')
    return value
  }
  return { api, url, dir }
}

test('only one writer wins and previous snapshots survive reopening', async (t) => {
  const { api, dir, url } = await serve(t)
  const first = await api('graphs', draft, 201)
  const path = `graphs/${first.id}`
  assert.deepEqual(first, { ...draft, norbMode: true, id: first.id, version: 1 })
  const results = await Promise.all(
    ['A', 'B'].map((name) =>
      fetch(`${url}/api/${path}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...first, name }),
      }),
    ),
  )
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
  const winner = await results.find((r) => r.ok).json()
  assert.equal(winner.version, 2)
  const reopened = await serve(t, dir)
  assert.deepEqual(await reopened.api(`${path}/history`), [winner, first])
  assert.deepEqual(
    (await reopened.api('graphs')).find((g) => g.id === first.id),
    winner,
  )
  const image = await fetch(`${url}/api/${path}/snapshot.svg?version=1`)
  assert.match(image.headers.get('content-type'), /image\/svg\+xml/)
  const svg = await image.text()
  assert.match(svg, /Release &lt;check&gt;/)
  assert.doesNotMatch(svg, /<script>/)
})

test('validation rejects malformed graphs, permits cycles only in storage', async (t) => {
  const { api } = await serve(t)
  const edge = { id: 'e', source: 'check', target: 'check', label: '' }
  for (const change of [
    { nodes: [...draft.nodes, ...draft.nodes] },
    { edges: [edge, edge] },
    { edges: [{ ...edge, id: 'check' }] },
    { edges: [{ ...edge, target: 'other' }] },
    { id: '../escape' },
    { name: ' ' },
    ...[{ id: '__proto__' }, { x: null }, { kind: 'shell' }].map((values) => ({
      nodes: [{ ...draft.nodes[0], ...values }],
    })),
  ])
    await api('graphs', { ...draft, ...change }, 400)
  const g = await api('graphs', { ...draft, edges: [edge] }, 201)
  await api(`graphs/${g.id}/runs`, { task: 'check' }, 400)
  await api(`graphs/${g.id}`, { ...g, id: 'other' }, 400, 'PUT')
  await api('graphs/..%2Fother/history', undefined, 400)
  await api('runs/missing', undefined, 404)
})

test('host, origin and Serve identity apply before routing', async (t) => {
  const { url } = await serve(t)
  const host = 'graphs.example.ts.net:8443'
  const previous = process.env.TAILSCALE_HOST
  t.after(() => {
    if (previous === undefined) delete process.env.TAILSCALE_HOST
    else process.env.TAILSCALE_HOST = previous
  })
  const login = { 'Tailscale-User-Login': process.env.TAILSCALE_LOGIN || 'member@example.org' }
  function status(headers, path = '/api/graphs') {
    return new Promise((resolve, reject) => {
      request(url + path, { headers }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
        .on('error', reject)
        .end()
    })
  }
  assert.equal(await status({ host: 'evil.example' }), 403)
  assert.equal(await status({ origin: 'null' }, '/mcp'), 403)
  assert.equal(await status({ origin: 'http://localhost:3000' }), 403)
  assert.equal(await status({ 'X-Forwarded-For': '10.0.0.1' }), 403)
  delete process.env.TAILSCALE_HOST
  assert.equal(await status({ host, ...login }), 403)
  process.env.TAILSCALE_HOST = host
  assert.equal(await status({ host }), 403)
  assert.equal(await status({ host, ...login, origin: url }), 403)
  assert.equal(await status({ host, ...login, origin: `https://${host}` }), 200)
})

async function connectMcp(t, url) {
  const client = new Client({ name: 'api-test', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers: { Origin: url } },
    }),
  )
  t.after(() => client.close())
  async function denied(name, args, pattern) {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, pattern)
  }
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args })
    const text = result.content[0].text
    assert.ok(!result.isError, text)
    return name === 'render' ? text : JSON.parse(text)
  }
  return { client, call, denied }
}

test('SDK client and HTTP API share graphs and reject stale execution without starting a run', async (t) => {
  const { api, url } = await serve(t)
  const { client, call, denied } = await connectMcp(t, url)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((item) => item.name).sort(), [
    'actions',
    'changes',
    'create',
    'execute',
    'graph_execute',
    'grokbot_handoff',
    'history',
    'list',
    'models',
    'patch',
    'preview_skills',
    'projects',
    'query',
    'read',
    'render',
    'skills',
  ])
  const graph = await call('create', draft)
  const id = graph.id
  assert.ok((await call('list', {})).some((item) => item.id === id))
  const updated = await call('patch', { id, version: 1, name: 'New release' })
  assert.deepEqual(await call('read', { id }), updated)
  assert.deepEqual(await call('history', { id }), [updated, graph])
  await api(`graphs/${id}`, graph, 409, 'PUT')
  assert.equal((await call('query', { id, text: 'script' }))[0].nodes.length, 1)
  assert.match(await call('render', { id }), /<svg/)
  await api(`graphs/${id}/runs`, { task: 'Review', version: 1 }, 409)
  for (const name of ['graph_execute', 'execute']) {
    await denied(name, { id, task: 'Review', version: 1 }, /Graph changed/)
  }
  const run = await call('graph_execute', { id, task: 'Review', version: 2 })
  assert.deepEqual(await call('projects', {}), await api('projects'))
  await denied('execute', { id, task: 'Review', project: '/tmp/not-a-project' }, /Unknown project/)
  const attempt = `runs/${run.id}/steps/check/1`
  assert.equal((await api(attempt)).available, false)
  await api(`runs/${run.id}/steps/check/2`, undefined, 404)
  await api(`${attempt}/focus`, { clientId: 'unknown' }, 409)
  assert.equal(run.status, 'waiting')
  assert.deepEqual(await api(`graphs/${id}/runs`), [run])
  const next = await api(`graphs/${id}/runs`, { task: 'Review again', version: 2 }, 201)
  assert.equal((await call('actions', { runId: next.id, action: 'cancel' })).status, 'cancelled')
})

test('Trash blocks new runs and hides graphs from routing until restored', async (t) => {
  const { api, url } = await serve(t)
  const { call, denied } = await connectMcp(t, url)
  const graph = await api('graphs', draft, 201)
  const { id } = graph
  const path = `graphs/${id}`
  const run = await api(`${path}/runs`, { task: 'Review' }, 201)
  await api(path, { ...graph, trashed: true }, 400, 'PUT')
  const trash = await api(path, { ...graph, archived: true, trashed: true }, 200, 'PUT')
  await api(path, graph, 409, 'PUT')
  await denied('execute', { id, task: 'Review' }, /Restore/)
  assert.ok(!(await call('list', {})).some((g) => g.id === id))
  assert.ok(!(await call('query', { text: graph.name })).some((g) => g.id === id))
  assert.ok((await call('list', { includeTrashed: true })).find((g) => g.id === id).trashed)
  const restored = await call('patch', {
    id,
    version: trash.version,
    archived: false,
    trashed: false,
  })
  assert.deepEqual(await api(`${path}/history`), [restored, trash, graph])
  assert.deepEqual(await api(`${path}/runs`), [run])
  assert.equal((await call('execute', { id, task: 'Again' })).runNumber, 2)
})

test('Grok Bot receives only a ready external attempt after human approval and reports evidence over MCP', async (t) => {
  const { api, url, dir } = await serve(t)
  const { call, denied } = await connectMcp(t, url)
  const old = process.env.NSTACK_SKILLS_DIR
  t.after(() => {
    if (old) process.env.NSTACK_SKILLS_DIR = old
    else delete process.env.NSTACK_SKILLS_DIR
  })
  installSkills(dir)
  const catalog = await call('models', { harness: 'grokbot' })
  assert.deepEqual(catalog, await api('models/grokbot'))
  assert.ok(catalog.external)
  const bot = {
    ...draft.nodes[0],
    id: 'web',
    kind: 'agent',
    label: 'Check build',
    harness: 'grokbot',
    model: catalog.models[0].id,
    prompt: 'Verify the build in App Store Connect',
    skills: { mode: 'pinned', pins: ['audit'] },
  }
  for (const change of [
    { effort: 'high' },
    { model: 'invented' },
    { backups: [{ harness: 'codex', model: 'test' }] },
  ])
    await api('graphs', { ...draft, nodes: [{ ...bot, ...change }] }, 400)
  const g = await call('create', {
    ...draft,
    nodes: [...draft.nodes, bot],
    edges: [{ id: 'gate', label: '', source: 'check', target: 'web' }],
  })
  const { id: runId } = await call('execute', { id: g.id, task: 'Check build 31' })
  const request = { runId, nodeId: 'web', attempt: 1 }
  await denied('grokbot_handoff', request, /no matching/)
  const approval = {
    nodeId: 'check',
    action: 'pass',
    attempt: 1,
    output: 'Approved read-only check',
  }
  await denied('actions', { runId, ...approval }, /web UI/)
  const waiting = await api(`runs/${runId}`, approval)
  assert.equal(waiting.steps.web.status, 'waiting')
  const handoff = await call('grokbot_handoff', request)
  assert.equal(handoff.prompt, bot.prompt)
  assert.equal(handoff.inputs.check, approval.output)
  assert.match(handoff.skills[0].body, /Private audit instructions/)
  assert.equal((await api(`runs/${runId}/steps/web/1`)).available, false)
  await call('actions', { ...request, action: 'fail', output: 'Login needed' })
  await call('actions', { runId, nodeId: 'web', action: 'retry' })
  await denied('grokbot_handoff', request, /no matching/)
  await denied('actions', { ...request, action: 'pass', output: 'Old result' }, /attempt changed/)
  const done = await call('actions', {
    ...request,
    attempt: 2,
    action: 'pass',
    output: 'Build 31 confirmed',
  })
  assert.equal(done.status, 'passed')
  await denied('grokbot_handoff', { ...request, attempt: 2 }, /no matching/)
})

test('NORB mode previews drafts, honors MCP overrides and records the same plan over HTTP', async (t) => {
  const { api, url, dir } = await serve(t)
  const { call, denied } = await connectMcp(t, url)
  const old = process.env.NSTACK_SKILLS_DIR
  t.after(() => {
    if (old) process.env.NSTACK_SKILLS_DIR = old
    else delete process.env.NSTACK_SKILLS_DIR
  })
  const root = installSkills(dir)
  assert.deepEqual(await call('models', {}), await api('models'))
  const catalog = await call('skills', { query: 'help with layout' })
  assert.deepEqual(catalog, {
    ready: true,
    items: [{ id: 'layout', description: 'Help with layout' }],
  })
  assert.deepEqual(catalog, await api('skills?query=help%20with%20layout'))
  const step = {
    ...draft.nodes[0],
    label: 'Design',
    kind: 'agent',
    skills: { mode: 'auto', pins: ['swift'] },
  }
  const body = {
    name: 'Design',
    nodes: [
      step,
      { ...step, id: 'review', kind: 'review', skills: undefined },
      { ...step, id: 'code', label: 'Implement', skills: undefined },
      { ...step, id: 'manual', skills: { mode: 'pinned', pins: ['audit'] } },
      { ...step, id: 'skip', skills: { mode: 'off' } },
      { ...step, id: 'builtin', kind: 'test', prompt: 'nonempty', skills: undefined },
      { ...draft.nodes[0], id: 'human' },
    ],
    edges: [],
  }
  const task = 'Redesign iOS screen'
  const preview = await call('preview_skills', { draft: body, task })
  assert.deepEqual(Object.keys(preview), ['check', 'review', 'code', 'manual'])
  assert.deepEqual(
    preview.check.items.map((i) => i.id),
    ['swift', 'layout', 'playbook:design-ui', 'norb:precedence'],
  )
  assert.equal(preview.review.items[0].id, 'audit')
  assert.equal(preview.code.items[0].id, 'swift')
  assert.deepEqual(
    preview.manual.items.map((i) => i.id),
    ['audit'],
  )
  assert.doesNotMatch(JSON.stringify(preview), /Private/)
  const { id, norbMode } = await call('create', body)
  assert.equal(norbMode, true)
  assert.deepEqual(await api('skills/preview', { id, task }), preview)
  const run = await call('execute', { id, task })
  assert.deepEqual(run.skillPlan, preview)
  assert.doesNotMatch(JSON.stringify(run), /Private/)
  const nodes = [{ ...step, skills: { mode: 'pinned', pins: ['layout'] } }]
  await call('patch', { id, version: 1, norbMode: false, nodes })
  assert.deepEqual(
    (await call('preview_skills', { id, task })).check.items.map((i) => i.id),
    ['layout'],
  )
  writeFileSync(join(root, 'layout/SKILL.md'), 'Changed after launch')
  assert.notEqual(
    (await call('preview_skills', { id, task })).check.items[0].digest,
    preview.check.items[1].digest,
  )
  rmSync(join(root, 'layout/SKILL.md'))
  await denied('execute', { id, task }, /unavailable skill layout/)
  assert.deepEqual((await call('actions', { runId: run.id })).skillPlan, preview)
  assert.equal((await api(`graphs/${id}/runs`)).length, 1)
  for (const skills of [
    { mode: 'off', pins: ['layout'] },
    { mode: 'auto', pins: ['../bad'] },
    { mode: 'auto', pins: ['swift', 'swift'] },
  ]) {
    await api('graphs', { ...draft, nodes: [{ ...step, skills }] }, 400)
  }
  await denied('preview_skills', { id, draft: body }, /either/)
})

test('approval permissions follow the run snapshot even if MCP changes the live node kind', async (t) => {
  const { api, url } = await serve(t)
  const { call, denied } = await connectMcp(t, url)
  const { id } = await call('create', draft)
  const run = await call('execute', { id, task: 'Review' })
  await call('patch', { id, version: 1, nodes: [{ ...draft.nodes[0], kind: 'review' }] })
  const decision = { action: 'pass', nodeId: 'check', attempt: 1, output: 'OK' }
  for (const action of ['pass', 'restart']) {
    await denied('actions', { ...decision, action, runId: run.id }, /web UI/)
  }
  const noOrigin = await fetch(`${url}/api/runs/${run.id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(decision),
  })
  assert.equal(noOrigin.status, 403)
  assert.deepEqual(await api(`runs/${run.id}`), run)
  const passed = await api(`runs/${run.id}`, decision)
  assert.equal(passed.status, 'passed')
  assert.deepEqual(await call('actions', { runId: run.id }), passed)
  await denied('actions', { runId: run.id, action: 'restart', nodeId: 'check' }, /web UI/)
  const review = await call('execute', { id, task: 'Review' })
  assert.equal((await call('actions', { runId: review.id, ...decision })).status, 'passed')
  await denied('actions', { runId: review.id, action: 'restart' }, /nodeId/)
  const restarted = await call('actions', { runId: review.id, action: 'restart', nodeId: 'check' })
  assert.equal(restarted.steps.check.status, 'waiting')
  assert.equal(restarted.steps.check.attempts, 2)
})

test('a reconnecting requester can recover saved patches on both sides of a failure', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { setTimeout: delay } = await import('node:timers/promises')
  const dir = mkdtempSync(join(tmpdir(), 'patches-'))
  const saved = { ...process.env }
  t.after(() => {
    for (const key of ['NSTACK_GRAPH_WORKERS', 'NSTACK_PROJECTS', 'NSTACK_REX']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const root = join(dir, 'source')
  mkdirSync(root)
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base')
  const worker = join(dir, 'worker')
  writeFileSync(worker, `#!${process.execPath}
const { attempt } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
require('node:fs').writeFileSync('work', 'é😀'.repeat(10000) + attempt + '\\n')
if (attempt === 1) process.exit(1)
console.log('done')
`, { mode: 0o700 })
  process.env.NSTACK_REX = '0'
  process.env.NSTACK_GRAPH_WORKERS = JSON.stringify({ local: worker })
  process.env.NSTACK_PROJECTS = JSON.stringify({ demo: root })
  const { url } = await serve(t)
  const { call } = await connectMcp(t, url)
  const { id } = await call('create', {
    ...draft, norbMode: false, nodes: [{ ...draft.nodes[0], kind: 'agent', model: 'local' }],
  })
  const { id: runId } = await call('execute', { id, task: 'save patch', project: 'demo' })
  const other = await connectMcp(t, url)
  const key = { runId, nodeId: 'check' }
  for (const attempt of [1, 2]) {
    if (attempt === 2) {
      await other.denied('actions', { ...key, action: 'retry', attempt: 2 }, /attempt changed/)
      await other.call('actions', { ...key, action: 'retry', attempt: 1 })
    }
    const deadline = Date.now() + 5000
    while ((await other.call('actions', { runId })).status === 'running') {
      assert.ok(Date.now() < deadline)
      await delay(20)
    }
    const first = await other.call('changes', { ...key, attempt })
    assert.equal(first.base, git('rev-parse', 'HEAD'))
    assert.equal(first.start, first.base)
    assert.equal(first.tip, attempt === 1 ? null : git('rev-parse', first.branch))
    assert.equal(first.next, 16384)
    const last = await other.call('changes', { ...key, attempt, offset: first.next })
    assert.equal(last.next, null)
    assert.ok((first.patch + last.patch).endsWith('+' + 'é😀'.repeat(10000) + attempt + '\n'))
    await other.denied('changes', { ...key, attempt, offset: 99999 }, /offset/)
  }
  assert.equal((await other.call('changes', { ...key, attempt: 1 })).tip, null)
  await other.denied('changes', { ...key, attempt: 3 }, /workspace/)
  const command = { ...key, action: 'restart', output: 'Correct the patch' }
  await other.denied('actions', { ...command, attempt: 1 }, /attempt changed/)
  const restarted = await other.call('actions', { ...command, attempt: 2 })
  assert.equal(restarted.events.findLast((e) => e.status === 'pending').correction, command.output)
  const deadline = Date.now() + 5000
  while ((await other.call('actions', { runId })).status === 'running') {
    assert.ok(Date.now() < deadline)
    await delay(20)
  }
  const second = await other.call('changes', { ...key, attempt: 2 })
  const third = await other.call('changes', { ...key, attempt: 3 })
  assert.equal(third.start, second.tip)
  assert.notEqual(third.start, third.base)
})

test('a supervisor cannot erase a denied approval by retrying or restarting upstream', async (t) => {
  const { api, url } = await serve(t)
  const { call, denied } = await connectMcp(t, url)
  const { id } = await call('create', {
    ...draft,
    nodes: [{ ...draft.nodes[0], id: 'plan', kind: 'note' }, ...draft.nodes],
    edges: [{ id: 'link', source: 'plan', target: 'check', label: '' }],
  })
  const { id: runId } = await call('execute', { id, task: 'Review' })
  const decision = await api(`runs/${runId}`, {
    nodeId: 'check', action: 'fail', attempt: 1, output: 'Do not ship',
  })
  await denied('actions', { runId, action: 'retry', nodeId: 'check', attempt: 1 }, /web UI/)
  await denied('actions', { runId, action: 'restart', nodeId: 'plan', attempt: 1 }, /web UI/)
  assert.deepEqual(await call('actions', { runId }), decision)
})

test('HTTP restart reruns a branch and requires a fresh approval', async (t) => {
  const { api } = await serve(t)
  const graph = await api(
    'graphs',
    {
      ...draft,
      nodes: [{ ...draft.nodes[0], id: 'plan', kind: 'note' }, ...draft.nodes],
      edges: [{ id: 'link', source: 'plan', target: 'check', label: '' }],
    },
    201,
  )
  const run = await api(`graphs/${graph.id}/runs`, { task: 'Ship' }, 201)
  const path = `runs/${run.id}`
  await api(path, { action: 'pass', nodeId: 'check', attempt: 1, output: 'Approved' })
  await api(path, { action: 'restart' }, 400)
  const restarted = await api(path, { action: 'restart', nodeId: 'plan' })
  assert.equal(restarted.steps.plan.attempts, 2)
  assert.equal(restarted.steps.check.status, 'waiting')
  assert.equal(restarted.steps.check.output, '')
  const stale = { action: 'pass', nodeId: 'check', output: 'Reviewed old evidence' }
  await api(path, stale, 409)
  await api(path, { ...stale, attempt: 1 }, 409)
  await api(path, { ...stale, action: 'fail', attempt: 1 }, 409)
  assert.deepEqual(await api(path), restarted)
  assert.equal(
    (await api(path, { ...stale, attempt: 2, output: 'Reviewed new evidence' })).status,
    'passed',
  )
})

test('version growth cannot publish an unreadable graph', async (t) => {
  const { api } = await serve(t)
  let graph = await api('graphs', draft, 201)
  const path = `graphs/${graph.id}`
  while (graph.version < 9) graph = await api(path, graph, 200, 'PUT')
  const nodes = Array.from({ length: 31 }, (_, i) => ({
    ...draft.nodes[0],
    id: `n${i}`,
    prompt: i ? 'x'.repeat(65000) : '',
  }))
  const full = { ...graph, nodes }
  nodes[0].prompt = 'x'.repeat(2_000_000 - Buffer.byteLength(JSON.stringify(full)))
  await api(path, full, 413, 'PUT')
  assert.deepEqual(
    (await api('graphs')).find((item) => item.id === graph.id),
    graph,
  )
})

test('auto skill routing prioritizes task intent over reusable seed prompts', async (t) => {
  const { api, dir } = await serve(t)
  const old = process.env.NSTACK_SKILLS_DIR
  t.after(() => {
    if (old) process.env.NSTACK_SKILLS_DIR = old
    else delete process.env.NSTACK_SKILLS_DIR
  })
  const root = join(dir, 'prod-skills')
  process.env.NSTACK_SKILLS_DIR = root
  const skillIds = [
    'norb-mode',
    'tdd',
    'codebase-design',
    'principle-prove-it-works',
    'blast-radius',
    'write-swift',
    'mobile-native',
    'typescript-best-practices',
    'unslop',
    'better-writing',
    'naturalna-polszczyzna',
    'show-me-your-work',
    'principle-truth-bank-only',
    'principle-separate-create-and-publish',
    'synthetic-panel',
  ]
  for (const id of skillIds) {
    mkdirSync(join(root, id), { recursive: true })
    writeFileSync(join(root, id, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id}\n---\n${id}`)
  }
  const norb = join(root, 'norb-mode')
  mkdirSync(join(norb, 'playbooks'), { recursive: true })
  mkdirSync(join(norb, 'references'), { recursive: true })
  for (const pb of ['feature', 'bug-fix', 'release-cut', 'marketing-campaign']) {
    writeFileSync(join(norb, 'playbooks', `${pb}.md`), `# ${pb}`)
  }
  writeFileSync(join(norb, 'references/precedence.md'), '# precedence')
  writeFileSync(
    join(norb, 'graph-routes.json'),
    JSON.stringify([
      {
        match: ['implement', 'implementation', 'build'],
        when: ['ios', 'swiftui'],
        playbook: 'feature',
        agent: ['write-swift', 'mobile-native'],
      },
      {
        match: ['reproduce', 'regression', 'bug', 'bugfix', 'crash', 'fix a bug'],
        playbook: 'bug-fix',
        agent: ['tdd'],
        test: ['tdd'],
      },
      { match: ['swift', 'swiftui', 'xcode', 'xcodeproj'], agent: ['write-swift'], review: ['write-swift'] },
      { match: ['typescript', 'tsconfig'], agent: ['typescript-best-practices'], review: ['typescript-best-practices'] },
      { match: ['in polish', 'po polsku', 'polish prose'], agent: ['naturalna-polszczyzna'], review: ['naturalna-polszczyzna'] },
      { match: ['marketing', 'campaign', 'product launch'], playbook: 'marketing-campaign' },
      { match: ['implement', 'implementation', 'feature', 'build a feature'], playbook: 'feature' },
    ]),
  )

  const ship = seeds.find((s) => s.name === 'Ship a change')
  const growth = seeds.find((s) => s.name === 'Growth creative')
  const release = seeds.find((s) => s.name === 'App release')

  const swiftCrash = await api('skills/preview', { draft: ship, task: 'Fix a SwiftUI crash in checkout' })
  for (const step of ['scope', 'implement', 'verify', 'review']) {
    const ids = swiftCrash[step].items.map((i) => i.id)
    assert.ok(ids.includes('playbook:bug-fix'), `${step} missing bug-fix: ${ids}`)
    assert.ok(!ids.includes('playbook:feature'), `${step} got conflicting feature: ${ids}`)
  }
  assert.ok(swiftCrash.implement.items.some((i) => i.id === 'write-swift'))

  const tsFeature = await api('skills/preview', { draft: ship, task: 'Implement a TypeScript feature' })
  for (const step of ['scope', 'implement', 'verify', 'review']) {
    const ids = tsFeature[step].items.map((i) => i.id)
    assert.ok(ids.includes('playbook:feature'), `${step} missing feature: ${ids}`)
    assert.ok(!ids.includes('playbook:bug-fix'), `${step} got wrong bug-fix: ${ids}`)
  }
  assert.ok(tsFeature.implement.items.some((i) => i.id === 'typescript-best-practices'))

  const enHooks = await api('skills/preview', { draft: growth, task: 'Write three English marketing hooks' })
  assert.ok(!enHooks.variants.items.some((i) => i.id === 'naturalna-polszczyzna'))
  const plHooks = await api('skills/preview', { draft: growth, task: 'Write three marketing hooks in Polish' })
  assert.ok(plHooks.variants.items.some((i) => i.id === 'naturalna-polszczyzna'))

  const iosRelease = await api('skills/preview', { draft: release, task: 'Prepare an iOS release' })
  const webIds = iosRelease.web.items.map((i) => i.id)
  assert.ok(!webIds.includes('write-swift'), `web got write-swift: ${webIds}`)
  assert.ok(!webIds.includes('mobile-native'), `web got mobile-native: ${webIds}`)
  assert.ok(!webIds.includes('playbook:feature'), `web got feature: ${webIds}`)
})

test('usage config endpoint exposes validated operator rates and plans', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'graphs-usage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'usage.json')
  writeFileSync(
    file,
    JSON.stringify({
      rates: { 'claude/opus': { inputPerMillion: 15, outputPerMillion: 75 } },
      plans: { claude: { metric: 'tokens', unit: 'tokens', limit: 500000, window: '5h' } },
    }),
  )
  const previous = process.env.NSTACK_USAGE_CONFIG
  process.env.NSTACK_USAGE_CONFIG = file
  t.after(() => {
    if (previous === undefined) delete process.env.NSTACK_USAGE_CONFIG
    else process.env.NSTACK_USAGE_CONFIG = previous
  })
  const { api } = await serve(t, join(dir, 'state'))
  assert.deepEqual(await api('usage/config'), {
    rates: {
      'claude/opus': {
        inputPerMillion: 15,
        outputPerMillion: 75,
        cacheReadPerMillion: 0,
        cacheWritePerMillion: 0,
      },
    },
    plans: {
      claude: {
        label: 'claude',
        metric: 'tokens',
        unit: 'tokens',
        limit: 500000,
        window: '5h',
      },
    },
  })
})
