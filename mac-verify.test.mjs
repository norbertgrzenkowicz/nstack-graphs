import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createEngine } from './engine.mjs'
import { macProfile, verifyMac } from './mac-verify.mjs'

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mac-runner-'))
  const source = join(dir, 'source')
  const state = join(dir, 'state')
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: source, encoding: 'utf8' },
    ).trim()
  mkdirSync(source)
  git('init', '-q')
  writeFileSync(join(source, 'tracked'), 'original')
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const tree = git('rev-parse', 'HEAD^{tree}')
  writeFileSync(join(source, 'tracked'), 'edited')
  git('add', '.')
  const edited = git('write-tree')
  git('restore', '--staged', '--worktree', 'tracked')
  const saved = { ...process.env }
  const file = join(dir, 'profiles.json')
  const profile = {
    project: 'MacBook:~/Projects/test',
    graphId: 'craft',
    version: 1,
    base,
    targets: ['verify', 'verify-ios'],
    steps: {
      capture: { phase: 'before', trees: [tree], required: ['ios-/answer.png'] },
      build: { phase: 'after', trees: [edited], required: ['ios-/answer.png'] },
    },
  }
  writeFileSync(file, JSON.stringify([profile]))
  Object.assign(process.env, {
    NSTACK_MAC_RUNNERS: file,
    NSTACK_MAC_HOST: 'test-mac',
    NSTACK_HARNESSES: 'opencode',
    NSTACK_REX: '0',
    PATH: `${dir}:${process.env.PATH}`,
  })
  const marker = join(dir, 'called')
  writeFileSync(
    join(dir, 'ssh'),
    `#!${process.execPath}
    const assert=require('node:assert/strict')
    assert.equal(process.argv.at(-2),'test-mac')
    assert.ok(process.argv.includes('StrictHostKeyChecking=yes'))
    require('node:fs').appendFileSync(${JSON.stringify(marker)},'x')
    if (process.env.MODE==='offline') process.exit(255)
    const pack=require('node:fs').readFileSync(0)
    assert.equal(pack.toString('ascii',0,4),'PACK')
    if (process.env.MODE==='missing') process.exit(0)
    const name=process.env.MODE==='escape'?'../leak.png':'ios-/answer.png'
    console.log(JSON.stringify([name,'${png}']))
    if (process.env.MODE==='failedCheck' && require('node:fs').readFileSync(${JSON.stringify(marker)},'utf8')==='xx') {
      console.error('--- FAIL: TestTimeout\\nfailed MacBook targets: check')
      process.exitCode = 1
    }
  `,
    { mode: 0o700 },
  )
  writeFileSync(
    join(dir, 'opencode'),
    `#!${process.execPath}
    const fs=require('node:fs'),assert=require('node:assert/strict')
    if(process.argv[2]==='api') {
      console.log(JSON.stringify({data:[{enabled:true,providerID:'test',id:'chat',name:'test',type:'chat',variants:[]}]}))
      process.exit(0)
    }
    const prompt=process.argv.at(-1)
    const inspect=id=>{
      const path='.nstack-proof-'+id+'/ios-/answer.png'
      assert.equal(fs.readFileSync(path).toString('base64'),'${png}')
      assert.throws(()=>fs.writeFileSync(path,'tamper'),{code:'EROFS'})
      assert.ok(prompt.includes('.nstack-proof-'+id+'/'))
    }
    inspect('capture')
    let text='ok'
    if(prompt.includes('Step: capture')) assert.throws(()=>fs.writeFileSync('tracked','bad'),{code:'EROFS'})
    if(prompt.includes('Step: build')) fs.writeFileSync('tracked','edited')
    if(prompt.includes('Step: qa')) {
      inspect('build')
      assert.equal(fs.readFileSync('tracked','utf8'),'edited')
      assert.equal(fs.existsSync('var/proof'),false)
      text=JSON.stringify({passed:true,output:'opened both images'})
    }
    console.log(JSON.stringify({type:'text',part:{text}}))
  `,
    { mode: 0o700 },
  )
  const graph = {
    id: 'craft',
    name: 'Craft',
    version: 1,
    nodes: ['capture', 'build', 'qa'].map((id) => ({
      id,
      label: id,
      kind: id === 'qa' ? 'test' : 'agent',
      harness: 'opencode',
      model: 'test/chat',
      prompt: 'inspect',
    })),
    edges: [
      { source: 'capture', target: 'build' },
      { source: 'build', target: 'qa' },
    ],
  }
  const engine = createEngine(state)
  t.after(() => {
    engine.close()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    rmSync(dir, { recursive: true, force: true })
  })
  async function settled(run = engine.start(graph, 'Native proof', profile.project, source)) {
    const end = Date.now() + 10000
    while (run.status === 'running' && Date.now() < end) {
      await delay(25)
      run = engine.get(run.id)
    }
    return run
  }
  return { dir, source, tree, profile, marker, settled, engine, file }
}

test('pinned MacBook proof reaches the disposable QA clone read-only across a restart', async (t) => {
  const { source, profile, marker, settled, engine, file } = fixture(t)
  const run = await settled()
  assert.equal(run.status, 'passed', JSON.stringify(run.steps))
  assert.equal(run.steps.qa.output, 'opened both images')
  assert.equal(readFileSync(join(source, 'tracked'), 'utf8'), 'original')
  profile.runId = run.id
  profile.steps.build.resumeAttempt = 1
  writeFileSync(file, JSON.stringify([profile]))
  const resumed = await settled(engine.action(run.id, { action: 'restart', nodeId: 'capture' }))
  assert.equal(resumed.status, 'passed', JSON.stringify(resumed.steps))
  assert.equal(resumed.steps.qa.attempts, 2)
  assert.equal(readFileSync(marker, 'utf8'), 'xxxx')
})

for (const [mode, message] of [
  ['offline', /MacBook unavailable/],
  ['missing', /Missing required/],
  ['escape', /Invalid MacBook proof path/],
]) {
  test(`Mac verification stops before build for ${mode}`, async (t) => {
    const { dir, settled } = fixture(t)
    process.env.MODE = mode
    const run = await settled()
    assert.equal(run.status, 'failed')
    assert.match(run.steps.capture.output, message)
    assert.equal(run.steps.build.attempts, 0)
    assert.equal(existsSync(join(dir, 'state', 'proof', 'leak.png')), false)
  })
}

test('a failed post-build check returns the handoff and partial proof without passing QA', async (t) => {
  const { settled, engine, marker, profile } = fixture(t)
  process.env.MODE = 'failedCheck'
  const run = await settled()
  assert.equal(run.status, 'failed')
  assert.equal(run.steps.qa.attempts, 0)
  assert.equal(readFileSync(marker, 'utf8'), 'xx')
  const output = run.steps.build.output
  assert.ok(output.includes(profile.steps.build.trees[0]))
  assert.match(output, /TestTimeout/)
  assert.match(output, /Unverified agent output:\s+ok/)
  const path = output.match(/Partial proof: (.+) \(/)[1]
  assert.ok(existsSync(join(path, 'ios-/answer.png')))
  assert.ok(!existsSync(join(path, 'manifest.json')))
  const changes = engine.changes(run.id, 'build', 1)
  assert.equal(changes.tip, null)
  assert.match(changes.patch, /\+edited/)
})

test('only the authorized Mac project, graph, base and tree can execute remotely', async (t) => {
  const { source, profile, dir, marker } = fixture(t)
  const run = { project: profile.project, graphId: 'craft', graph: { version: 1 } }
  assert.equal(macProfile(run, { discovered: false }), undefined)
  assert.equal(
    macProfile({ ...run, project: 'Linux:~/Projects/test' }, { discovered: true }),
    undefined,
  )
  assert.throws(
    () => macProfile(run, { discovered: true, base: '0'.repeat(40) }),
    /pinned revision/,
  )
  await assert.rejects(
    verifyMac({
      cwd: source,
      tree: '0'.repeat(40),
      profile,
      step: profile.steps.build,
      dest: join(dir, 'proof'),
    }),
    /needs operator authorization/,
  )
  assert.equal(existsSync(marker), false)
})
