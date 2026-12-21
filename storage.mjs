import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { seeds } from './seeds.mjs'
import { harnesses } from './models.mjs'
import { external, grokBot } from './harness.mjs'

export const identifier = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .refine((id) => !Object.hasOwn(Object.prototype, id), 'Reserved identifier')
const coordinate = z.number().finite().min(-1e6).max(1e6)
const skills = z
  .object({
    mode: z.enum(['auto', 'pinned', 'off']),
    pins: z
      .array(z.string().regex(/^(?:playbook:)?[a-zA-Z0-9_-]{1,128}$/))
      .max(8)
      .optional(),
  })
  .strict()
const selection = z
  .object({
    harness: z.enum(harnesses),
    model: z.string().max(256),
    effort: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/)
      .optional(),
  })
  .strict()
const node = z
  .object({
    id: identifier,
    label: z.string().max(512),
    kind: z.enum(['agent', 'review', 'test', 'approval', 'note']),
    ...selection.shape,
    harness: selection.shape.harness.optional(),
    backups: z.array(selection).max(3).optional(),
    skills: skills.optional(),
    prompt: z.string().max(65536),
    x: coordinate,
    y: coordinate,
  })
  .strict()
const edge = z
  .object({
    id: identifier,
    source: identifier,
    target: identifier,
    label: z.string().max(512),
    loop: z.number().int().min(1).max(20).optional(),
  })
  .strict()

export const draft = z
  .object({
    archived: z.boolean().optional(),
    trashed: z.boolean().optional(),
    norbMode: z.boolean().optional(),
    name: z.string().trim().min(1).max(256),
    nodes: z.array(node).max(1000),
    edges: z.array(edge).max(5000),
  })
  .strict()
export const revision = z.number().int().positive().safe()
const snapshot = draft.extend({ id: identifier, version: revision })

export function fail(status, message) {
  throw Object.assign(new Error(message), { status })
}

export function validate(graph) {
  if (graph.trashed && !graph.archived) fail(400, 'Graphs in Trash must be archived')
  for (const n of graph.nodes) {
    if ((n.effort || n.backups?.length) && !n.harness)
      fail(400, 'Effort and backups require a harness')
    if (n.harness && ['approval', 'note'].includes(n.kind))
      fail(400, 'This step does not use a harness')
    const choices = [n, ...(n.backups ?? [])]
    if (choices.slice(0, -1).some(external))
      fail(400, 'Grok Bot must be the last harness. It waits for external evidence.')
    const last = choices.at(-1)
    if (external(last) && (last.model !== grokBot.model || last.effort))
      fail(400, 'Grok Bot requires model "Grok Bot" and no effort.')
    if (n.skills && ['approval', 'note'].includes(n.kind))
      fail(400, 'This step does not use skills')
    const pins = n.skills?.pins ?? []
    if (new Set(pins).size !== pins.length) fail(400, 'Duplicate skill pin')
    if (n.skills?.mode === 'off' && pins.length) fail(400, 'Remove pins before turning skills off')
  }
  const nodes = new Set(graph.nodes.map((n) => n.id))
  if (nodes.size !== graph.nodes.length) fail(400, 'Duplicate node id')
  if (new Set(graph.edges.map((e) => e.id)).size !== graph.edges.length)
    fail(400, 'Duplicate edge id')
  for (const e of graph.edges) {
    if (nodes.has(e.id)) fail(400, `Edge id conflicts with node id ${e.id}`)
    if (!nodes.has(e.source) || !nodes.has(e.target)) fail(400, `Unknown endpoint on edge ${e.id}`)
  }
  if (Buffer.byteLength(JSON.stringify(graph)) > 2_000_000) fail(413, 'Graph too large')
  return graph
}

export function createStore(dir) {
  const root = join(dir, 'graphs')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const folder = (id) => join(root, identifier.parse(id))

  function publish(graph) {
    const path = folder(graph.id)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    const temp = join(path, `.${randomUUID()}`)
    writeFileSync(temp, JSON.stringify(graph), { flag: 'wx', mode: 0o600, flush: true })
    try {
      linkSync(temp, join(path, `${graph.version}.json`))
    } catch (err) {
      if (err.code === 'EEXIST') fail(409, 'Graph changed. Reload before saving.')
      throw err
    } finally {
      unlinkSync(temp)
    }
    return graph
  }

  function versions(id) {
    try {
      return readdirSync(folder(id))
        .filter((f) => /^[1-9]\d*\.json$/.test(f))
        .map((f) => parseInt(f, 10))
        .sort((a, b) => b - a)
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
  }

  function read(id, version = versions(id)[0]) {
    if (!version) fail(404, 'Graph not found')
    try {
      return validate(
        snapshot.parse(
          JSON.parse(readFileSync(join(folder(id), `${revision.parse(version)}.json`), 'utf8')),
        ),
      )
    } catch (err) {
      if (err.code === 'ENOENT') fail(404, 'Version not found')
      throw err
    }
  }

  function create(body, id = randomUUID()) {
    return publish(validate({ norbMode: true, ...draft.parse(body), id, version: 1 }))
  }

  function update(id, body) {
    const graph = validate(snapshot.parse(body))
    if (graph.id !== id) fail(400, 'Graph id mismatch')
    if (read(id).version !== graph.version) fail(409, 'Graph changed. Reload before saving.')
    return publish(validate({ ...graph, version: graph.version + 1 }))
  }

  seeds.forEach((seed, index) => {
    const id = `seed-${index + 1}`
    if (!versions(id).length) {
      try {
        create(seed, id)
      } catch (err) {
        if (err.status !== 409) throw err
      }
    }
  })

  return {
    create,
    update,
    read,
    list: () =>
      readdirSync(root, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            identifier.safeParse(entry.name).success &&
            versions(entry.name).length,
        )
        .map((entry) => read(entry.name)),
    history(id) {
      const all = versions(id)
      if (!all.length) fail(404, 'Graph not found')
      return all.map((version) => read(id, version))
    },
  }
}
