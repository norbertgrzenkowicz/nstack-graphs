import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { seeds } from './seeds.mjs'
import { createApp } from './server.mjs'
import { installSkills } from './skill-fixture.mjs'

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

function restoreEnv(t, values) {
  const old = {}
  for (const [key, value] of Object.entries(values)) {
    old[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

async function waitFor(check, message, timeout = 5000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return
    await delay(10)
  }
  assert.fail(message)
}

async function waitRun(api, id, status = 'passed') {
  let run
  await waitFor(async () => {
    run = await api(`runs/${id}`)
    return run.status === status
  }, `Run did not reach ${status}`)
  return run
}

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
    'follow',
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

test('MCP follow waits for changes, times out, and reports saved branches without private payloads', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-follow-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const oldSkills = process.env.NSTACK_SKILLS_DIR
  t.after(() => {
    if (oldSkills === undefined) delete process.env.NSTACK_SKILLS_DIR
    else process.env.NSTACK_SKILLS_DIR = oldSkills
  })
  installSkills(work)
  const started = join(work, 'started')
  const release = join(work, 'release')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
fs.writeFileSync(${JSON.stringify(started)}, JSON.stringify(request.attempt))
while (!fs.existsSync(${JSON.stringify(release)})) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
}
fs.writeFileSync('tracked', 'changed by worker\\n')
console.log('evidence ' + 'y'.repeat(2000))
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call } = await connectMcp(t, url)
  const graph = await call('create', {
    name: 'Follow',
    nodes: [
      {
        id: 'work',
        label: 'Work',
        kind: 'agent',
        model: 'local',
        prompt: 'SECRET_PROMPT inspect build',
        x: 0,
        y: 0,
        skills: { mode: 'pinned', pins: ['layout'] },
      },
    ],
    edges: [],
  })
  const run = await call('execute', {
    id: graph.id,
    task: 'SECRET_TASK follow the worker',
    project: 'demo',
  })
  assert.equal(run.status, 'running')
  await waitFor(() => existsSync(started), 'Worker did not start')
  const current = await call('actions', { runId: run.id })
  assert.equal(current.status, 'running')
  const cursor = current.events.length

  const firstAt = Date.now()
  const first = await call('follow', { runId: run.id })
  assert.ok(Date.now() - firstAt < 1000)
  assert.equal(first.cursor, cursor)
  assert.equal(first.runId, run.id)
  assert.equal(first.status, 'running')
  assert.equal(first.interrupted, false)
  assert.equal(first.timedOut, false)
  assert.deepEqual(first.events, [])
  assert.deepEqual(first.branches, [])
  assert.deepEqual(first.active, [
    { nodeId: 'work', kind: 'agent', status: 'running', attempts: 1 },
  ])

  const timeoutAt = Date.now()
  const timedOut = await call('follow', { runId: run.id, after: first.cursor, waitMs: 80 })
  const timeoutElapsed = Date.now() - timeoutAt
  assert.ok(timeoutElapsed >= 60, `Timed out too early: ${timeoutElapsed} ms`)
  assert.ok(timeoutElapsed < 2000)
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.cursor, first.cursor)
  assert.deepEqual(timedOut.events, [])

  let settled = false
  const pending = call('follow', {
    runId: run.id,
    after: first.cursor,
    waitMs: 5000,
  }).then((value) => {
    settled = true
    return value
  })
  await delay(200)
  assert.equal(settled, false)
  const wakeAt = Date.now()
  writeFileSync(release, 'go')
  const woken = await pending
  const wakeElapsed = Date.now() - wakeAt
  assert.ok(wakeElapsed < 2000, `Follow waited for timeout instead of waking: ${wakeElapsed} ms`)
  assert.equal(settled, true)
  assert.equal(woken.timedOut, false)
  assert.equal(woken.status, 'passed')
  assert.ok(woken.cursor > first.cursor)
  const passed = woken.events.find((event) => event.nodeId === 'work' && event.status === 'passed')
  assert.ok(passed)
  assert.ok(passed.output.startsWith('evidence '))
  assert.equal(passed.output.length, 500)
  const step = woken.steps.find((item) => item.nodeId === 'work')
  assert.ok(step)
  assert.equal(step.kind, 'agent')
  assert.equal(step.status, 'passed')
  assert.equal(step.output.length, 500)
  const recording = await api(`runs/${run.id}/steps/work/1`)
  assert.match(recording.branch, /^nstack\/[a-f0-9]{24}$/)
  assert.equal(step.branch, recording.branch)
  assert.deepEqual(woken.branches, [
    { nodeId: 'work', attempt: 1, branch: recording.branch },
  ])
  const text = JSON.stringify(woken)
  assert.doesNotMatch(
    text,
    /SECRET_TASK|SECRET_PROMPT|Private layout instructions|diff --git|changed by worker/,
  )
  assert.ok(!('vt' in step))
  assert.ok(!('diff' in step))
})

test('MCP follow falls back to the saved workspace branch when validation fails', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-follow-branch-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
fs.readFileSync(0, 'utf8')
execFileSync('git', ['checkout', '-b', 'worker-branch'])
fs.writeFileSync('tracked', 'changed by worker\\n')
console.log('finished in another branch')
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call } = await connectMcp(t, url)
  const graph = await api(
    'graphs',
    {
      name: 'Saved branch fallback',
      nodes: [
        {
          id: 'work',
          label: 'Work',
          kind: 'agent',
          model: 'local',
          prompt: 'Change branch',
          x: 0,
          y: 0,
        },
      ],
      edges: [],
    },
    201,
  )
  const run = await api(
    `graphs/${graph.id}/runs`,
    { task: 'Check workspace validation failure', project: 'demo' },
    201,
  )
  const failed = await waitRun(api, run.id, 'failed')
  assert.equal(failed.steps.work.status, 'failed')
  assert.match(failed.steps.work.output, /^Workspace: Workspace identity changed/)
  const savedBranches = git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/nstack')
    .split('\n')
    .filter(Boolean)
  assert.equal(savedBranches.length, 1)
  const branch = savedBranches[0]
  assert.match(branch, /^nstack\/[a-f0-9]{24}$/)
  const recording = await api(`runs/${run.id}/steps/work/1`)
  assert.equal(recording.available, false)
  assert.ok(!recording.branch)
  const followed = await call('follow', { runId: run.id })
  assert.equal(followed.status, 'failed')
  const step = followed.steps.find((item) => item.nodeId === 'work')
  assert.equal(step.status, 'failed')
  assert.equal(step.branch, branch)
  assert.deepEqual(followed.branches, [{ nodeId: 'work', attempt: 1, branch }])
})

test('MCP follow redacts echoed task, prompts, and skill bodies before truncating evidence', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-echo-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const oldSkills = process.env.NSTACK_SKILLS_DIR
  t.after(() => {
    if (oldSkills === undefined) delete process.env.NSTACK_SKILLS_DIR
    else process.env.NSTACK_SKILLS_DIR = oldSkills
  })
  const skillsRoot = installSkills(work)
  const skillBody = '---\nname: layout\ndescription: Help with layout\n---\nPrivate "layout"\nSECRET_SKILL_LINE'
  writeFileSync(join(skillsRoot, 'layout', 'SKILL.md'), skillBody)
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
if (request.node.id === 'echo') {
  const privateBits = {
    task: request.task,
    prompt: request.node.prompt,
    skill: request.skills[0].body,
  }
  console.log([
    'safe-before',
    'literal task: ' + privateBits.task,
    'literal prompt: ' + privateBits.prompt,
    'literal skill: ' + privateBits.skill,
    'json: ' + JSON.stringify(privateBits),
    'safe-after',
  ].join('\\n'))
} else {
  console.log('x'.repeat(480) + request.task + '\\n' + JSON.stringify(request.node.prompt))
}
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call } = await connectMcp(t, url)
  const task = 'SECRET_TASK "quoted"\nsecond line'
  const prompt = 'SECRET_PROMPT "quoted"\nprompt line'
  const boundaryPrompt = 'SECRET_BOUNDARY "quoted"\nboundary line'
  const graph = await call('create', {
    name: 'Echo',
    nodes: [
      {
        id: 'echo',
        label: 'Echo',
        kind: 'agent',
        model: 'local',
        prompt,
        x: 0,
        y: 0,
        skills: { mode: 'pinned', pins: ['layout'] },
      },
      {
        id: 'boundary',
        label: 'Boundary',
        kind: 'agent',
        model: 'local',
        prompt: boundaryPrompt,
        x: 0,
        y: 100,
        skills: { mode: 'off' },
      },
    ],
    edges: [{ id: 'e1', source: 'echo', target: 'boundary', label: '' }],
  })
  const run = await call('execute', { id: graph.id, task, project: 'demo' })
  const done = await waitRun(api, run.id)
  assert.equal(done.status, 'passed')
  assert.ok(done.steps.echo.output.includes(task))
  assert.ok(done.steps.echo.output.includes(prompt))
  assert.ok(done.steps.echo.output.includes(skillBody))
  assert.ok(done.steps.echo.output.includes(JSON.stringify(task).slice(1, -1)))
  const first = await call('follow', { runId: run.id })
  assert.equal(first.status, 'passed')
  for (const id of ['echo', 'boundary']) {
    const step = first.steps.find((item) => item.nodeId === id)
    assert.ok(step)
    assert.ok(step.output)
    assert.doesNotMatch(step.output, /SECRET_/)
    assert.ok(!step.output.includes(JSON.stringify(skillBody).slice(1, -1)))
  }
  assert.match(first.steps.find((item) => item.nodeId === 'echo').output, /safe-before/)
  assert.match(first.steps.find((item) => item.nodeId === 'echo').output, /safe-after/)
  const events = await call('follow', { runId: run.id, after: 0 })
  assert.ok(events.events.some((event) => event.nodeId === 'echo' && event.status === 'passed'))
  assert.doesNotMatch(JSON.stringify(events.events), /SECRET_/)
  assert.ok(
    events.events.some((event) => event.nodeId === 'boundary' && event.status === 'passed'),
  )
  const correction = `Fix ${task} / ${prompt} / ${skillBody} / ${JSON.stringify({ task, prompt, skill: skillBody })}`
  const restarted = await call('actions', {
    runId: run.id,
    nodeId: 'echo',
    action: 'restart',
    attempt: 1,
    output: correction,
  })
  assert.equal(restarted.steps.echo.attempts, 2)
  const restartedDone = await waitRun(api, run.id)
  assert.equal(restartedDone.status, 'passed')
  const followedRestart = await call('follow', { runId: run.id, after: first.cursor })
  const pending = followedRestart.events.find(
    (event) => event.nodeId === 'echo' && event.status === 'pending',
  )
  assert.ok(pending)
  assert.ok(pending.correction)
  assert.doesNotMatch(JSON.stringify(followedRestart), /SECRET_/)
  assert.doesNotMatch(pending.correction, /SECRET_/)
  const full = await call('actions', { runId: run.id })
  assert.equal(
    full.events.find((event) => event.nodeId === 'echo' && event.restarted).correction,
    correction,
  )
})

test('MCP follow redacts downstream note echoes and ignores whitespace-only or marker prompts', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-note-echo-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
if (request.node.id === 'echo') {
  const note = request.inputs.context
  console.log([
    'safe-before',
    'literal: ' + note,
    'json: ' + JSON.stringify(note),
    'safe-after',
  ].join('\\n'))
} else if (request.node.id === 'marker') {
  console.log(request.task + ' safe-after')
} else {
  console.log('plain evidence with spaces')
}
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call } = await connectMcp(t, url)
  const graph = await call('create', {
    name: 'Note echo',
    nodes: [
      {
        id: 'context',
        label: 'Context',
        kind: 'note',
        model: '',
        prompt: 'SECRET_NOTE_HEADER "quoted"\nSECRET_NOTE_BODY\n',
        x: 0,
        y: 0,
      },
      {
        id: 'echo',
        label: 'Echo',
        kind: 'agent',
        model: 'local',
        prompt: 'Echo context',
        x: 0,
        y: 100,
        skills: { mode: 'off' },
      },
      {
        id: 'marker',
        label: 'Marker',
        kind: 'agent',
        model: 'local',
        prompt: 'redacted',
        x: 100,
        y: 0,
        skills: { mode: 'off' },
      },
      {
        id: 'spaces',
        label: 'Spaces',
        kind: 'agent',
        model: 'local',
        prompt: ' ',
        x: 200,
        y: 0,
        skills: { mode: 'off' },
      },
    ],
    edges: [{ id: 'e1', source: 'context', target: 'echo', label: '' }],
  })
  const run = await call('execute', {
    id: graph.id,
    task: 'SECRET_TASK',
    project: 'demo',
  })
  const done = await waitRun(api, run.id)
  assert.equal(done.status, 'passed')
  assert.ok(done.steps.echo.output.includes('SECRET_NOTE_HEADER "quoted"'))
  assert.ok(done.steps.echo.output.includes('SECRET_NOTE_BODY'))
  const followed = await call('follow', { runId: run.id, after: 0 })
  const payload = JSON.stringify(followed)
  assert.doesNotMatch(payload, /SECRET_TASK|SECRET_NOTE_HEADER|SECRET_NOTE_BODY/)
  const echo = followed.steps.find((item) => item.nodeId === 'echo')
  assert.ok(echo.output.includes('safe-before'))
  assert.ok(echo.output.includes('safe-after'))
  const marker = followed.steps.find((item) => item.nodeId === 'marker')
  assert.equal(marker.output, '[redacted] safe-after')
  const spaces = followed.steps.find((item) => item.nodeId === 'spaces')
  assert.equal(spaces.output, 'plain evidence with spaces')
})

test('MCP follow suppresses note prompts in steps and events', async (t) => {
  const { api, url } = await serve(t)
  const { call } = await connectMcp(t, url)
  const graph = await api(
    'graphs',
    {
      name: 'Note follow',
      nodes: [
        {
          id: 'note',
          label: 'Context',
          kind: 'note',
          model: '',
          prompt: 'SECRET_NOTE_PROMPT context body',
          x: 0,
          y: 0,
        },
      ],
      edges: [],
    },
    201,
  )
  const run = await api(`graphs/${graph.id}/runs`, { task: 'Read note' }, 201)
  assert.equal(run.status, 'passed')
  const first = await call('follow', { runId: run.id })
  assert.equal(first.status, 'passed')
  const step = first.steps.find((item) => item.nodeId === 'note')
  assert.ok(step)
  assert.equal(step.kind, 'note')
  assert.ok(!('output' in step))
  const next = await call('follow', { runId: run.id, after: 0 })
  const event = next.events.find((item) => item.nodeId === 'note' && item.status === 'passed')
  assert.ok(event)
  assert.ok(!('output' in event))
  const payload = JSON.stringify({ first, next })
  assert.doesNotMatch(payload, /SECRET_NOTE_PROMPT/)
})

test('MCP follow omits prompt-derived evidence from built-in contains checks', async (t) => {
  const { api, url } = await serve(t)
  const { call } = await connectMcp(t, url)
  for (const [name, needle, task, status] of [
    ['pass', 'SECRET_PASS_NEEDLE', 'task includes SECRET_PASS_NEEDLE', 'passed'],
    ['fail', 'SECRET_FAIL_NEEDLE', 'task includes nothing required', 'failed'],
  ]) {
    const graph = await api(
      'graphs',
      {
        name: `Builtin ${name}`,
        nodes: [
          {
            id: 'check',
            label: 'Check',
            kind: 'test',
            model: '',
            prompt: `contains: ${needle}`,
            x: 0,
            y: 0,
          },
        ],
        edges: [],
      },
      201,
    )
    const run = await api(`graphs/${graph.id}/runs`, { task }, 201)
    assert.equal(run.status, status)
    assert.equal(
      run.steps.check.output,
      status === 'passed'
        ? `Found "${needle}"`
        : `Missing required text: ${needle}`,
    )
    const first = await call('follow', { runId: run.id })
    const step = first.steps.find((item) => item.nodeId === 'check')
    assert.ok(step)
    assert.equal(step.status, status)
    assert.ok(!('output' in step))
    const next = await call('follow', { runId: run.id, after: 0 })
    const event = next.events.find((item) => item.nodeId === 'check' && item.status === status)
    assert.ok(event)
    assert.ok(!('output' in event))
    assert.doesNotMatch(JSON.stringify({ first, next }), new RegExp(needle))
  }
})

test('MCP follow keeps safe built-in nonempty check evidence in steps and events', async (t) => {
  const { api, url } = await serve(t)
  const { call } = await connectMcp(t, url)
  const graph = await api(
    'graphs',
    {
      name: 'Builtin nonempty',
      nodes: [
        {
          id: 'check',
          label: 'Check',
          kind: 'test',
          model: '',
          prompt: 'nonempty',
          x: 0,
          y: 0,
        },
      ],
      edges: [],
    },
    201,
  )
  const run = await api(`graphs/${graph.id}/runs`, { task: 'Verify input' }, 201)
  assert.equal(run.status, 'passed')
  assert.equal(run.steps.check.output, 'Checked 1 non-empty input(s)')
  assert.equal(run.steps.check.output.length, 28)
  const first = await call('follow', { runId: run.id })
  const step = first.steps.find((item) => item.nodeId === 'check')
  assert.ok(step)
  assert.equal(step.status, 'passed')
  assert.equal(step.output, 'Checked 1 non-empty input(s)')
  const next = await call('follow', { runId: run.id, after: 0 })
  const event = next.events.find((item) => item.nodeId === 'check' && item.status === 'passed')
  assert.ok(event)
  assert.equal(event.output, 'Checked 1 non-empty input(s)')
})

test('MCP follow ignores contains prefix operands on notes while redacting full prompts', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-note-contains-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
console.log('fix src/foo.js and src/bar.js | ' + request.inputs.context)
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call } = await connectMcp(t, url)
  const graph = await call('create', {
    name: 'Note contains',
    nodes: [
      {
        id: 'context',
        label: 'Context',
        kind: 'note',
        model: '',
        prompt: 'contains: src/',
        x: 0,
        y: 0,
      },
      {
        id: 'echo',
        label: 'Echo',
        kind: 'agent',
        model: 'local',
        prompt: 'Fix paths',
        x: 0,
        y: 100,
        skills: { mode: 'off' },
      },
    ],
    edges: [{ id: 'e1', source: 'context', target: 'echo', label: '' }],
  })
  const run = await call('execute', {
    id: graph.id,
    task: 'Fix paths',
    project: 'demo',
  })
  const done = await waitRun(api, run.id)
  assert.equal(done.status, 'passed')
  assert.equal(done.steps.echo.output, 'fix src/foo.js and src/bar.js | contains: src/')
  const first = await call('follow', { runId: run.id })
  const step = first.steps.find((item) => item.nodeId === 'echo')
  assert.ok(step)
  assert.equal(step.output, 'fix src/foo.js and src/bar.js | [redacted]')
  const next = await call('follow', { runId: run.id, after: 0 })
  const event = next.events.find((item) => item.nodeId === 'echo' && item.status === 'passed')
  assert.ok(event)
  assert.equal(event.output, 'fix src/foo.js and src/bar.js | [redacted]')
  assert.doesNotMatch(JSON.stringify({ first, next }), /contains: src\//)
})

test('built-in check output chains keep exact match evidence and do not match generic wording', async (t) => {
  const { api } = await serve(t)
  const chain = async (name, secondPrompt) => {
    const graph = await api(
      'graphs',
      {
        name,
        nodes: [
          {
            id: 'first',
            label: 'First',
            kind: 'test',
            model: '',
            prompt: 'contains: GOOD_TOKEN',
            x: 0,
            y: 0,
          },
          {
            id: 'second',
            label: 'Second',
            kind: 'test',
            model: '',
            prompt: secondPrompt,
            x: 0,
            y: 0,
          },
        ],
        edges: [{ id: 'e1', source: 'first', target: 'second', label: '' }],
      },
      201,
    )
    return api(`graphs/${graph.id}/runs`, { task: 'GOOD_TOKEN' }, 201)
  }
  const sameLiteral = await chain('Same literal', 'contains: GOOD_TOKEN')
  assert.equal(sameLiteral.steps.first.status, 'passed')
  assert.equal(sameLiteral.steps.first.output, 'Found "GOOD_TOKEN"')
  assert.equal(sameLiteral.steps.second.status, 'passed')
  assert.equal(sameLiteral.status, 'passed')
  const generic = await chain('Generic wording', 'contains: Found required text')
  assert.equal(generic.steps.first.output, 'Found "GOOD_TOKEN"')
  assert.equal(generic.steps.second.status, 'failed')
  assert.equal(generic.status, 'failed')
})

test('MCP follow redacts downstream echoes of built-in contains operands', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-contains-echo-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
console.log('echo: ' + request.inputs.check)
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call } = await connectMcp(t, url)
  const graph = await call('create', {
    name: 'Contains echo',
    nodes: [
      {
        id: 'check',
        label: 'Check',
        kind: 'test',
        model: '',
        prompt: 'contains:   SECRET_CONTAINS_NEEDLE   ',
        x: 0,
        y: 0,
      },
      {
        id: 'echo',
        label: 'Echo',
        kind: 'agent',
        model: 'local',
        prompt: 'Echo the check result',
        x: 0,
        y: 100,
        skills: { mode: 'off' },
      },
    ],
    edges: [{ id: 'e1', source: 'check', target: 'echo', label: '' }],
  })
  const run = await call('execute', {
    id: graph.id,
    task: 'Verify SECRET_CONTAINS_NEEDLE in the task',
    project: 'demo',
  })
  const done = await waitRun(api, run.id)
  assert.equal(done.status, 'passed')
  assert.equal(done.steps.echo.output, 'echo: Found "SECRET_CONTAINS_NEEDLE"')
  const first = await call('follow', { runId: run.id })
  assert.doesNotMatch(JSON.stringify(first), /SECRET_CONTAINS_NEEDLE/)
  const step = first.steps.find((item) => item.nodeId === 'echo')
  assert.equal(step.output, 'echo: Found "[redacted]"')
  const events = await call('follow', { runId: run.id, after: 0 })
  assert.doesNotMatch(JSON.stringify(events), /SECRET_CONTAINS_NEEDLE/)
  assert.equal(
    events.events.find((event) => event.nodeId === 'echo' && event.status === 'passed').output,
    'echo: Found "[redacted]"',
  )
})

test('MCP follow merges overlapping redaction ranges and keeps trailing evidence', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-overlap-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
if (request.node.id === 'big') console.log('z'.repeat(65500) + ' trailing-verdict')
else console.log('-'.repeat(80) + ' trailing-verdict')
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call } = await connectMcp(t, url)
  const nodes = [
    {
      id: 'separator',
      label: 'Separator',
      kind: 'note',
      model: '',
      prompt: '---',
      x: 0,
      y: 0,
    },
    {
      id: 'separator-echo',
      label: 'Separator echo',
      kind: 'agent',
      model: 'local',
      prompt: 'Echo separator',
      x: 0,
      y: 100,
      skills: { mode: 'off' },
    },
    {
      id: 'big',
      label: 'Big echo',
      kind: 'agent',
      model: 'local',
      prompt: 'Echo patterns',
      x: 400,
      y: 0,
      skills: { mode: 'off' },
    },
  ]
  for (let size = 1; size <= 16; size++)
    nodes.push({
      id: `pattern-${size}`,
      label: `Pattern ${size}`,
      kind: 'note',
      model: '',
      prompt: 'z'.repeat(size),
      x: 200,
      y: size * 20,
    })
  const graph = await call('create', { name: 'Overlap', nodes, edges: [] })
  const run = await call('execute', { id: graph.id, task: 'fixture', project: 'demo' })
  const done = await waitRun(api, run.id)
  assert.equal(done.status, 'passed')
  const first = await call('follow', { runId: run.id })
  for (const id of ['separator-echo', 'big']) {
    const step = first.steps.find((item) => item.nodeId === id)
    assert.equal(step.output, '[redacted] trailing-verdict')
  }
  const events = await call('follow', { runId: run.id, after: 0 })
  for (const id of ['separator-echo', 'big']) {
    const event = events.events.find((item) => item.nodeId === id && item.status === 'passed')
    assert.equal(event.output, '[redacted] trailing-verdict')
  }
})

test('MCP follow caps redaction work and fails closed on long repeated patterns', async (t) => {
  const { api, url } = await serve(t)
  const { call } = await connectMcp(t, url)
  const pattern = 'x'.repeat(65536)
  const graph = await api(
    'graphs',
    {
      name: 'Long overlap',
      nodes: [
        {
          id: 'manual',
          label: 'Manual',
          kind: 'test',
          model: '',
          prompt: pattern,
          x: 0,
          y: 0,
        },
      ],
      edges: [],
    },
    201,
  )
  const run = await api(`graphs/${graph.id}/runs`, { task: 'Long overlap' }, 201)
  assert.equal(run.status, 'waiting')
  const longOutput = 'x'.repeat(1000000 - 18) + ' trailing-evidence'
  const passed = await api(`runs/${run.id}`, {
    action: 'pass',
    nodeId: 'manual',
    attempt: 1,
    output: longOutput,
  })
  assert.equal(passed.status, 'passed')
  assert.equal(passed.steps.manual.output, longOutput)
  const started = Date.now()
  const followed = await call('follow', { runId: run.id, after: 0, waitMs: 0 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 5000, `follow took ${elapsed} ms`)
  assert.equal(followed.status, 'passed')
  assert.equal(followed.steps.find((step) => step.nodeId === 'manual').output, '[redacted]')
  assert.equal(
    followed.events.find((event) => event.nodeId === 'manual' && event.status === 'passed')
      .output,
    '[redacted]',
  )
  assert.ok(!JSON.stringify(followed).includes(pattern))
  assert.ok(!JSON.stringify(followed).includes('trailing-evidence'))
})

test('MCP follow returns waiting snapshots immediately and keeps actions reads compatible', async (t) => {
  const { api, url } = await serve(t)
  const { call } = await connectMcp(t, url)
  const graph = await api('graphs', draft, 201)
  const run = await api(`graphs/${graph.id}/runs`, { task: 'Review' }, 201)
  const firstAt = Date.now()
  const first = await call('follow', { runId: run.id, waitMs: 5000 })
  assert.ok(Date.now() - firstAt < 1000)
  assert.equal(first.status, 'waiting')
  assert.equal(first.cursor, run.events.length)
  assert.equal(first.timedOut, false)
  assert.deepEqual(first.waiting, [
    { nodeId: 'check', kind: 'approval', status: 'waiting', attempts: 1 },
  ])
  const againAt = Date.now()
  const again = await call('follow', {
    runId: run.id,
    after: first.cursor,
    waitMs: 5000,
  })
  assert.ok(Date.now() - againAt < 1000)
  assert.equal(again.cursor, first.cursor)
  assert.equal(again.timedOut, false)
  assert.deepEqual(again.events, [])
  assert.deepEqual(await call('actions', { runId: run.id }), run)
})

test('MCP restart feedback reaches the same agent from its latest snapshot and rejects stale attempts', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-feedback-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const root = join(work, 'project')
  git(work, 'init', '-b', 'main', root)
  writeFileSync(join(root, 'tracked'), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const log = join(work, 'requests.jsonl')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
const tracked = fs.readFileSync('tracked', 'utf8')
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  attempt: request.attempt,
  correction: request.correction ?? null,
  task: request.task,
  tracked,
}) + '\\n')
if (request.correction) fs.writeFileSync('tracked', 'corrected\\n')
else fs.writeFileSync('tracked', 'first\\n')
console.log(request.correction ? 'fixed with feedback' : 'initial result')
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_PROJECTS: JSON.stringify({ demo: root }),
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const { api, url } = await serve(t, join(work, 'state'))
  const { call, denied } = await connectMcp(t, url)
  const graph = await api(
    'graphs',
    {
      name: 'Feedback',
      nodes: [
        {
          id: 'work',
          label: 'Work',
          kind: 'agent',
          model: 'local',
          prompt: 'Edit tracked',
          x: 0,
          y: 0,
        },
      ],
      edges: [],
    },
    201,
  )
  const started = await api(
    `graphs/${graph.id}/runs`,
    { task: 'Original task SECRET', project: 'demo' },
    201,
  )
  const first = await waitRun(api, started.id)
  const requests = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  assert.equal(requests().length, 1)
  assert.equal(requests()[0].attempt, 1)
  assert.equal(requests()[0].correction, null)
  assert.equal(requests()[0].tracked, 'original\n')
  const branch1 = (await api(`runs/${started.id}/steps/work/1`)).branch
  assert.match(branch1, /^nstack\/[a-f0-9]{24}$/)
  const before = await call('actions', { runId: started.id })
  await denied(
    'actions',
    {
      runId: started.id,
      nodeId: 'work',
      action: 'restart',
      attempt: 2,
      output: 'stale higher attempt',
    },
    /attempt changed/,
  )
  assert.deepEqual(await call('actions', { runId: started.id }), before)
  const restarted = await call('actions', {
    runId: started.id,
    nodeId: 'work',
    action: 'restart',
    attempt: 1,
    output: 'Fix the value: use corrected and verify tracked',
  })
  assert.equal(restarted.steps.work.attempts, 2)
  const done = await waitRun(api, started.id)
  assert.equal(done.task, 'Original task SECRET')
  assert.equal(done.graph.version, graph.version)
  assert.equal(done.steps.work.status, 'passed')
  assert.equal(done.steps.work.attempts, 2)
  assert.equal(done.steps.work.output, 'fixed with feedback')
  assert.equal(first.steps.work.status, 'passed')
  assert.equal(requests().length, 2)
  assert.equal(requests()[1].attempt, 2)
  assert.equal(requests()[1].correction, 'Fix the value: use corrected and verify tracked')
  assert.equal(requests()[1].task, 'Original task SECRET')
  assert.equal(requests()[1].tracked, 'first\n')
  const branch2 = (await api(`runs/${started.id}/steps/work/2`)).branch
  assert.match(branch2, /^nstack\/[a-f0-9]{24}$/)
  assert.notEqual(branch2, branch1)
  const followed = await call('follow', { runId: started.id, after: 0 })
  assert.deepEqual(followed.branches, [
    { nodeId: 'work', attempt: 1, branch: branch1 },
    { nodeId: 'work', attempt: 2, branch: branch2 },
  ])
  assert.ok(
    followed.events.some(
      (event) =>
        event.nodeId === 'work' &&
        event.status === 'pending' &&
        event.correction === 'Fix the value: use corrected and verify tracked',
    ),
  )
  await denied(
    'actions',
    {
      runId: started.id,
      nodeId: 'work',
      action: 'restart',
      attempt: 1,
      output: 'late stale supervisor',
    },
    /attempt changed/,
  )
  assert.deepEqual(await call('actions', { runId: started.id }), done)
})

test('MCP retry rejects a stale explicit attempt and accepts the current one', async (t) => {
  const { api, url } = await serve(t)
  const { call, denied } = await connectMcp(t, url)
  const graph = await api(
    'graphs',
    {
      name: 'Retry stale',
      nodes: [
        {
          id: 'check',
          label: 'Check',
          kind: 'test',
          model: '',
          prompt: 'contains: impossible',
          x: 0,
          y: 0,
        },
      ],
      edges: [],
    },
    201,
  )
  const run = await api(`graphs/${graph.id}/runs`, { task: 'Check' }, 201)
  assert.equal(run.status, 'failed')
  assert.equal(run.steps.check.attempts, 1)
  await denied(
    'actions',
    { runId: run.id, nodeId: 'check', action: 'retry', attempt: 2 },
    /attempt changed/,
  )
  assert.deepEqual(await api(`runs/${run.id}`), run)
  const retried = await call('actions', {
    runId: run.id,
    nodeId: 'check',
    action: 'retry',
    attempt: 1,
  })
  assert.equal(retried.steps.check.attempts, 2)
  assert.equal(retried.steps.check.status, 'failed')
})

test('MCP follow detects an ownerless interrupted running worker without resuming it', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'graphs-interrupted-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const started = join(work, 'started')
  const worker = join(work, 'worker')
  writeFileSync(
    worker,
    `#!${process.execPath}
const fs = require('node:fs')
fs.readFileSync(0, 'utf8')
fs.writeFileSync(${JSON.stringify(started)}, '1')
setInterval(() => {}, 1000)
`,
    { mode: 0o700 },
  )
  restoreEnv(t, {
    NSTACK_GRAPH_WORKERS: JSON.stringify({ local: worker }),
    NSTACK_REX: undefined,
    NSTACK_STEP_CWD: undefined,
    NSTACK_WORKSPACE_ROOT: undefined,
    NSTACK_WORKSPACE: undefined,
  })
  const dir = join(work, 'state')
  const first = createApp(dir)
  const server1 = first.listen(0, '127.0.0.1')
  await once(server1, 'listening')
  let closed1 = false
  t.after(() => {
    if (closed1) return
    server1.close()
    first.locals.close()
  })
  const url1 = `http://127.0.0.1:${server1.address().port}`
  async function post(path, body, expected = 200) {
    const response = await fetch(`${url1}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url1 },
      body: JSON.stringify(body),
    })
    const value = await response.json()
    assert.equal(response.status, expected, JSON.stringify(value))
    return value
  }
  const graph = await post(
    'graphs',
    {
      name: 'Interrupted',
      nodes: [
        {
          id: 'work',
          label: 'Work',
          kind: 'agent',
          model: 'local',
          prompt: 'Block',
          x: 0,
          y: 0,
        },
      ],
      edges: [],
    },
    201,
  )
  const run = await post(`graphs/${graph.id}/runs`, { task: 'Wait' }, 201)
  assert.equal(run.status, 'running')
  await waitFor(() => existsSync(started), 'Worker did not start')
  const cursor = run.events.length
  await new Promise((resolve) => server1.close(resolve))
  first.locals.close()
  closed1 = true
  const second = createApp(dir)
  const server2 = second.listen(0, '127.0.0.1')
  await once(server2, 'listening')
  t.after(async () => {
    await new Promise((resolve) => server2.close(resolve))
    second.locals.close()
  })
  const url2 = `http://127.0.0.1:${server2.address().port}`
  const { call } = await connectMcp(t, url2)
  const at = Date.now()
  const result = await call('follow', { runId: run.id, after: cursor, waitMs: 5000 })
  assert.ok(Date.now() - at < 1000)
  assert.equal(result.interrupted, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.status, 'running')
  assert.deepEqual(result.active, [
    { nodeId: 'work', kind: 'agent', status: 'running', attempts: 1 },
  ])
  assert.deepEqual(result.events, [])
  const current = await call('actions', { runId: run.id })
  assert.equal(current.status, 'running')
  assert.equal(current.steps.work.status, 'running')
  assert.equal(current.steps.work.attempts, 1)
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
