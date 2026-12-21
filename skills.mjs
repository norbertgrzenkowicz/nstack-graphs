import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { projectContext, projectSkills } from './workspaces.mjs'

const slug = /^[a-zA-Z0-9_-]{1,128}$/
const names = z.array(z.string().regex(slug)).optional()
const routes = z.array(
  z
    .object({
      match: z.array(z.string().min(1)),
      when: z.array(z.string().min(1)).optional(),
      playbook: z.string().regex(slug).optional(),
      agent: names,
      review: names,
      test: names,
    })
    .strict(),
)

function read(path) {
  try {
    const info = statSync(path)
    if (info.isFile() && info.size <= 1024 * 1024) return readFileSync(path, 'utf8').trim()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function installed() {
  const dir = process.env.NSTACK_SKILLS_DIR
  const paths = new Map()
  function add(root, ids) {
    for (const id of ids) {
      if (!slug.test(id) || paths.has(id)) continue
      const path = join(root, id)
      if (statSync(join(path, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) paths.set(id, path)
    }
  }
  if (dir) add(dir, readdirSync(dir))
  else {
    const state = join(homedir(), '.config/nstack')
    const config = JSON.parse(read(join(state, 'packs.json')) || '{}')
    const links = JSON.parse(read(join(state, 'managed-links.json')) || '{}')
    for (const [key, ids] of Object.entries(links.harnesses ?? {})) {
      const harness = config.harnesses?.[key]
      if (harness?.enabled) add(harness.skillsDir.replace(/^~\//, homedir() + '/'), ids)
    }
  }
  return paths
}

function catalog() {
  const paths = installed()
  const norb = paths.get('norb-mode')
  const table = norb && read(join(norb, 'graph-routes.json'))
  const rules = table ? routes.parse(JSON.parse(table)) : []
  const files = new Map(Array.from(paths, ([id, root]) => [id, join(root, 'SKILL.md')]))
  if (norb) {
    const folder = join(norb, 'playbooks')
    if (statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      for (const file of readdirSync(folder)) {
        const name = file.match(/^([\w-]+)\.md$/)?.[1]
        if (name) files.set(`playbook:${name}`, join(folder, file))
      }
    }
    files.set('norb:precedence', join(norb, 'references/precedence.md'))
  }
  return { files, rules }
}

function summary(body) {
  const front = body.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
  const value = front?.match(/^description:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/m)?.[1]?.trim()
  if (!value) return body.match(/^#+ (.+)$/m)?.[1] ?? ''
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replaceAll('\\"', '"')
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  return value.replace(/^[>|][-+]?\s+/, '').replace(/\s+/g, ' ')
}

export function listSkills(query = '') {
  const { files, rules } = catalog()
  const items = []
  for (const [id, path] of files) {
    if (id === 'norb:precedence') continue
    const body = read(path)
    if (!body) continue
    const description = summary(body)
    if (`${id} ${description}`.toLowerCase().includes(query.toLowerCase()))
      items.push({ id, description: description.slice(0, 600) })
  }
  return { items: items.sort((a, b) => a.id.localeCompare(b.id)), ready: rules.length > 0 }
}

const words = (text) => ` ${text.toLowerCase().replace(/[^\p{L}\d]+/gu, ' ')} `
function matches(rules, text, source, context) {
  const haystack = words(text)
  return rules.flatMap((rule) => {
    const term = rule.match.find((candidate) => haystack.includes(words(candidate)))
    if (!term) return []
    const qualifier = rule.when?.find((candidate) => context?.includes(words(candidate)))
    if (rule.when && !qualifier) return []
    return [{ ...rule, reason: [source, term, qualifier].filter(Boolean).join(' · ') }]
  })
}

function auto(node, catalog, context, checks, pins = []) {
  const label = node.label ?? ''
  const step = `${label} ${node.prompt ?? ''}`
  let local = matches(catalog.rules, label, 'Step', context.text)
  if (!local.length && !context.matches.length && !pins.length)
    local = matches(catalog.rules, node.prompt ?? '', 'Step', context.text)
  const picks = new Map()
  if (node.kind === 'test' && checks?.size) {
    const ids = [...checks.keys()]
    const id =
      ids.length === 1 ? ids[0] : ids.find((id) => words(step).includes(words(id.slice(7))))
    if (id) picks.set(`project:${id}`, 'Project verification')
  }
  for (const [, id] of step.matchAll(/(?:^|\s)\/([\w-]+)/g)) {
    if (catalog.files.has(id) && picks.size < 3) picks.set(id, 'Named in step')
  }
  const relevant = (rule) => rule[node.kind]?.some((id) => catalog.files.has(id))
  const specific = local.find((rule) => rule.when && relevant(rule))
  const candidates = specific ? [specific, ...context.matches] : [...local, ...context.matches]
  const hasPinnedPlaybook = pins.some((id) => id.startsWith('playbook:'))
  const playbook = hasPinnedPlaybook
    ? null
    : context.matches.find((rule) => rule.playbook) ??
      (!context.matches.length ? local.find((rule) => rule.playbook) : null)
  for (const rule of candidates) {
    for (const id of rule[node.kind] ?? []) {
      if (picks.size < 3 && catalog.files.has(id) && !picks.has(id)) picks.set(id, rule.reason)
    }
  }
  if (playbook) picks.set(`playbook:${playbook.playbook}`, playbook.reason)
  if (
    ['design-ui', 'visual-parity'].includes(playbook?.playbook) ||
    pins.some((id) => ['playbook:design-ui', 'playbook:visual-parity'].includes(id))
  )
    picks.set('norb:precedence', 'Design pack precedence')
  return picks
}

export function builtinTest(node) {
  const prompt = node.prompt?.trim()
  return (
    node.kind === 'test' && (!prompt || prompt === 'nonempty' || prompt.startsWith('contains:'))
  )
}

export function createSkills(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS skill_documents (digest TEXT PRIMARY KEY, body TEXT NOT NULL)',
  )
  const save = db.prepare('INSERT OR IGNORE INTO skill_documents VALUES (?,?)')
  const load = db.prepare('SELECT body FROM skill_documents WHERE digest=?')
  function plan(graph, task, project, persist = false) {
    const result = Object.create(null)
    const documents = new Map()
    let installed, context, checks
    for (const node of graph.nodes) {
      if (['note', 'approval'].includes(node.kind) || builtinTest(node)) continue
      const { mode, pins = [] } = node.skills ?? { mode: graph.norbMode ? 'auto' : 'off' }
      if (mode === 'off') continue
      if (mode === 'pinned' && !pins.length)
        throw Error(`${node.label}: pin a skill or change the skill mode.`)
      installed ??= catalog()
      const picks = new Map(pins.map((id) => [id, 'Pinned']))
      if (mode === 'auto') {
        if (!context) {
          const projectName = project ? projectContext(project) : ''
          context = {
            text: words([task, graph.name, projectName].join(' ')),
            matches: [
              ...matches(installed.rules, task, 'Task'),
              ...matches(installed.rules, graph.name ?? '', 'Workflow'),
              ...matches(installed.rules, projectName, 'Project'),
            ],
          }
        }
        if (node.kind === 'test' && project) checks ??= projectSkills(project)
        for (const [id, reason] of auto(node, installed, context, checks, pins))
          if (!picks.has(id)) picks.set(id, reason)
      }
      let bytes = 0
      const items = []
      for (const [id, reason] of picks) {
        if (!documents.has(id)) {
          const path = installed.files.get(id)
          const body = path ? read(path) : id.startsWith('project:') && checks?.get(id.slice(8))?.()
          if (body && body.includes('\0')) throw Error(`${node.label}: ${id} must be a text file.`)
          if (!body)
            throw Error(
              `${node.label}: unavailable skill ${id}. Check nstack sync or change the selection.`,
            )
          documents.set(id, { body, digest: createHash('sha256').update(body).digest('hex') })
        }
        const { body, digest } = documents.get(id)
        bytes += Buffer.byteLength(body)
        items.push({ id, reason, digest })
      }
      if (bytes > 120 * 1024)
        throw Error(`${node.label}: skill instructions exceed 120 KiB. Pin a smaller set.`)
      result[node.id] = {
        mode,
        items,
        ...(mode === 'auto' && !installed.rules.length
          ? { warning: 'NORB routing unavailable. Update and sync nstack.' }
          : {}),
      }
    }
    if (persist) for (const { digest, body } of documents.values()) save.run(digest, body)
    return result
  }
  function instructions(entry) {
    return entry.items.map(({ id, digest }) => {
      const row = load.get(digest)
      if (!row) throw Error(`Missing saved instructions for ${id}`)
      return { id, body: row.body }
    })
  }
  return { plan, instructions }
}
