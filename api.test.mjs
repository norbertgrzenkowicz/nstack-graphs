import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApp } from './server.mjs'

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
  assert.deepEqual(first, { ...draft, id: first.id, version: 1 })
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
    'create',
    'execute',
    'graph_execute',
    'history',
    'list',
    'patch',
    'projects',
    'query',
    'read',
    'render',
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
