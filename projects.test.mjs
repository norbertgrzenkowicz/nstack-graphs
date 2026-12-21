import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createProjects } from './projects.mjs'
import { createWorkspaces } from './workspaces.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'graphs-catalog-'))
  const local = join(dir, 'linux')
  const remote = join(dir, 'mac')
  const state = join(dir, 'state')
  const env = { ...process.env }
  t.after(() => {
    for (const key of [
      'HOME',
      'PATH',
      'NSTACK_PROJECT_DISCOVERY',
      'NSTACK_MAC_HOST',
      'NSTACK_PROJECTS',
    ]) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  for (const path of [join(local, 'Projects'), join(local, 'projects'), join(remote, 'Projects')])
    mkdirSync(path, { recursive: true })
  symlinkSync('Projects', join(remote, 'projects'))
  writeFileSync(
    join(dir, 'ssh'),
    `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "test-mac" ]; do shift; done
shift
export HOME="${remote}"
test -d "$HOME" || exit 1
exec sh -c "$*"
`,
    { mode: 0o700 },
  )
  Object.assign(process.env, {
    HOME: local,
    PATH: `${dir}:${env.PATH}`,
    NSTACK_PROJECT_DISCOVERY: '1',
    NSTACK_MAC_HOST: 'test-mac',
    NSTACK_PROJECTS: '{}',
  })
  return { local, remote, state, catalog: createProjects(state, () => []) }
}

test('refresh sees additions, renames, removals, separate case-sensitive roots and offline hosts', async (t) => {
  const { local, remote, state, catalog } = fixture(t)
  const names = async () => (await catalog.list()).items.map((item) => item.id).sort()
  assert.deepEqual(await names(), [])
  for (const home of [local, remote]) mkdirSync(join(home, 'Projects', 'app'))
  mkdirSync(join(local, 'projects', 'app'))
  assert.deepEqual(await names(), [
    'Linux:~/Projects/app',
    'Linux:~/projects/app',
    'MacBook:~/Projects/app',
  ])
  assert.ok(!existsSync(state))
  renameSync(join(local, 'Projects', 'app'), join(local, 'Projects', 'new'))
  rmSync(join(local, 'projects', 'app'), { recursive: true })
  renameSync(remote, remote + '-offline')
  assert.deepEqual(await names(), ['Linux:~/Projects/new'])
  assert.match((await catalog.list()).warnings[0], /MacBook/)
  await assert.rejects(catalog.source('Linux:~/Projects/app'), /Unknown project/)
  await assert.rejects(catalog.source('Linux:~/Projects/../new'), /Unknown project/)
  await assert.rejects(catalog.source('MacBook:~/Projects/app'), /unavailable/)
})

test('remote Git and plain folders yield isolated worktrees from the selected snapshot', async (t) => {
  const { state, remote, local, catalog } = fixture(t)
  const ws = createWorkspaces(state)
  const request = { node: { kind: 'agent', id: 'a' }, attempt: 1 }
  for (const [machine, home, name, isGit] of [
    ['MacBook', remote, 'repo', true],
    ['Linux', local, 'folder', false],
    ['MacBook', remote, "Mac's files", false],
  ]) {
    const path = join(home, 'Projects', name)
    mkdirSync(path)
    writeFileSync(join(path, 'file'), 'original')
    writeFileSync(join(path, '.env'), 'local')
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: path, stdio: 'pipe' },
      )
    if (isGit) {
      git('init')
      git('add', 'file')
      git('commit', '-m', 'Initial')
      writeFileSync(join(path, 'file'), 'dirty')
    }
    const project = `${machine}:~/Projects/${name}`
    const run = { id: name, project, graph: { edges: [] } }
    ws.init(run, await catalog.source(project))
    const { cwd } = ws.prepare(run, request)
    assert.equal(readFileSync(join(cwd, 'file'), 'utf8'), 'original')
    assert.ok(!existsSync(join(cwd, '.env')))
    writeFileSync(join(cwd, 'file'), 'worker')
    assert.match(ws.finish(run, request, true).diff, /\+worker/)
    assert.equal(readFileSync(join(path, 'file'), 'utf8'), isGit ? 'dirty' : 'original')
    writeFileSync(join(path, 'file'), 'next')
    if (isGit) git('commit', '-am', 'Next')
    const next = { ...run, id: name + '-next' }
    ws.init(next, await catalog.source(project))
    assert.equal(readFileSync(join(ws.prepare(next, request).cwd, 'file'), 'utf8'), 'next')
    assert.equal(
      readFileSync(join(ws.prepare(run, { ...request, attempt: 2 }).cwd, 'file'), 'utf8'),
      'original',
    )
  }
})
