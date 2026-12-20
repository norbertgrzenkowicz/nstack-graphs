#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { once } from 'node:events'

const { node, ...context } = JSON.parse(readFileSync(0, 'utf8'))
function workspace(runId) {
  const root = process.env.NSTACK_WORKSPACE_ROOT
  if (root) {
    if (!isAbsolute(root) || !/^[a-f0-9-]{36}$/.test(runId)) throw Error('Invalid run workspace')
    const dir = join(root, runId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }
  const cwd = process.env.NSTACK_WORKSPACE
  if (!cwd || !isAbsolute(cwd)) throw Error('Set NSTACK_WORKSPACE to an isolated worktree')
  return cwd
}
const cwd = workspace(context.runId)
const models = JSON.parse(process.env.NSTACK_MODELS || '{}')
if (!Object.hasOwn(models, node.model)) throw Error('No provider configured for ' + node.model)
const model = models[node.model]
const gate = node.kind === 'review' || node.kind === 'test'
const prompt = [
  'Work only in this workspace. Do not publish, deploy, delegate or spend money.',
  `Step: ${node.label}\n${node.prompt}`,
  'Task and dependency outputs as JSON:',
  JSON.stringify(context),
  gate
    ? 'Independently verify the result. Return only JSON {"passed":boolean,"output":"evidence"}. Fail when uncertain.'
    : 'Return concise evidence and handoff notes.',
].join('\n')
function command() {
  if (model === 'codex') {
    return [
      'codex',
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox',
      gate ? 'read-only' : 'workspace-write',
      '-',
    ]
  }
  if (model.startsWith('agy/')) return ['agy', '--model', model.slice(4), '-p', prompt]
  return ['opencode', 'run', '--model', model, '--format', 'json', prompt]
}
const [bin, ...args] = command()
const child = spawn(bin, args, { cwd, stdio: [bin === 'codex' ? 'pipe' : 'ignore', 'pipe', 'inherit'] })
if (child.stdin) child.stdin.on('error', () => {}).end(prompt)
const exited = once(child, 'close')
let output = ''
for await (const chunk of child.stdout.setEncoding('utf8')) output += chunk
const [code] = await exited
if (code !== 0) throw Error(`Provider exited with ${code}`)
if (bin === 'opencode')
  output = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === 'text')
    .map((event) => event.part.text)
    .join('\n')
if (!output.trim()) throw Error('No model response')
console.log(output.trim())
