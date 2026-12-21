import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { grokBot } from './harness.mjs'

export const modelWorker = fileURLToPath(new URL('./model-worker.mjs', import.meta.url))
export const harnesses = ['claude', 'codex', 'opencode', 'agy', grokBot.harness]
const exec = promisify(execFile)
const limits = { timeout: 10000, maxBuffer: 8 * 1024 * 1024 }

async function claude() {
  const child = exec(
    'claude',
    [
      '-p',
      '--verbose',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ],
    limits,
  )
  child.child.stdin
    .on('error', () => {})
    .end(
      JSON.stringify({
        type: 'control_request',
        request_id: 'models',
        request: { subtype: 'initialize' },
      }) + '\n',
    )
  const status = exec('claude', ['auth', 'status', '--json'], limits).catch((error) => error)
  const [{ stdout }, auth] = await Promise.all([child, status])
  const response = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((event) => event.type === 'control_response' && event.response.request_id === 'models')
  return {
    models: response.response.response.models
      .filter((m) => m.value !== 'default')
      .map((m) => ({
        id: m.value,
        name: m.description?.split(' · ')[0] || m.displayName,
        efforts: m.supportedEffortLevels ?? [],
      })),
    warning:
      JSON.parse(auth.stdout).loggedIn === false
        ? 'Claude Code is signed out on the runner.'
        : undefined,
  }
}

async function codex() {
  const child = spawn('codex', ['app-server', '--stdio'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: limits.timeout,
  })
  const lines = createInterface({ input: child.stdout })
  child.on('error', () => lines.close())
  child.stdin.on('error', () => {})
  const send = (method, params, id) =>
    child.stdin.write(JSON.stringify({ method, params, id }) + '\n')
  const models = []
  let request = 1
  try {
    send('initialize', { clientInfo: { name: 'nstack-graphs', version: '1' } }, request)
    for await (const line of lines) {
      const { id, result, error } = JSON.parse(line)
      if (id !== request) continue
      if (error) throw Error('Codex request failed')
      if (id === 1) send('initialized')
      else {
        for (const m of result.data) {
          if (!m.hidden)
            models.push({
              id: m.model,
              name: m.displayName,
              default: m.isDefault,
              efforts: m.supportedReasoningEfforts.map((level) => level.reasoningEffort),
            })
        }
        if (!result.nextCursor) return { models }
      }
      send('model/list', { cursor: result.nextCursor }, ++request)
    }
    throw Error('Codex disconnected')
  } finally {
    lines.close()
    child.stdin.end()
    child.kill()
  }
}

async function opencode() {
  const { stdout } = await exec('opencode', ['api', 'get', '/api/model'], limits)
  const models = JSON.parse(stdout)
    .data.filter((m) => m.enabled && (!m.type || m.type === 'chat') && m.status !== 'deprecated')
    .map((m) => ({
      id: `${m.providerID}/${m.id}`,
      group: m.providerID,
      name: m.name,
      efforts: (m.variants ?? []).map((v) => v.id),
    }))
  return { models }
}

const suffix = /-(none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/
async function agy() {
  const { stdout } = await exec('agy', ['models'], limits)
  const groups = new Map()
  for (const line of stdout.split(/\r?\n/)) {
    const [key, title] = line.split('\t')
    if (!title) continue
    const effort = key.match(suffix)?.[1]
    const id = key.replace(suffix, '')
    const name = effort ? title.replace(/ \([^)]+\)$/, '') : title
    if (!groups.has(id)) groups.set(id, { id, name, efforts: [] })
    if (effort) groups.get(id).efforts.push(effort)
  }
  const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  for (const m of groups.values()) m.efforts.sort((a, b) => levels.indexOf(a) - levels.indexOf(b))
  return { models: [...groups.values()] }
}

export function legacyModel(value) {
  if (value === 'codex') return { harness: 'codex' }
  if (value.startsWith('agy/')) {
    const key = value.slice(4)
    return { harness: 'agy', model: key.replace(suffix, ''), effort: key.match(suffix)?.[1] }
  }
  const [model, effort] = value.split('#')
  return { harness: 'opencode', model, effort }
}

export function createModels(workers) {
  const enabled = harnesses.filter(
    (id) => id === grokBot.harness || (process.env.NSTACK_HARNESSES || '').split(',').includes(id),
  )
  const configured = JSON.parse(process.env.NSTACK_MODELS || '{}')
  const aliases = Object.create(null)
  for (const [name, route] of workers) {
    if (route.path === modelWorker && typeof configured[name] === 'string') {
      const selection = legacyModel(configured[name])
      if (enabled.includes(selection.harness)) aliases[name] = selection
    }
  }
  const cache = new Map()
  function list(id) {
    if (!enabled.includes(id)) throw Error('Harness is not enabled on this runner.')
    if (id === grokBot.harness)
      return {
        external: true,
        models: [{ id: grokBot.model, name: grokBot.model, default: true, efforts: [] }],
      }
    const entry = cache.get(id)
    if (entry?.expires > Date.now()) return entry.pending
    const pending = { claude, codex, opencode, agy }
      [id]()
      .then((data) => {
        if (!data.models.length) throw Error()
        return data
      })
      .catch(() => {
        cache.delete(id)
        throw Error('Could not load models. Check the CLI and sign-in on the runner.')
      })
    cache.set(id, { pending, expires: Date.now() + 60000 })
    return pending
  }
  async function check(node) {
    const { models, warning } = await list(node.harness)
    if (warning) throw Error(warning)
    const model = models.find((m) => m.id === node.model)
    if (!model) throw Error(`Unavailable model: ${node.model}`)
    if (
      node.effort
        ? !model.efforts.includes(node.effort)
        : node.harness === 'agy' && model.efforts.length
    )
      throw Error(`Unsupported effort for ${node.model}.`)
  }
  return {
    info: { enabled, external: [grokBot.harness], aliases, workers: [...workers.keys()] },
    list,
    check,
  }
}
