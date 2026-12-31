import { execute } from './runner.mjs'
import { createRecordings, launch } from './rex.mjs'
import { createWorkspaces } from './workspaces.mjs'
import { createModels, modelWorker } from './models.mjs'
import { builtinTest, createSkills } from './skills.mjs'
import { attemptRoute, external, replay } from './harness.mjs'
import { sanitizeAttemptUsage } from './usage.mjs'
import { claimUsageCheckpoint } from './usage-checkpoint.mjs'
export { replay }
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

const kinds = new Set(['agent', 'approval', 'review', 'test', 'note'])
const terminalStatuses = new Set(['passed', 'failed', 'cancelled'])
const evidenceLimit = 500
const text = (value) => typeof value === 'string' && value.trim().length > 0
const evidence = (value) =>
  typeof value === 'string' && value.length > evidenceLimit
    ? `${value.slice(0, evidenceLimit - 1)}…`
    : typeof value === 'string'
      ? value
      : ''
function privateVariants(value, add) {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (!trimmed) return
  for (const candidate of new Set([value, trimmed])) {
    add(candidate)
    const escaped = JSON.stringify(candidate).slice(1, -1)
    if (escaped && escaped !== candidate) add(escaped)
  }
}
function followSecrets(run, skills) {
  const values = new Set()
  const add = (value) => values.add(value)
  privateVariants(run.task, add)
  for (const node of run.graph.nodes) {
    privateVariants(node.prompt, add)
    if (containsCheck(node)) privateVariants(node.prompt.trim().slice(9).trim(), add)
  }
  for (const plan of Object.values(run.skillPlan ?? {})) {
    if (!plan?.items?.length) continue
    let instructions
    try {
      instructions = skills.instructions(plan)
    } catch {
      return null
    }
    for (const { body } of instructions) privateVariants(body, add)
  }
  return [...values].sort((a, b) => b.length - a.length)
}
const redactionBudget = 64 * 1024 * 1024
const redactEvidence = (value, secrets, charge) => {
  if (typeof value !== 'string') return ''
  if (!value.length) return ''
  let ends
  let found = false
  for (const secret of secrets) {
    if (!secret || secret.length > value.length) continue
    if (!charge(value.length)) return '[redacted]'
    if (!ends) ends = new Uint32Array(value.length)
    for (let from = 0; ;) {
      const at = value.indexOf(secret, from)
      if (at === -1) break
      if (!charge(secret.length)) return '[redacted]'
      found = true
      const end = at + secret.length
      if (end > ends[at]) ends[at] = end
      from = at + 1
    }
  }
  if (!found) return evidence(value)
  let redacted = ''
  const push = (chunk) => {
    if (redacted.length <= evidenceLimit) redacted += chunk
  }
  let cursor = 0
  let start = -1
  let end = 0
  const flush = () => {
    push(value.slice(cursor, start))
    push('[redacted]')
    cursor = end
  }
  for (let index = 0; index < value.length; index++) {
    const matchEnd = ends[index]
    if (!matchEnd) continue
    if (start !== -1 && index <= end) {
      if (matchEnd > end) end = matchEnd
      continue
    }
    if (start !== -1) flush()
    if (redacted.length > evidenceLimit) return evidence(redacted)
    start = index
    end = matchEnd
  }
  if (start !== -1) flush()
  push(value.slice(cursor))
  return evidence(redacted)
}
const now = () => new Date().toISOString()
const isModelNode = (node) =>
  Boolean(
    node?.harness &&
      node.harness !== 'grokbot' &&
      !['note', 'approval'].includes(node.kind),
  )
const containsCheck = (node) =>
  builtinTest(node) && Boolean(node.prompt?.trim().startsWith('contains:'))
const promptDerivedEvidence = (node) => node?.kind === 'note' || containsCheck(node)

function dependencies(graph) {
  if (
    !text(graph?.id) ||
    !Array.isArray(graph.nodes) ||
    !graph.nodes.length ||
    !Array.isArray(graph.edges)
  )
    throw Error('Expected a graph with nodes and edges')
  const parents = new Map()
  const children = new Map()
  const loops = new Map()
  for (const node of graph.nodes) {
    if (!text(node?.id) || parents.has(node.id) || !kinds.has(node.kind))
      throw Error('Each node needs a unique id and a valid kind')
    for (const key of ['prompt', 'model', 'label']) {
      if (node[key] != null && typeof node[key] !== 'string') throw Error(`Invalid ${key}`)
    }
    parents.set(node.id, new Set())
    children.set(node.id, new Set())
  }
  for (const edge of graph.edges) {
    if (!parents.has(edge?.source) || !parents.has(edge?.target))
      throw Error('Unknown edge endpoint')
    if (edge.loop === undefined) {
      parents.get(edge.target).add(edge.source)
      children.get(edge.source).add(edge.target)
    } else {
      if (!Number.isInteger(edge.loop) || edge.loop < 1 || edge.loop > 20)
        throw Error('Loop must be an integer from 1 to 20')
      if (loops.has(edge.source)) throw Error('A step can have only one loop edge')
      loops.set(edge.source, edge)
    }
  }
  const counts = new Map(Array.from(parents, ([id, set]) => [id, set.size]))
  const queue = [...parents.keys()].filter((id) => !counts.get(id))
  for (const id of queue) {
    for (const child of children.get(id)) {
      counts.set(child, counts.get(child) - 1)
      if (!counts.get(child)) queue.push(child)
    }
  }
  if (queue.length !== parents.size) throw Error('Graph contains a cycle')
  if (loops.size) {
    const byId = new Map(graph.nodes.map((node) => [node.id, node]))
    for (const edge of loops.values()) {
      const source = byId.get(edge.source)
      const target = byId.get(edge.target)
      if (!['review', 'test'].includes(source.kind))
        throw Error('A loop edge must start at a review or test step')
      if (target.kind !== 'agent') throw Error('A loop edge must return to an agent step')
      if (source.kind === 'test' && builtinTest(source))
        throw Error('A loop edge needs a review or prose test step')
      const seen = new Set([edge.source])
      const stack = [...parents.get(edge.source)]
      let found = false
      while (stack.length) {
        const id = stack.pop()
        if (id === edge.target) {
          found = true
          break
        }
        if (seen.has(id)) continue
        seen.add(id)
        for (const parent of parents.get(id)) stack.push(parent)
      }
      if (!found) throw Error('A loop edge must point back to an earlier dependency')
    }
  }
  return { parents, children, loops }
}

function change(run, nodeId, status, output = '', start = false, nextBackup = 0, extra = {}) {
  const attempts = nodeId === null ? 0 : run.steps[nodeId].attempts + Number(start)
  const backup = nodeId !== null && (status === 'pending' ? nextBackup : run.steps[nodeId].backup)
  const at = now()
  const step = { status, output, attempts, ...(backup ? { backup } : {}), ...extra }
  run.events.push({ at, nodeId, ...step })
  if (nodeId === null) run.status = status
  else run.steps[nodeId] = step
  run.updatedAt = at
}

function activeCorrection(run, nodeId) {
  for (let i = run.events.length - 1; i >= 0; i--) {
    const event = run.events[i]
    if (event.nodeId !== nodeId) continue
    if (event.correction) return event.correction
    if (event.status === 'passed') return undefined
    if (event.status === 'pending' && !event.backup) return undefined
  }
  return undefined
}

function reviewRounds(run, nodeId) {
  let count = 0
  for (let i = run.events.length - 1; i >= 0; i--) {
    const event = run.events[i]
    if (event.nodeId !== nodeId) continue
    if (event.restarted) break
    if (event.round) count++
  }
  return count
}

function rejectLoop(run, nodeId, output, deps, extra = {}) {
  const edge = deps.loops.get(nodeId)
  if (!edge) return false
  const round = reviewRounds(run, nodeId) + 1
  change(run, nodeId, 'failed', output, false, 0, { round, ...extra })
  return true
}

function scheduleCorrections(run, { loops, children, parents }) {
  const targets = new Set()
  for (const { source, target } of loops.values()) {
    if (run.steps[source].round) targets.add(target)
  }
  if (!targets.size) return false
  const nodes = new Map(run.graph.nodes.map((node) => [node.id, node]))
  let scheduled = false
  nextTarget: for (const target of targets) {
    const affected = new Set([target])
    const findings = []
    for (const id of affected) {
      const step = run.steps[id]
      const node = nodes.get(id)
      if (step.status === 'running' || step.status === 'waiting') continue nextTarget
      if (step.status === 'pending') {
        if ([...parents.get(id)].every((key) => run.steps[key].status === 'passed'))
          continue nextTarget
      } else if (node.kind === 'approval' || external(attemptRoute(node, step))) {
        continue nextTarget
      }
      if (step.status === 'failed') {
        const edge = loops.get(id)
        if (!step.round || edge?.target !== target || step.round >= edge.loop) continue nextTarget
        findings.push([id, step.output])
      }
      for (const child of children.get(id)) affected.add(child)
    }
    if (!findings.length) continue
    const correction = findings.length === 1
      ? findings[0][1]
      : findings.map(([id, output]) => `${id}:\n${output}`).join('\n\n')
    for (const id of affected)
      change(run, id, 'pending', '', false, 0, id === target ? { correction } : {})
    scheduled = true
  }
  return scheduled
}

function check(prompt, { task, inputs }) {
  const values = Object.values(inputs)
  if (!values.length) values.push(task)
  if (prompt?.startsWith('contains:')) {
    const needle = prompt.slice(9).trim()
    return needle && values.some((value) => value.includes(needle))
      ? ['passed', `Found "${needle}"`]
      : ['failed', `Missing required text: ${needle}`]
  }
  return values.every(text)
    ? ['passed', `Checked ${values.length} non-empty input(s)`]
    : ['failed', 'Expected non-empty input from each dependency or the root task']
}

function timeout(value) {
  if (!Number.isInteger(value) || value < 1 || value > 2147483647)
    throw Error('Worker timeout must be a positive integer up to 2147483647 ms')
  return value
}

function processAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

function routes(fallback) {
  const config = JSON.parse(process.env.NSTACK_GRAPH_WORKERS ?? '{}')
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw Error('Invalid NSTACK_GRAPH_WORKERS')
  return new Map(
    Object.entries(config).map(([name, route]) => {
      const path = typeof route === 'string' ? route : route?.path
      if (!text(path) || !isAbsolute(path) || path.includes('\0'))
        throw Error('NSTACK_GRAPH_WORKERS requires absolute executable paths')
      return [name, { path, timeoutMs: timeout(route.timeoutMs ?? fallback) }]
    }),
  )
}

function apply(run, { action, nodeId, output = '', attempt }, deps, recover) {
  const children = deps.children
  if (typeof output !== 'string') throw Error('Output must be text')
  const entries = Object.entries(run.steps)
  const nodes = new Map(run.graph.nodes.map((node) => [node.id, node]))
  if (action === 'resume') {
    if (run.status === 'passed') return
    for (const [id, step] of entries) {
      if (step.status === 'cancelled') {
        const previous = run.events.findLast((e) => e.nodeId === id && e.status !== 'cancelled')
        const correction = activeCorrection(run, id)
        const extra = correction ? { correction } : {}
        if (previous?.status === 'running')
          change(run, id, 'waiting', 'Interrupted. Verify the result before passing or failing.', false, 0, extra)
        else change(run, id, previous?.status ?? 'pending', previous?.output, false, 0, previous?.status === 'pending' || previous?.status === 'waiting' ? extra : {})
      } else if (step.status === 'running') {
        const correction = activeCorrection(run, id)
        const model = isModelNode(nodes.get(id))
        const usage = model ? recover?.(id, step.attempts) : undefined
        change(
          run,
          id,
          'waiting',
          'Interrupted. Verify the result before passing or failing.',
          false,
          0,
          {
            ...(correction ? { correction } : {}),
            ...(model
              ? { modelAttempt: true, ...(usage ? { usage } : { usageMissing: true }) }
              : {}),
          },
        )
      }
    }
    return
  }
  if (run.status === 'cancelled' || (run.status === 'passed' && action !== 'restart'))
    throw Error(`Run is ${run.status}`)
  if (action === 'cancel') {
    for (const [id, step] of entries) {
      if (['pending', 'waiting', 'running'].includes(step.status)) {
        const model = step.status === 'running' && isModelNode(nodes.get(id))
        const usage = model ? recover?.(id, step.attempts) : undefined
        change(
          run,
          id,
          'cancelled',
          output,
          false,
          0,
          model
            ? { modelAttempt: true, ...(usage ? { usage } : { usageMissing: true }) }
            : {},
        )
      }
    }
    change(run, null, 'cancelled', output)
    return
  }
  if (typeof nodeId !== 'string' || !Object.hasOwn(run.steps, nodeId)) throw Error('Unknown node')
  const step = run.steps[nodeId]
  if (['restart', 'retry'].includes(action) && attempt !== undefined && attempt !== step.attempts)
    throw Error('Run attempt changed. Review the current evidence again.')
  if (action === 'restart' && ['passed', 'failed'].includes(step.status)) {
    const correction = text(output) ? output : undefined
    const affected = new Set([nodeId])
    for (const id of affected) {
      for (const child of children.get(id)) affected.add(child)
      change(run, id, 'pending', id === nodeId ? output : '', false, 0, {
        restarted: true,
        ...(id === nodeId && correction ? { correction } : {}),
      })
    }
  } else if (action === 'retry' && step.status === 'failed') {
    const correction = text(output) ? output : activeCorrection(run, nodeId)
    change(run, nodeId, 'pending', output, false, 0, correction ? { correction } : {})
  }
  else if (['pass', 'fail'].includes(action) && step.status === 'waiting') {
    if (attempt !== step.attempts)
      throw Error('Run attempt changed. Review the current evidence again.')
    if (!text(output)) throw Error('Provide evidence for the decision')
    if (!(action === 'fail' && rejectLoop(run, nodeId, output, deps)))
      change(run, nodeId, action === 'pass' ? 'passed' : 'failed', output)
  } else throw Error(`Cannot ${action} a ${step.status} step`)
}

export function createEngine(dir) {
  const bundled = {
    path: modelWorker,
    timeoutMs: timeout(Number(process.env.NSTACK_GRAPH_WORKER_TIMEOUT_MS ?? 300000)),
  }
  const workers = routes(bundled.timeoutMs)
  const models = createModels(workers)
  const session =
    process.env.NSTACK_REX === '1' ? process.env.NSTACK_REX_SESSION || 'Graph Runners' : null
  const active = new Map()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stateDir = resolve(dir)
  const db = new DatabaseSync(join(dir, 'runs.sqlite'), { timeout: 5000 })
  const workspaces = createWorkspaces(dir, db)
  const skills = createSkills(db)
  const recordings = createRecordings(db)
  db.exec(`CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, graphId TEXT NOT NULL, revision INTEGER NOT NULL,
    owner INTEGER, data TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS runs_by_number ON runs(graphId, json_extract(data, '$.runNumber'));
  WITH numbered AS MATERIALIZED (
    SELECT id, row_number() OVER (PARTITION BY graphId ORDER BY rowid) AS n FROM runs
  )
  UPDATE runs SET data=json_set(data,'$.runNumber',(SELECT n FROM numbered WHERE numbered.id=runs.id))
  WHERE json_extract(data,'$.runNumber') IS NULL`)
  const read = db.prepare('SELECT * FROM runs WHERE id = ?')
  const insert = db.prepare(`INSERT INTO runs
    SELECT ?, ?, 1, ?, json_set(?, '$.runNumber', coalesce(max(json_extract(data,'$.runNumber')),0)+1)
    FROM runs WHERE graphId = ?
    RETURNING json_extract(data,'$.runNumber') AS runNumber`)
  const update = db.prepare(`UPDATE runs SET revision = revision + 1, owner = ?, data = ?
    WHERE id = ? AND revision = ?`)

  const current = db.prepare('SELECT revision FROM runs WHERE id = ?')
  const patchPage = db.prepare(`SELECT length(diff) AS size, substr(diff, ?, 16384) AS patch
    FROM recordings WHERE runId=? AND nodeId=? AND attempt=? AND branch=?`)
  function changes(runId, nodeId, attempt, offset = 0) {
    const run = get(runId)
    if (!run.project || !Object.hasOwn(run.steps, nodeId))
      throw Error('No workspace for this step')
    const snapshot = workspaces.snapshot(run, nodeId, attempt)
    const page = patchPage.get(offset + 1, runId, nodeId, attempt, snapshot.branch)
    if (!page || page.patch === null) throw Error('No saved patch for this attempt')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > page.size)
      throw Error('Invalid patch offset')
    const next = offset + 16384
    return {
      runId, nodeId, attempt, project: run.project, ...snapshot, offset,
      patch: page.patch, next: next < page.size ? next : null,
    }
  }
  const followState = db.prepare('SELECT revision, owner FROM runs WHERE id = ?')
  function cleanWorkspace(run) {
    try {
      workspaces.clean(run)
    } catch (error) {
      console.error('Cleanup skipped', run.id, error.message)
    }
  }

  function stopRun(id) {
    const state = active.get(id)
    if (!state) return
    clearInterval(state.timer)
    active.delete(id)
    for (const job of state.jobs.values()) job.stop()
  }

  function track(id, revision) {
    const state = { revision, jobs: new Map() }
    state.timer = setInterval(() => {
      if (current.get(id)?.revision !== state.revision) stopRun(id)
    }, 500)
    state.timer.unref()
    active.set(id, state)
    return state
  }

  function complete(id, nodeId, result, rawUsage, launched = false) {
    const state = active.get(id)
    if (!state) return
    const saved = row(id)
    if (saved.revision !== state.revision) return stopRun(id)
    state.jobs.delete(nodeId)
    const run = JSON.parse(saved.data)
    const deps = dependencies(run.graph)
    const node = run.graph.nodes.find((n) => n.id === nodeId)
    const usage = sanitizeAttemptUsage(rawUsage)
    const modelNode = isModelNode(node)
    const extra = {}
    if (usage) extra.usage = usage
    if (launched && modelNode) {
      extra.modelAttempt = true
      if (!usage) extra.usageMissing = true
    }
    const [status, output, rejected] = result
    if (status === 'unavailable') {
      const next = (run.steps[nodeId].backup ?? 0) + 1
      const correction = activeCorrection(run, nodeId)
      change(run, nodeId, 'failed', output, false, 0, extra)
      if (node.backups?.[next - 1])
        change(run, nodeId, 'pending', '', false, next, correction ? { correction } : {})
    } else if (
      !(
        status === 'failed' &&
        rejected === 'rejected' &&
        rejectLoop(run, nodeId, output, deps, extra)
      )
    )
      change(run, nodeId, status, output, false, 0, extra)
    drive(run, saved.revision, deps)
  }

  function drive(run, revision, deps) {
    const { parents } = deps
    const requests = []
    let running = Object.values(run.steps).filter((step) => step.status === 'running').length
    if (run.status !== 'running') change(run, null, 'running')
    while (true) {
      let advanced = false
      for (const node of run.graph.nodes) {
        const { id, kind, model } = node
        const prompt = node.prompt?.trim() ?? ''
        if (run.steps[id].status !== 'pending') continue
        const ids = [...parents.get(id)]
        if (!ids.every((key) => run.steps[key].status === 'passed')) continue
        const builtin = builtinTest(node)
        const selected = attemptRoute(node, run.steps[id])
        const route = external(selected) ? null : node.harness ? bundled : workers.get(model)
        const routed = !builtin && ['agent', 'test', 'review'].includes(kind) && route
        if (routed && running >= 8) continue
        const inputs = Object.fromEntries(ids.map((key) => [key, run.steps[key].output]))
        const backup = run.steps[id].backup
        const correction = run.steps[id].correction
        const request = {
          task: run.task,
          node: backup ? { ...node, effort: undefined, ...selected } : node,
          inputs,
          runId: run.id,
          attempt: run.steps[id].attempts + 1,
          ...(correction ? { correction } : {}),
        }
        change(run, id, 'running', '', true)
        if (routed) {
          requests.push({ request, route })
          running++
        } else if (builtin) {
          const [status, output] = check(prompt, request)
          if (status === 'failed' && rejectLoop(run, id, output, deps)) {
            advanced = true
          } else {
            change(run, id, status, output)
            advanced = true
          }
        } else if (kind === 'note') {
          change(run, id, 'passed', prompt || node.label || 'Note')
          advanced = true
        } else change(run, id, 'waiting', '', false, 0, correction ? { correction } : {})
      }
      if (!advanced && !scheduleCorrections(run, deps)) break
    }
    const states = Object.values(run.steps).map((step) => step.status)
    if (!running)
      change(
        run,
        null,
        states.includes('failed') ? 'failed' : states.includes('waiting') ? 'waiting' : 'passed',
      )
    const owner = running ? process.pid : null
    const data = JSON.stringify(run)
    const id = run.id
    if (!revision) run.runNumber = insert.get(id, run.graphId, owner, data, run.graphId).runNumber
    else if (!update.run(owner, data, id, revision).changes) {
      stopRun(id)
      throw Error('Run changed concurrently. Refresh and retry.')
    }
    if (!running) {
      stopRun(id)
      cleanWorkspace(run)
      return run
    }
    const state = active.get(id) ?? track(id, revision + 1)
    state.revision = revision + 1
    for (const [key, job] of state.jobs) {
      if (run.steps[key].status !== 'running' || run.steps[key].attempts !== job.attempt) {
        job.stop()
        state.jobs.delete(key)
      }
    }
    for (const { request, route } of requests) {
      const { id: key } = request.node
      const finish = (result, launched, usage) => {
        try {
          complete(id, key, result, usage, launched)
        } catch (error) {
          stopRun(id)
          console.error('Cannot save workflow result', id, error)
        }
      }
      let stop
      try {
        stop = prepareJob(run, request, route, finish)
      } catch (error) {
        let cancelled = false
        stop = () => {
          cancelled = true
        }
        queueMicrotask(() => {
          if (!cancelled) finish(['failed', error.message])
        })
      }
      state.jobs.set(key, { stop, attempt: request.attempt })
    }
    return run
  }

  function prepareJob(run, request, route, finish) {
    const plan = run.skillPlan?.[request.node.id]
    if (plan?.items.length) request.skills = skills.instructions(plan)
    if (!request.node.harness) return startJob(run, request, route, finish)
    let cancelled = false,
      stop
    models.check(request.node).then(
      () => {
        if (cancelled) return
        try {
          stop = startJob(run, request, route, finish)
        } catch (error) {
          finish(['failed', error.message])
        }
      },
      (error) => {
        if (!cancelled) finish(['unavailable', error.message])
      },
    )
    return () => {
      cancelled = true
      stop?.()
    }
  }

  function startJob(run, request, route, finish) {
    const { id } = run
    const workspace = {
      ...workspaces.prepare(run, request),
      stateDir: resolve(dir),
      project: run.project,
    }
    if (workspace.mac?.profile?.timeoutMs)
      route = { ...route, timeoutMs: workspace.mac.profile.timeoutMs }
    function recorded(result, vt, usage) {
      try {
        const artifact = workspaces.finish(run, request, result[0] === 'passed')
        save(vt === undefined ? artifact : { ...artifact, vt })
      } catch (error) {
        result = ['failed', `Workspace: ${error.message}`]
      }
      finish(result, true, usage)
    }
    const save = (update) => recordings.save(request, update)
    let stop
    if (session)
      stop = launch(session, run, request, route, workspace, recordings, (result, usage) =>
        recorded(result, undefined, usage),
      )
    else {
      let vt = ''
      stop = execute(
        route,
        request,
        (result, usage) => {
          if (request.node.kind !== 'agent' || result[0] !== 'passed') vt += `\n${result[1]}`
          recorded(result, vt, usage)
        },
        workspace,
        (chunk) => {
          vt += chunk
        },
      )
    }
    return () => {
      stop()
      if (run.project) {
        try {
          save(workspaces.finish(run, request, false))
        } catch (error) {
          console.error('Interrupted workspace', id, error.message)
        }
      }
    }
  }

  function row(id) {
    const found = read.get(id)
    if (!found) throw Error('Run not found')
    return found
  }
  function get(id) {
    return JSON.parse(row(id).data)
  }
  function grokHandoff(runId, nodeId, attempt) {
    const run = get(runId)
    const step = run.steps[nodeId]
    const node = run.graph.nodes.find((n) => n.id === nodeId)
    if (
      !node ||
      step.status !== 'waiting' ||
      step.attempts !== attempt ||
      !external(attemptRoute(node, step))
    )
      throw Error('Run has no matching waiting Grok Bot attempt. Refresh before acting.')
    const inputs = Object.fromEntries(
      run.graph.edges
        .filter((e) => e.target === nodeId)
        .map((e) => [e.source, run.steps[e.source].output]),
    )
    const plan = run.skillPlan?.[nodeId]
    return {
      runId,
      nodeId,
      attempt,
      task: run.task,
      label: node.label,
      kind: node.kind,
      prompt: node.prompt,
      inputs,
      ...(step.correction ? { correction: step.correction } : {}),
      ...(plan?.items.length ? { skills: skills.instructions(plan) } : {}),
      report:
        'Call actions with runId, nodeId, attempt, action (pass or fail) and output (evidence or blocker).',
    }
  }
  function followSnapshot(runId, after) {
    const saved = row(runId)
    const run = JSON.parse(saved.data)
    const cursor = run.events.length
    if (after !== undefined && after > cursor)
      throw Error('After exceeds the run event count')
    const nodes = new Map(run.graph.nodes.map((node) => [node.id, node]))
    const completed = new Map(
      run.events
        .filter((event) => event.nodeId && ['passed', 'failed'].includes(event.status))
        .map((event) => [
          `${event.nodeId}:${event.attempts}`,
          { nodeId: event.nodeId, attempt: event.attempts },
        ]),
    )
    const branchByAttempt = new Map(
      recordings
        .listBranches(runId)
        .filter(({ nodeId, attempt }) => completed.has(`${nodeId}:${attempt}`))
        .map(({ nodeId, attempt, branch }) => [`${nodeId}:${attempt}`, branch]),
    )
    for (const [entry, { nodeId, attempt }] of completed) {
      if (branchByAttempt.has(entry)) continue
      const branch = workspaces.savedBranch(run, nodeId, attempt)
      if (branch) branchByAttempt.set(entry, branch)
    }
    const branches = [...completed]
      .filter(([entry]) => branchByAttempt.has(entry))
      .map(([entry, { nodeId, attempt }]) => ({
        nodeId,
        attempt,
        branch: branchByAttempt.get(entry),
      }))
      .sort((a, b) =>
        a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : a.attempt - b.attempt,
      )
    let secrets
    let remaining = redactionBudget
    let exhausted = false
    const charge = (cost) => {
      if (exhausted) return false
      remaining -= cost
      if (remaining < 0) {
        exhausted = true
        return false
      }
      return true
    }
    const redact = (value) => {
      if (typeof value !== 'string' || !value) return ''
      if (exhausted) return '[redacted]'
      if (secrets === undefined) secrets = followSecrets(run, skills)
      if (secrets === null) return '[redacted]'
      return redactEvidence(value, secrets, charge)
    }
    const activeSteps = []
    const waitingSteps = []
    const results = []
    for (const node of run.graph.nodes) {
      const step = run.steps[node.id]
      const summary = {
        nodeId: node.id,
        kind: node.kind,
        status: step.status,
        attempts: step.attempts,
      }
      if (step.status === 'running') activeSteps.push(summary)
      if (step.status === 'waiting') waitingSteps.push(summary)
      if (step.status === 'passed' || step.status === 'failed') {
        const branch = branchByAttempt.get(`${node.id}:${step.attempts}`)
        results.push({
          ...summary,
          ...(promptDerivedEvidence(node) ? {} : { output: redact(step.output) }),
          ...(branch ? { branch } : {}),
        })
      }
    }
    const live = active.get(runId)?.revision === saved.revision
    const interrupted = run.status === 'running' && !live && !processAlive(saved.owner)
    const events =
      after === undefined
        ? []
        : run.events.slice(after).map((event, offset) => {
            const node = event.nodeId ? nodes.get(event.nodeId) : null
            const kind = node?.kind ?? null
            const hidden = node && promptDerivedEvidence(node)
            return {
              index: after + offset,
              at: event.at,
              nodeId: event.nodeId,
              kind,
              status: event.status,
              attempts: event.attempts,
              ...(event.backup ? { backup: event.backup } : {}),
              ...(!hidden && typeof event.output === 'string' && event.output
                ? { output: redact(event.output) }
                : {}),
              ...(event.correction ? { correction: redact(event.correction) } : {}),
            }
          })
    const settled =
      after === undefined ||
      cursor > after ||
      terminalStatuses.has(run.status) ||
      run.status === 'waiting' ||
      waitingSteps.length > 0 ||
      interrupted
    return {
      settled,
      result: {
        cursor,
        runId: run.id,
        run: {
          id: run.id,
          graphId: run.graphId,
          runNumber: run.runNumber,
          version: run.graph.version,
          status: run.status,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
        },
        status: run.status,
        interrupted,
        timedOut: false,
        active: activeSteps,
        waiting: waitingSteps,
        steps: results,
        events,
        branches,
      },
    }
  }

  async function follow(runId, { after, waitMs = 20000 } = {}) {
    let state = followState.get(runId)
    const first = followSnapshot(runId, after)
    if (first.settled) return first.result
    const deadline = Date.now() + waitMs
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        const last = followSnapshot(runId, after)
        return last.settled ? last.result : { ...last.result, timedOut: true }
      }
      await delay(Math.min(100, remaining))
      const observed = followState.get(runId)
      const changed =
        !state ||
        !observed ||
        observed.revision !== state.revision ||
        observed.owner !== state.owner ||
        (observed.owner !== null && !processAlive(observed.owner))
      if (!changed && Date.now() < deadline) continue
      const next = followSnapshot(runId, after)
      if (next.settled) return next.result
      if (Date.now() >= deadline) return { ...next.result, timedOut: true }
      state = observed
    }
  }

  async function cleanup() {
    const finished = db
      .prepare(
        `SELECT id FROM runs WHERE owner IS NULL AND json_extract(data, '$.status') IN ('passed','failed','cancelled')`,
      )
      .all()
    for (const { id } of finished) {
      if (!db.isOpen) return
      cleanWorkspace(get(id))
    }
    if (session) await recordings.retireExited()
  }
  if (session) recordings.retireExited()
  const sweep = setInterval(cleanup, 3600000)
  sweep.unref()
  return {
    models,
    changes,
    follow,
    grokHandoff,
    previewSkills: (graph, task, project, source) =>
      skills.plan(graph, task, workspaces.describe(project, source)),
    projects: () => workspaces.list(),
    recording: (id, nodeId, attempt) => recordings.get(get(id), nodeId, attempt),
    cleanup,
    start(graph, task, project, source) {
      if (!text(task)) throw Error('Task must be non-empty text')
      graph = JSON.parse(JSON.stringify(graph))
      const deps = dependencies(graph)
      for (const node of graph.nodes)
        if (builtinTest(node) && [node, ...(node.backups ?? [])].some(external))
          throw Error(
            `${node.label}: Grok Bot needs test instructions instead of a built-in check.`,
          )
      const run = replay({
        id: randomUUID(),
        graphId: graph.id,
        ...(project ? { project } : {}),
        graph,
        task,
        createdAt: now(),
        usageTracked: 1,
        events: [],
      })
      const snapshot = workspaces.describe(project, source)
      const plan = skills.plan(graph, task, snapshot, true)
      if (Object.keys(plan).length) run.skillPlan = plan
      if (project) workspaces.init(run, source, snapshot)
      change(run, null, 'running')
      return drive(run, 0, deps)
    },
    get,
    list(graphId) {
      const rows =
        graphId == null
          ? db.prepare('SELECT data FROM runs ORDER BY rowid DESC').all()
          : db.prepare('SELECT data FROM runs WHERE graphId = ? ORDER BY rowid DESC').all(graphId)
      return rows.map(({ data }) => JSON.parse(data))
    },
    action(id, command) {
      const { data, revision, owner } = row(id)
      const run = JSON.parse(data)
      if (run.status === 'running' && command.action !== 'cancel') {
        if (active.get(id)?.revision === revision) {
          if (command.action === 'resume') throw Error('Run is busy')
        } else {
          if (owner) {
            try {
              process.kill(owner, 0)
              throw Error('Run is busy')
            } catch (error) {
              if (error.code !== 'ESRCH') throw error
            }
          }
          if (command.action !== 'resume') throw Error('Resume interrupted run first')
        }
      }
      const deps = dependencies(run.graph)
      apply(run, command, deps, (nodeId, attempt) =>
        claimUsageCheckpoint(stateDir, run.id, nodeId, attempt),
      )
      if (command.action === 'cancel') {
        if (!update.run(null, JSON.stringify(run), id, revision).changes)
          throw Error('Run changed concurrently')
        stopRun(id)
        return run
      }
      if (run.status === 'passed' && command.action !== 'restart') return run
      return drive(run, revision, deps)
    },
    close() {
      clearInterval(sweep)
      if (!db.isOpen) return
      for (const [id, state] of active) {
        stopRun(id)
        const saved = row(id)
        if (saved.revision === state.revision) update.run(null, saved.data, id, saved.revision)
      }
      db.close()
    },
  }
}
