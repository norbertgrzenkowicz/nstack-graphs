#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [command, ...args] = process.argv.slice(2)
const url = process.env.NSTACK_GRAPHS_URL || `http://127.0.0.1:${process.env.PORT || 4318}`
async function api(path, body) {
  const res = await fetch(
    `${url}/api/${path}`,
    body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  const result = await res.json()
  if (!res.ok) throw Error(result.error)
  return result
}
async function main() {
  if (!command || command === 'serve') {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./server.mjs', import.meta.url))],
      {
        stdio: 'inherit',
      },
    )
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
    child.on('exit', (code) => (process.exitCode = code ?? 1))
    return
  }
  if (command === 'status') return api(`runs/${encodeURIComponent(args[0])}`)
  if (command === 'projects') return api('projects')
  if (command === 'list')
    return (await api('graphs')).map(({ id, name, version }) => ({ id, name, version }))
  if (command === 'run') {
    const selector = args.shift()
    let project
    if (args[0] === '--project') {
      args.shift()
      project = args.shift()
      if (!project) throw Error('Provide a project name')
    }
    const task = args.join(' ')
    const graphs = await api('graphs')
    const name =
      selector === 'auto'
        ? /\b(adversarial|interrogate|stress.?test)\b/i.test(task)
          ? 'Adversarial loop'
          : /\b(inspiration|inspo|reference photo|inspiration photo)\b/i.test(task)
            ? 'UI from inspiration'
            : /\b(bug|regression|crash|fix)\b/i.test(task)
          ? 'Ship a change'
          : /\b(testflight|app store|appstore|release|deploy)\b/i.test(task)
            ? 'App release'
            : /\b(hook|hooks|carousel|ads?|marketing|growth|copy|creative|aso|paywall)\b/i.test(task)
              ? 'Growth creative'
              : /\b(experiment|benchmark|eval|hillclimb|ablation|training|sim)\b/i.test(task)
                ? 'One experiment'
                : /\b(design|prototype|layout|mockup|redesign|screen|visual)\b/i.test(task)
                  ? 'UI craft pass'
                  : 'Ship a change'
        : selector
    const matches = graphs.filter(
      (g) => !g.archived && (g.id === name || g.name.toLowerCase() === name?.toLowerCase()),
    )
    if (matches.length !== 1) throw Error('Select one graph by ID. Use nstack-graphs list.')
    const { id, version } = matches[0]
    return api(`graphs/${id}/runs`, { task, version, project })
  }
  console.log(
    'nstack-graphs [serve | list | projects | run <auto|name|id> [--project NAME] <task> | status <run-id>]',
  )
}
main()
  .then((data) => {
    if (data) console.log(JSON.stringify(data, null, 2))
  })
  .catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
