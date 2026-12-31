import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { usageCheckpoint, usageDir } from './usage-checkpoint.mjs'

function verdict(kind, stdout) {
  if (kind === 'agent')
    return stdout.trim() ? ['passed', stdout.trim()] : ['failed', 'Worker returned empty output']
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    return ['failed', 'Invalid verdict: expected JSON']
  }
  if (
    typeof value?.passed !== 'boolean' ||
    typeof value.output !== 'string' ||
    !value.output.trim() ||
    Object.keys(value).length !== 2
  )
    return [
      'failed',
      'Invalid verdict: expected only passed (boolean) and output (nonblank string)',
    ]
  return value.passed ? ['passed', value.output] : ['failed', value.output, 'rejected']
}

export function execute({ path, timeoutMs }, request, complete, workspace = {}, write = () => {}) {
  const grouped = process.platform !== 'win32'
  const env = { ...process.env }
  delete env.NSTACK_STEP_CWD
  delete env.NSTACK_READ_ONLY
  delete env.NSTACK_TEST_CWD
  if (workspace.project) env.NSTACK_RUN_PROJECT = workspace.project
  else delete env.NSTACK_RUN_PROJECT
  if (workspace.stateDir) env.NSTACK_STATE_DIR = workspace.stateDir
  if (workspace.cwd) env.NSTACK_STEP_CWD = workspace.cwd
  if (workspace.testCwd) env.NSTACK_TEST_CWD = workspace.testCwd
  if (workspace.readOnly) env.NSTACK_READ_ONLY = '1'
  const usageFile = workspace.stateDir
    ? usageCheckpoint(workspace.stateDir, request.runId, request.node.id, request.attempt)
    : join(tmpdir(), `nstack-usage-${randomUUID()}.json`)
  mkdirSync(workspace.stateDir ? usageDir(workspace.stateDir) : dirname(usageFile), {
    recursive: true,
    mode: 0o700,
  })
  env.NSTACK_USAGE_FILE = usageFile
  const child = spawn(path, [], { detached: grouped, shell: false, cwd: workspace.cwd, env })
  let done = false
  const timer = setTimeout(
    () => stop(`Worker timed out after ${timeoutMs} ms`, 'unavailable'),
    timeoutMs,
  )
  function takeUsage() {
    try {
      const data = JSON.parse(readFileSync(usageFile, 'utf8'))
      return data && typeof data === 'object' && !Array.isArray(data) ? data : undefined
    } catch {
      return undefined
    } finally {
      try {
        unlinkSync(usageFile)
      } catch {}
    }
  }
  function finish(result) {
    if (done) return
    done = true
    clearTimeout(timer)
    if (result) complete(result, takeUsage())
  }
  function stop(reason, status = 'failed') {
    if (done) return
    if (child.pid) {
      try {
        process.kill(grouped ? -child.pid : child.pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') child.kill('SIGKILL')
      }
    }
    finish(reason && [status, reason])
  }
  const streams = { stdout: [], stderr: [] }
  for (const [name, chunks] of Object.entries(streams)) {
    let size = 0
    child[name].setEncoding('utf8').on('data', (chunk) => {
      size += Buffer.byteLength(chunk)
      if (size > 65536) return stop(`Worker ${name} exceeded 64 KiB`)
      chunks.push(chunk)
      if (name === 'stderr' || request.node.kind === 'agent') write(chunk)
    })
  }
  child.on('error', (error) => finish(['failed', `Worker failed: ${error.code}`]))
  child.on('close', (code, signal) => {
    if (done) return
    if (code !== 0)
      finish([
        code === 75 && request.node.harness ? 'unavailable' : 'failed',
        stripVTControlCharacters(streams.stderr.join('')).trim() ||
          `Worker failed: ${code ?? signal}`,
      ])
    else finish(verdict(request.node.kind, streams.stdout.join('')))
  })
  const input = workspace.mac ? { ...request, mac: workspace.mac } : request
  child.stdin.on('error', () => {}).end(JSON.stringify(input) + '\n')
  return () => stop()
}

function pane(socket) {
  const channel = connect(socket)
  let stop,
    input = ''
  const cancel = () => {
    stop?.()
    channel.destroy()
    process.exitCode = 1
  }
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.once(signal, cancel)
  channel.on('error', cancel)
  channel.on('close', () => stop?.())
  channel.setEncoding('utf8').on('data', (chunk) => {
    input += chunk
    if (!input.endsWith('\n') || stop) return
    const { route, request, workspace, env } = JSON.parse(input)
    input = ''
    Object.assign(process.env, env)
    const { node, attempt } = request
    const write = (chunk) => {
      const output = chunk.replace(/\x1b\[[\d;]*m|[^\x1b]+|\x1b/g, (part) =>
        part.startsWith('\x1b[')
          ? part
          : part.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g, ''),
      )
      if (channel.writable) channel.write(JSON.stringify(output) + '\n')
      process.stdout.write(output)
    }
    write(
      `\x1b[95m${stripVTControlCharacters(node.label || node.id)}\x1b[0m  ·  ${stripVTControlCharacters([node.harness, node.model, node.effort].filter(Boolean).join(' · '))}  ·  Attempt ${attempt}\n\n`,
    )
    stop = execute(
      route,
      request,
      (result, usage) => {
        const [status, output] = result
        if (node.kind !== 'agent' || status !== 'passed') write(`\n${output}\n`)
        const ok = status === 'passed'
        process.exitCode = ok ? 0 : 1
        if (usage && channel.writable) channel.write(JSON.stringify({ usage }) + '\n')
        process.stdout.write(`\n\x1b[${ok ? 32 : 31}m${status}\x1b[0m\n`, () =>
          channel.end(JSON.stringify(result) + '\n'),
        )
      },
      workspace,
      write,
    )
  })
}
if (import.meta.main) pane(process.argv[2])
