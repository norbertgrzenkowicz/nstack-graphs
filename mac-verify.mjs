import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, matchesGlob } from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { stripVTControlCharacters } from 'node:util'
import { z } from 'zod'

const hash = z.string().regex(/^[a-f0-9]{40}$/)
const name = z.string().regex(/^[\w][\w.-]*$/)
const profileSchema = z
  .object({
    project: z.string().startsWith('MacBook:~/'),
    graphId: name,
    version: z.number().int().positive(),
    runId: name.optional(),
    base: hash,
    timeoutMs: z.number().int().positive().max(2147483647).optional(),
    npmCi: name.optional(),
    targets: z.array(name).min(1),
    steps: z.record(
      name,
      z
        .object({
          phase: z.enum(['before', 'after']),
          trees: z.array(hash).min(1),
          required: z.array(z.string().min(1)).min(1),
          resumeAttempt: z.number().int().positive().optional(),
        })
        .strict(),
    ),
  })
  .strict()

export function macProfile(run, project) {
  const file = process.env.NSTACK_MAC_RUNNERS
  if (!file || !project.discovered || !run.project.startsWith('MacBook:~/')) return
  const profiles = z.array(profileSchema).parse(JSON.parse(readFileSync(file, 'utf8')))
  const matches = profiles.filter(
    (p) =>
      p.project === run.project && p.graphId === run.graphId && (!p.runId || p.runId === run.id),
  )
  if (!matches.length) return
  if (
    matches.length !== 1 ||
    matches[0].base !== project.base ||
    matches[0].version !== run.graph.version
  )
    throw Error('MacBook verification requires one profile for this pinned revision')
  for (const id of Object.keys(matches[0].steps)) {
    if (!run.graph.nodes.some((node) => node.id === id && node.kind === 'agent' && node.harness))
      throw Error(`MacBook profile requires a bundled capture agent: ${id}`)
  }
  return matches[0]
}

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
export function verifyCaptures(files, required) {
  for (const pattern of required)
    if (!files.some((file) => /\.(png|jpe?g)$/i.test(file) && matchesGlob(file, pattern)))
      throw Error(`Missing required MacBook capture: ${pattern}`)
}

export async function verifyMac({ cwd, tree, profile, step, dest }, log = console.error) {
  const host = process.env.NSTACK_MAC_HOST
  if (!host || !/^[a-zA-Z0-9][a-zA-Z0-9@._-]*$/.test(host)) throw Error('MacBook host unavailable')
  if (!hash.safeParse(tree).success || !step.trees.includes(tree))
    throw Error(`MacBook tree ${tree} needs operator authorization`)
  const entries = execFileSync('git', ['ls-tree', '-r', '-z', tree], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (entries.split('\0').some((entry) => entry && !/^100(644|755) blob /.test(entry)))
    throw Error('MacBook verification requires regular files only')
  mkdirSync(dest, { mode: 0o700 })
  const script = readFileSync(new URL('./mac-verify.py', import.meta.url), 'utf8')
  const params = JSON.stringify({ targets: profile.targets, npmCi: profile.npmCi })
  const remote = `exec /usr/bin/python3 -c ${quote(script)} ${tree} ${quote(params)}`
  const ssh = spawn('ssh', [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ServerAliveInterval=20',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    'ForwardAgent=no',
    host,
    remote,
  ])
  const archive = spawn('git', ['pack-objects', '--stdout', '--revs'], { cwd })
  archive.stdin.on('error', () => {}).end(tree + '\n')
  let tail = ''
  const failures = []
  for (const stream of [ssh.stderr, archive.stderr])
    stream.setEncoding('utf8').on('data', (chunk) => {
      tail = (tail + stripVTControlCharacters(chunk)).slice(-1600)
      for (const line of chunk.split('\n')) {
        if (/^(MacBook:|Xcode )/.test(line)) log(line)
        if (
          /^(--- FAIL|FAIL\s|.*error: |✖ |Error: |not ok |make.*\*\*\*)/.test(line) &&
          failures.length < 10
        )
          failures.push(line.slice(0, 200))
      }
    })
  const files = []
  async function collect() {
    let bytes = 0
    for await (const line of createInterface({ input: ssh.stdout })) {
      const [file, encoded] = JSON.parse(line)
      if (
        !file
          .split('/')
          .every((part) => part && part !== '.' && part !== '..' && !/[\x00-\x1f\\]/.test(part)) ||
        !/\.(png|jpe?g|xml|json)$/i.test(file)
      )
        throw Error('Invalid MacBook proof path')
      const data = Buffer.from(encoded, 'base64')
      bytes += data.length
      if (bytes > 160 * 1024 * 1024 || files.length >= 4096) throw Error('MacBook proof too large')
      if (
        /\.png$/i.test(file) &&
        (data.length < 45 ||
          data.readUInt32BE() !== 0x89504e47 ||
          data.toString('ascii', data.length - 8, data.length - 4) !== 'IEND')
      )
        throw Error('Invalid PNG capture')
      if (
        /\.jpe?g$/i.test(file) &&
        (data.length < 4 ||
          data.readUInt16BE() !== 0xffd8 ||
          data.readUInt16BE(data.length - 2) !== 0xffd9)
      )
        throw Error('Invalid JPEG capture')
      const path = join(dest, file)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
      files.push(file)
    }
  }
  try {
    const [[code], [packed], error] = await Promise.all([
      once(ssh, 'close'),
      once(archive, 'close'),
      pipeline(archive.stdout, ssh.stdin).catch((error) => error),
      collect(),
    ])
    if (code === 255)
      throw Error('MacBook unavailable. Check SSH connectivity and host authorization.')
    if (code !== 0 || packed !== 0 || error)
      throw Error(
        `MacBook verification failed for ${tree}. Partial proof: ${dest} (${files.length} files)\n${failures.join('\n')}\n${tail.trim()}`,
      )
    verifyCaptures(files, step.required)
    writeFileSync(
      join(dest, 'manifest.json'),
      JSON.stringify({ tree, targets: profile.targets, files }, null, 2),
      { flag: 'wx' },
    )
    return files
  } finally {
    ssh.kill()
    archive.kill()
  }
}
