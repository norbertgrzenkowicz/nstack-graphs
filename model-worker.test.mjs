import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

const worker = fileURLToPath(new URL('./model-worker.mjs', import.meta.url))
const verdict = '{"passed":false,"output":"one regression"}'

function fixture(t, selection, script) {
  const dir = mkdtempSync(join(tmpdir(), 'worker test '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const route = typeof selection === 'object' ? selection : { harness: 'opencode', model: selection }
  writeFileSync(
    join(dir, route.harness),
    `#!${process.execPath}
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    const send = event => console.log(JSON.stringify(event))
    const verdict = ${JSON.stringify(verdict)}
    ${script}`,
    { mode: 0o755 },
  )
  const env = {
    HOME: dir,
    PATH: `${dir}:/usr/bin`,
    NSTACK_WORKSPACE: dir,
  }
  const input = JSON.stringify({
    node: {
      kind: 'test',
      label: 'check',
      prompt: 'private task',
      ...route,
    },
  })
  const run = (extra = {}) =>
    spawnSync(process.execPath, [worker], {
      input,
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 5000,
    })
  return { dir, env, input, run }
}

test('OpenCode progress reaches stderr before provider completion, without private fields', async (t) => {
  const { dir, input, env } = fixture(
    t,
    'local/model',
    `
    assert.ok(args.includes('json'))
    console.error('private log')
    send({type:'reasoning',part:{text:'private reasoning'}})
    send({type:'tool_use',part:{tool:'bash',state:{input:{command:'npm test'},output:'3 passed'}}})
    send({type:'tool_use',part:{tool:'apply_patch',state:{input:{patchText:'*** Update File: app.js\\n+private body'}}}})
    send({type:'tool_use',part:{tool:'bash',state:{input:{command:'echo API_KEY=private'},output:'Bearer private'}}})
    send({type:'text',part:{text:'Checking results'}})
    const timer = setInterval(() => {
      if (!fs.existsSync('continue')) return
      clearInterval(timer)
      send({type:'step_start'})
      send({type:'text',part:{text:verdict}})
    }, 10)
    setTimeout(() => process.exit(1), 3000).unref()
  `,
  )
  const child = spawn(worker, { env })
  const closed = once(child, 'close')
  child.stdin.end(input)
  let log = '',
    out = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  child.stderr.on('data', (chunk) => {
    log += chunk
    if (log.includes('Checking results')) writeFileSync(join(dir, 'continue'), '')
  })
  assert.equal((await closed)[0], 0, log)
  assert.match(log, /\x1b\[\d+m/)
  assert.match(log, /npm test.*\n.*3 passed/)
  assert.match(log, /app\.js/)
  assert.doesNotMatch(log, /private|tool_use|reasoning/)
  assert.equal(out, verdict + '\n')
})

test('Claude Code gets its model, effort and prompt without passing tool activity as a verdict', (t) => {
  const { run } = fixture(
    t,
    { harness: 'claude', model: 'sonnet', effort: 'xhigh' },
    `
    assert.equal(args[args.indexOf('--model')+1],'sonnet')
    assert.equal(args[args.indexOf('--effort')+1],'xhigh')
    assert.ok(!args.includes('acceptEdits'))
    assert.match(fs.readFileSync(0,'utf8'), /private task/)
    send({type:'assistant',message:{content:[{type:'text',text:'Checking'}]}})
    send({type:'result',subtype:'success',result:verdict})
  `,
  )
  const result = run()
  assert.equal(result.stdout, verdict + '\n', result.stderr)
})

test('Codex uses stdin and emits only the final message', (t) => {
  const { run } = fixture(
    t,
    { harness: 'codex', model: '' },
    `
    assert.ok(args.includes('--json') && args.includes('read-only'))
    assert.match(fs.readFileSync(0,'utf8'), /private task/)
    send({type:'item.completed',item:{type:'agent_message',text:'Starting'}})
    send({type:'item.started',item:{type:'command_execution',command:'node --test'}})
    send({type:'item.completed',item:{type:'command_execution',exit_code:1,aggregated_output:'1 failed'}})
    send({type:'item.completed',item:{type:'file_change',changes:[{kind:'update',path:'x.js'}]}})
    send({type:'item.completed',item:{type:'agent_message',text:verdict}})
  `,
  )
  const result = run()
  assert.equal(result.stdout, verdict + '\n', result.stderr)
  assert.match(result.stderr, /node --test.*\n.*1 failed.*\n.*x.js/)
})

test('AGY shows assistant tools and uses the terminal result only', (t) => {
  const { run } = fixture(
    t,
    { harness: 'agy', model: 'local' },
    `
    assert.equal(args[args.indexOf('--output-format')+1], 'stream-json')
    send({type:'system',prompt:'private'})
    send({type:'assistant',message:{content:[{type:'thinking',thinking:'private'},{type:'tool_use',name:'run_command',input:{CommandLine:'git status'}}]}})
    send({type:'result',subtype:'success',result:verdict})
  `,
  )
  const result = run()
  assert.equal(result.stdout, verdict + '\n', result.stderr)
  assert.match(result.stderr, /git status/)
  assert.doesNotMatch(result.stderr, /private/)
})

test('malformed streams and provider failures cannot pass a gate', (t) => {
  for (const fail of ['console.log("private")', 'process.exit(2)', 'send({type:"error"})']) {
    const { run } = fixture(t, 'local', `send({type:'text',part:{text:verdict}}); ${fail}`)
    const result = run()
    assert.equal(result.status, 75)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /private/)
  }
})

test('real bubblewrap protects linked checkout and main project while allowing config writes', (t) => {
  const { dir, run } = fixture(
    t,
    'local',
    `
    const write = file => fs.writeFileSync(file, 'change')
    const blocked = file => assert.throws(() => write(file), {code:'EROFS'})
    if (process.env.NSTACK_TEST_CWD) {
      assert.equal(process.cwd(), process.env.NSTACK_TEST_CWD)
      assert.equal(require('node:path').dirname(process.env.TMPDIR), process.cwd())
      write(process.env.TMPDIR + '/scratch')
      fs.mkdirSync('var')
      write('var/result')
      blocked('.git/config')
      process.chdir(process.env.NSTACK_STEP_CWD)
    }
    assert.equal(process.cwd(), process.env.NSTACK_STEP_CWD)
    blocked(process.env.HOME + '/main/tracked')
    blocked(process.env.HOME + '/state/runs.sqlite')
    assert.ok(!fs.existsSync(process.env.HOME + '/.ssh/example'))
    assert.equal(process.env.SSH_AUTH_SOCK,undefined)
    if (process.env.NSTACK_READ_ONLY === '1') {
      blocked('tracked')
      blocked('new')
      blocked('/proc/self/cwd/tracked')
    } else write('new')
    write(process.env.HOME + '/.config/state')
    send({type:'text',part:{text:verdict}})
  `,
  )
  const main = join(dir, 'main')
  const step = join(realpathSync(dir), 'state', 'step')
  mkdirSync(main)
  mkdirSync(join(dir, '.config'))
  mkdirSync(join(dir, 'state'))
  mkdirSync(join(dir, '.ssh'))
  writeFileSync(join(dir, '.ssh/example'), 'hidden')
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: main, stdio: 'pipe' },
    )
  git('init')
  writeFileSync(join(main, 'tracked'), 'original')
  git('add', 'tracked')
  git('commit', '-m', 'base')
  git('worktree', 'add', '--detach', step)
  const build = `${step}-test`
  git('clone', '--no-local', step, build)
  const built = run({
    NSTACK_STEP_CWD: step,
    NSTACK_READ_ONLY: '1',
    NSTACK_STATE_DIR: join(dir, 'state'),
    NSTACK_TEST_CWD: build,
  })
  assert.equal(built.status, 0, built.stderr)
  assert.ok(existsSync(join(build, 'var/result')))
  assert.ok(!existsSync(join(step, 'var')))
  for (const mode of ['1', '0']) {
    const result = run({
      NSTACK_STEP_CWD: step,
      NSTACK_READ_ONLY: mode,
      NSTACK_STATE_DIR: join(dir, 'state'),
      SSH_AUTH_SOCK: '/example',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(join(step, 'new')), mode === '0')
    assert.ok(existsSync(join(dir, '.config/state')))
  }
})

test('invalid overrides and missing sandbox fail closed', (t) => {
  const { dir, run } = fixture(t, 'local', `fs.writeFileSync('ran', '')`)
  const invalid = run({ NSTACK_STEP_CWD: dir, NSTACK_READ_ONLY: '1', NSTACK_TEST_CWD: dir })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /Invalid test checkout/)
  for (const cwd of ['relative', dir]) {
    const result = run({ NSTACK_STEP_CWD: cwd, NSTACK_READ_ONLY: '1', PATH: dir })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /absolute|bwrap/)
    assert.ok(!existsSync(join(dir, 'ran')))
  }
})

test('Xcode refuses unconfigured projects, editing steps and invalid profiles before SSH', () => {
  const profile = {
    host: 'build-mac',
    scheme: 'Example',
    action: 'build',
    destination: 'platform=macOS',
  }
  for (const [kind, project, scheme] of [
    ['agent', 'app', 'Example'],
    ['test', 'other', 'Example'],
    ['test', 'app', "Example'"],
  ]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'xcode-worker.mjs')], {
      env: {
        PATH: '',
        NSTACK_RUN_PROJECT: project,
        NSTACK_READ_ONLY: '1',
        NSTACK_XCODE: JSON.stringify({ app: { ...profile, scheme } }),
      },
      input: JSON.stringify({ node: { kind } }),
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /configured Xcode project|Invalid Xcode profile/)
    assert.equal(result.stdout, '')
  }
})
