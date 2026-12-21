#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { stripVTControlCharacters } from 'node:util'
import { z } from 'zod'

const profile = z
  .object({
    host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9@._-]*$/),
    scheme: z.string().regex(/^[\w][\w .()+-]*$/),
    destination: z.string().regex(/^platform=(macOS|iOS Simulator)(,[\w =.()-]+)*$/),
    action: z.enum(['build', 'test']),
  })
  .strict()

async function check() {
  const { node } = JSON.parse(readFileSync(0, 'utf8'))
  const project = process.env.NSTACK_RUN_PROJECT
  const profiles = JSON.parse(process.env.NSTACK_XCODE || '{}')
  if (
    node.kind !== 'test' ||
    !project ||
    !Object.hasOwn(profiles, project) ||
    process.env.NSTACK_READ_ONLY !== '1'
  )
    throw Error('Select a configured Xcode project and a test step')
  const { host, scheme, destination, action } = profile.parse(profiles[project])
  const remote = `set -eu
    work=$(mktemp -d /tmp/nstack-xcode.XXXXXXXX)
    trap 'rm -rf "$work"' EXIT
    mkdir "$work/src"
    cd "$work/src"
    tar -xf -
    xcodebuild -quiet -scheme '${scheme}' -destination '${destination}' -derivedDataPath "$work/build" CODE_SIGNING_ALLOWED=NO ${action}`
  console.error(`Xcode ${action} · ${scheme} · ${destination}`)
  const archive = spawn('git', ['archive', '--format=tar', 'HEAD'])
  const ssh = spawn('ssh', [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    host,
    remote,
  ])
  const exits = Promise.all([
    once(archive, 'close'),
    once(ssh, 'close'),
    pipeline(archive.stdout, ssh.stdin),
  ])
  let tail = '',
    budget = 48000
  for (const stream of [archive.stderr, ssh.stdout, ssh.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => {
      const clean = stripVTControlCharacters(chunk)
      tail = (tail + clean).slice(-2000)
      budget -= Buffer.byteLength(clean)
      if (budget >= 0) process.stderr.write(clean)
    })
  }
  const [[gitCode], [code]] = await exits
  const passed = gitCode === 0 && code === 0
  return {
    passed,
    output: `Xcode ${action} ${passed ? 'passed' : 'failed'}: ${scheme} (${destination}).\n${tail.trim()}`,
  }
}

check()
  .then((verdict) => console.log(JSON.stringify(verdict)))
  .catch((error) => {
    console.error(error instanceof z.ZodError ? 'Invalid Xcode profile' : error.message)
    process.exitCode = 1
  })
