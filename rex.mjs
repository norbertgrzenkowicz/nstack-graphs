import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url))
const label = (text = '') =>
  text
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .replace(/^-+/, '')
    .slice(0, 55)
async function rex(...args) {
  const { stdout } = await exec('rex', args, { timeout: 10000, maxBuffer: 4 * 1024 * 1024 })
  return stdout
}
async function json(...args) {
  return JSON.parse(await rex(...args, '--json'))
}
const target = (pane) => ['-s', pane.sessionId, '-b', pane.blockId]

async function open(session, previous, run, request, cwd, socket) {
  const { node, attempt } = request
  const title = `${label(run.graph.name) || 'Graph'} · Run #${run.runNumber}`
  const name = `${label(node.label) || node.kind} · ${label(node.model)} #${attempt}`
  const command = [
    '--keep-open',
    '--shell=none',
    '--json',
    '-c',
    cwd || process.cwd(),
    '--',
    process.execPath,
    runner,
    socket,
  ]
  const { sessions } = await json('ls')
  const sessionId = sessions.find((s) => s.label === session)?.session_id
  let pane
  if (!sessionId) {
    const made = JSON.parse(await rex('new', session, '--window', title, ...command))
    const first = made.initial_windows[0]
    pane = { sessionId: made.session_id, windowId: first.window_id, blockId: first.block_ids[0] }
  } else {
    const windows = previous.length ? (await json('session', 'inspect', sessionId)).windows ?? [] : []
    const tab = windows.find((w) =>
      previous.some((p) => p.sessionId === sessionId && p.windowId === w.window_id),
    )
    const blocks =
      tab?.layers
        .flatMap((l) => l.blocks)
        .filter((b) => previous.some((p) => p.blockId === b.block_id)) || []
    if (blocks.length) {
      const n = blocks.length
      const anchor = blocks[n - 2 ** Math.floor(Math.log2(n))]
      const direction = Math.floor(Math.log2(n)) % 2 ? 'below' : 'right'
      const split = JSON.parse(
        await rex(
          'split',
          '-s',
          sessionId,
          '-b',
          anchor.block_id,
          `--split=${direction}`,
          '--focus=false',
          '--label',
          name,
          ...command,
        ),
      )
      return { sessionId, windowId: tab.window_id, blockId: split.block_ids[0] }
    }
    const made = JSON.parse(
      await rex('window', 'new', '-s', sessionId, title, '--focus=false', ...command),
    )
    pane = { sessionId, windowId: made.window_id, blockId: made.block_ids[0] }
  }
  await rex('block', 'rename', '-s', pane.sessionId, pane.blockId, name).catch(() => {})
  return pane
}

async function capture(pane) {
  const [vt, size] = await Promise.all([
    rex('capture', ...target(pane), '--trim', '--format=vt'),
    rex('block', 'call', ...target(pane), 'size').then(JSON.parse),
  ])
  return { vt, cols: size.columns, rows: size.rows }
}

async function clients() {
  const result = await json('client', 'ls')
  return result.clients
    .filter((c) => c.info?.kind === 'app' && c.connection_state === 'connected')
    .map((c) => ({ id: c.client_id, name: c.info.label || c.info.platform || 'Rex' }))
}

export async function focusPane(pane, clientId) {
  if (!(await clients()).some((c) => c.id === clientId)) throw Error('Choose a connected Rex app')
  await rex('block', 'focus', '-s', pane.sessionId, pane.blockId)
  await rex(
    '-C',
    clientId,
    'do',
    'session.select',
    `session_id=${pane.sessionId}`,
    `window_id=${pane.windowId}`,
  )
}

let layout = Promise.resolve()
export function launch(session, run, request, route, workspace, recordings, complete) {
  const save = (update) => recordings.save(request, update)
  const dir = mkdtempSync(join(tmpdir(), 'graphs-'))
  const socket = join(dir, 'runner')
  let channel,
    pane,
    done = false,
    usage,
    transcript = ''
  const server = createServer()
  const timer = setTimeout(() => finish(['failed', 'Rex runner did not connect']), 30000)
  function cleanup() {
    clearTimeout(timer)
    server.close()
    channel?.destroy()
    rmSync(dir, { recursive: true, force: true })
    if (pane) {
      layout = layout
        .then(() => recordings.closePane(run.id, pane))
        .catch((error) => console.warn('Rex cleanup skipped', error.message))
    }
  }
  async function finish(result) {
    if (done) return
    clearTimeout(timer)
    if (pane) {
      const frame = await capture(pane).catch(() => ({ vt: transcript || result[1] }))
      if (done) return
      try {
        save(frame)
      } catch {
        result = ['failed', 'Could not save terminal capture']
      }
    }
    done = true
    cleanup()
    complete(result, usage)
  }
  function begin() {
    if (!channel || !pane || done) return
    clearTimeout(timer)
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.startsWith('NSTACK_') || key === 'PATH'),
    )
    channel.write(JSON.stringify({ request, route, workspace, env }) + '\n')
  }
  server.on('connection', (conn) => {
    if (done || channel) return conn.destroy()
    channel = conn
    let result
    const lines = createInterface({ input: conn })
    lines.on('error', () => conn.destroy())
    lines.on('line', (line) => {
      try {
        const message = JSON.parse(line)
        if (typeof message === 'string') transcript += message
        else if (
          message &&
          typeof message === 'object' &&
          !Array.isArray(message) &&
          message.usage &&
          typeof message.usage === 'object' &&
          !Array.isArray(message.usage)
        )
          usage = message.usage
        else if (
          Array.isArray(message) &&
          [2, 3].includes(message.length) &&
          ['passed', 'failed', 'unavailable'].includes(message[0]) &&
          typeof message[1] === 'string' &&
          (message.length === 2 || message[2] === 'rejected')
        )
          result = message
        else conn.destroy()
      } catch {
        conn.destroy()
      }
    })
    conn.on('error', () => {})
    conn.on('close', () => {
      if (done) return
      finish(result || ['failed', 'Rex pane closed before returning a result'])
    })
    begin()
  })
  server.on('error', (err) => finish(['failed', err.message]))
  server.listen(socket, () => {
    layout = layout
      .then(async () => {
        if (done) return
        pane = await open(session, recordings.previous(run.id), run, request, workspace.cwd, socket)
        if (done) {
          await rex('block', 'close', '-s', pane.sessionId, pane.blockId).catch(() => {})
          return
        }
        save({ pane })
        begin()
      })
      .catch((err) => finish(['failed', `Could not start Rex: ${err.message}`]))
  })
  return () => {
    done = true
    cleanup()
    if (transcript) save({ vt: transcript + '\nInterrupted\n' })
  }
}

export function createRecordings(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS recordings (
    runId TEXT, nodeId TEXT, attempt INTEGER, pane TEXT, vt TEXT, cols INTEGER, rows INTEGER,
    diff TEXT, branch TEXT, PRIMARY KEY(runId,nodeId,attempt))`)
  const read = db.prepare('SELECT * FROM recordings WHERE runId=? AND nodeId=? AND attempt=?')
  const panes = db.prepare(
    'SELECT pane FROM recordings WHERE runId=? AND pane IS NOT NULL ORDER BY rowid DESC',
  )
  const branchRows = db.prepare(
    "SELECT nodeId, attempt, branch FROM recordings WHERE runId=? AND branch != '' ORDER BY nodeId, attempt",
  )
  const put = db.prepare(`INSERT OR REPLACE INTO recordings VALUES (?,?,?,?,?,?,?,?,?)`)
  const forget = db.prepare('UPDATE recordings SET pane=NULL WHERE runId=? AND pane=?')
  function save(request, update) {
    const key = [request.runId, request.node.id, request.attempt]
    const prior = read.get(...key)
    const { vt = '', cols = 100, rows = 30, diff = '', branch = '' } = { ...prior, ...update }
    put.run(
      ...key,
      update.pane ? JSON.stringify(update.pane) : (prior?.pane ?? null),
      vt,
      cols,
      rows,
      diff,
      branch,
    )
  }
  function previous(id) {
    return panes.all(id).map((row) => JSON.parse(row.pane))
  }
  async function get(run, nodeId, attempt) {
    const record = read.get(run.id, nodeId, attempt)
    const step = run.steps[nodeId]
    const live = step?.attempts === attempt && step.status === 'running'
    const view = { live, vt: '', diff: '', cols: 100, rows: 30, clients: [], available: false }
    if (!record) return view
    const { vt, cols, rows, diff, branch } = record
    Object.assign(view, { vt, cols, rows, diff, branch, available: Boolean(vt || branch) })
    if (live && record.pane) {
      const pane = JSON.parse(record.pane)
      try {
        Object.assign(view, await capture(pane))
        view.clients = await clients().catch(() => [])
        view.pane = pane
        view.available = true
      } catch (error) {
        console.warn('Live capture unavailable', error.message)
      }
    }
    return view
  }
  async function closePane(id, pane, exitedOnly = false) {
    try {
      if (exitedOnly) {
        const state = await rex('block', 'call', ...target(pane), 'process').then(JSON.parse)
        if (!state.last_exit || state.pid) return
      }
      await rex('block', 'close', '-s', pane.sessionId, pane.blockId)
    } catch (error) {
      if (!/not found/i.test(error.stderr)) throw error
    }
    if (db.isOpen) forget.run(id, JSON.stringify(pane))
  }
  function retireExited() {
    const stale = db.prepare(`SELECT runId, pane FROM recordings JOIN runs ON runs.id = runId
      WHERE pane IS NOT NULL AND owner IS NULL`).all()
    for (const { runId, pane } of stale) {
      layout = layout
        .then(() => closePane(runId, JSON.parse(pane), true))
        .catch((error) => console.warn('Rex cleanup skipped', error.message))
    }
    return layout
  }
  const listBranches = (runId) =>
    branchRows.all(runId).map(({ nodeId, attempt, branch }) => ({ nodeId, attempt, branch }))
  return { save, previous, get, closePane, retireExited, listBranches }
}
