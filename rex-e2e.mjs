import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createApp } from './server.mjs'
import { installHarnesses } from './harness-fixture.mjs'
import { installSkills } from './skill-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'graphs-rex-'))
const project = join(dir, 'demo')
const worker = join(dir, 'worker')
const session = `Graphs QA ${crypto.randomUUID()}`
const rex = (...args) => execFileSync('rex', args, { encoding: 'utf8', stdio: 'pipe' })
async function expectBlocks(ids) {
  const deadline = Date.now() + 5000
  for (;;) {
    const { blocks } = JSON.parse(rex('block', 'ls', '-s', session, '--json'))
    const actual = blocks.map((block) => block.block_id).sort()
    if (Date.now() >= deadline || JSON.stringify(actual) === JSON.stringify(ids)) {
      assert.deepEqual(actual, ids)
      return
    }
    await delay(50)
  }
}
const git = (...args) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
    cwd: dir,
    stdio: 'pipe',
    encoding: 'utf8',
  })
git('init', project)
git(
  '-C',
  project,
  '-c',
  'user.name=Test',
  '-c',
  'user.email=test@example.com',
  'commit',
  '--allow-empty',
  '-m',
  'Start',
)
writeFileSync(
  worker,
  `#!${process.execPath}
const fs = require('node:fs')
const {node,attempt,task}=JSON.parse(fs.readFileSync(0,'utf8'))
console.error('\\x1b[32mReading project\\x1b[0m')
for(let line=1;line<=120;line++)console.error('Progress '+line)
if(node.kind==='review'){
  console.log(JSON.stringify({passed:fs.existsSync('a') && fs.existsSync('b') && process.env.NSTACK_READ_ONLY==='1',output:'Both files present'}))
}else{
  fs.writeFileSync(node.id,'new content '+attempt)
  const release=${JSON.stringify(dir)}+'/'+task
  const wait=setInterval(()=>{
    if(!fs.existsSync(release+node.id))return
    clearInterval(wait)
    console.log('## Done '+attempt+'\\n\\n| File | Result |\\n| --- | --- |\\n| '+node.id+' | OK |')
  },50)
}`,
  { mode: 0o700 },
)
Object.assign(process.env, {
  NSTACK_REX: '1',
  NSTACK_REX_SESSION: session,
  NSTACK_GRAPH_WORKERS: JSON.stringify({ local: { path: worker, timeoutMs: 20000 } }),
  NSTACK_PROJECTS: JSON.stringify({ demo: project }),
})
installHarnesses(dir)
installSkills(dir)
const app = createApp(join(dir, 'state'))
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
})
const errors = []
async function api(path, body) {
  const res = await fetch(
    `${origin}/api/${path}`,
    body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  const data = await res.json()
  assert.ok(res.ok, JSON.stringify(data))
  return data
}
try {
  const g = await api('graphs', {
    name: 'Pane test',
    nodes: ['a', 'b', 'review'].map((id, i) => ({
      id,
      label: id,
      kind: i === 2 ? 'review' : 'agent',
      prompt: 'work',
      model: 'local',
      x: i * 250,
      y: 0,
    })),
    edges: ['a', 'b'].map((source) => ({
      id: 'edge' + source,
      source,
      target: 'review',
      label: '',
    })),
  })
  const page = await browser.newPage({ viewport: { width: 1340, height: 830 } })
  page.on('pageerror', (err) => errors.push(err.message))
  page.setDefaultTimeout(7500)
  page.on('dialog', (d) => d.accept())
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const tab = (name) => page.getByRole('tab', { name, exact: true }).click()
  await page.goto(origin)
  await page.getByText('Pane test', { exact: true }).first().click()
  await click('Start a run')
  await page.getByRole('combobox', { name: 'Project' }).selectOption('demo')
  await page.getByLabel('Task', { exact: true }).fill('release')
  await page.getByText('Preview skills', { exact: true }).click()
  await page.locator('.skill-step').first().waitFor()
  await click('Start run')
  await page.waitForSelector('.runs-block [data-status="running"]')
  await page.locator('.react-flow__node[data-id="a"]').click()
  await page.waitForSelector('.session canvas')
  await page
    .locator('.session-reader')
    .filter({ hasText: 'Reading project' })
    .waitFor({ state: 'attached' })
  const [run] = await api(`graphs/${g.id}/runs`)
  const attempt = `runs/${run.id}/steps/a/1`
  const live = await api(attempt)
  assert.ok(live.live && live.pane)
  assert.match(live.vt, /\x1b\[/)
  const screen = page.locator('.session-screen')
  const follow = page.getByRole('button', { name: 'Follow' })
  await page.waitForFunction(() => {
    const view = document.querySelector('.session-screen')
    return view && view.scrollHeight > view.clientHeight
  })
  assert.equal(await screen.evaluate((el) => el.scrollTop), 0)
  await follow.click()
  await page.waitForFunction(() => {
    const view = document.querySelector('.session-screen')
    return view.scrollTop > 0 && view.scrollTop + view.clientHeight >= view.scrollHeight - 1
  })
  await click('Close session')
  const b = await api(`runs/${run.id}/steps/b/1`)
  assert.equal(live.pane.windowId, b.pane.windowId)
  assert.notEqual(live.pane.blockId, b.pane.blockId)
  writeFileSync(join(dir, 'releasea'), '')
  await expectBlocks([b.pane.blockId])
  assert.ok((await api(`runs/${run.id}/steps/b/1`)).live)
  writeFileSync(join(dir, 'releaseb'), '')
  await page.waitForSelector('.runs-block [data-status="passed"]')
  await expectBlocks([])
  assert.equal(git('-C', project, 'status', '--porcelain'), '')
  await page.locator('.react-flow__node[data-id="a"]').click()
  await page.waitForSelector('.session table')
  await tab('Changes')
  await page.getByText('+new content 1', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.runs-step .runs-row').first().click()
  assert.doesNotMatch(await page.locator('.runs-inspect').innerText(), /Result|Done 1/)
  await click('Rerun branch')
  await page.waitForSelector('.runs-block [data-status="running"]')
  await page.waitForSelector('.runs-block [data-status="passed"]')
  await page.locator('.runs-step .runs-row').first().click()
  await click('Open session')
  await page.getByLabel('Attempt', { exact: true }).selectOption('1')
  await page.getByRole('heading', { name: 'Done 1' }).waitFor()
  const other = await api(`graphs/${g.id}/runs`, { task: 'cancel', project: 'demo' })
  assert.equal(await page.locator('.session header h2').innerText(), 'Run #1 · a')
  assert.equal(other.runNumber, 2)
  const otherPath = `runs/${other.id}/steps/a/1`
  const secondPage = await browser.newPage({
    viewport: { width: 390, height: 830 },
    isMobile: true,
    hasTouch: true,
  })
  secondPage.setDefaultTimeout(7500)
  await secondPage.goto(origin)
  await secondPage.getByRole('button', { name: 'Runs', exact: true }).click()
  await secondPage.locator('.runs-row').filter({ hasText: 'cancel' }).first().click()
  await secondPage.getByRole('heading', { name: 'Run #2' }).waitFor()
  await secondPage.locator('.runs-step .runs-row').first().click()
  await secondPage.getByRole('button', { name: 'Open session' }).click()
  await secondPage
    .locator('.session-reader')
    .filter({ hasText: 'Reading project' })
    .waitFor({ state: 'attached' })
  const second = await api(otherPath)
  assert.ok(second.pane, JSON.stringify(second))
  assert.equal(second.pane.sessionId, live.pane.sessionId)
  assert.notEqual(second.pane.windowId, live.pane.windowId)
  await api(`runs/${other.id}`, { action: 'cancel' })
  await expectBlocks([])
  const archive = await api(attempt)
  assert.match(archive.vt, /Done 1/)
  assert.match(archive.diff, /new content 1/)
  assert.ok(!archive.live && !archive.pane)
  const interrupted = await api(otherPath)
  assert.match(interrupted.vt, /Reading project/)
  assert.match(interrupted.diff, /new content/)
  await page.setViewportSize({ width: 390, height: 830 })
  await tab('Terminal')
  await page.waitForSelector('.session canvas')
  assert.equal(await follow.getAttribute('aria-pressed'), 'false')
  assert.equal(await screen.evaluate((el) => el.scrollTop), 0)
  await click('Search terminal')
  await page.getByLabel('Filter terminal lines').fill('reading')
  assert.equal(await page.locator('.session-logs').innerText(), 'Reading project')
  assert.equal(await page.locator('.session').evaluate((el) => el.offsetWidth), 390)
  const fallback = await api('graphs', {
    name: 'Fallback test',
    nodes: [
      {
        ...g.nodes[0],
        skills: { mode: 'pinned', pins: ['layout'] },
        harness: 'claude',
        model: 'opus',
        effort: 'high',
        backups: [
          { harness: 'codex', model: 'codex-test', effort: 'high' },
          { harness: 'opencode', model: 'test/chat', effort: 'low' },
        ],
      },
    ],
    edges: [],
  })
  const start = await api(`graphs/${fallback.id}/runs`, { task: 'fallback', project: 'demo' })
  await page.setViewportSize({ width: 1340, height: 830 })
  await page.reload()
  await page.getByText('Fallback test', { exact: true }).first().click()
  await click('Runs')
  await page.locator('.runs-list .runs-row').first().click()
  await page.waitForSelector('.runs-block [data-status="passed"]')
  await page.locator('.runs-step .runs-row').first().click()
  await page.getByText(/Backup 2 · OpenCode/).waitFor()
  await click('Open session')
  await page.locator('.session-skills summary').click()
  await page.locator('.session-skills .skill-plan').filter({ hasText: 'layout Pinned' }).waitFor()
  await page.getByLabel('Attempt', { exact: true }).selectOption('1')
  await page.locator('.session-panel').filter({ hasText: 'signed out' }).waitFor()
  const done = await api(`runs/${start.id}`)
  assert.equal(done.steps.a.output, 'Backup succeeded', JSON.stringify(done.events))
  assert.equal(done.steps.a.backup, 2)
  assert.equal(done.steps.a.attempts, 3)
  assert.match(done.events.find((e) => e.status === 'failed').output, /signed out/)
  assert.match(
    done.events.find((e) => e.status === 'failed' && e.backup === 1).output,
    /subscription/,
  )
  const failed = await api(`runs/${start.id}/steps/a/2`)
  const passed = await api(`runs/${start.id}/steps/a/3`)
  assert.match(failed.diff, /unfinished/)
  assert.ok(!failed.pane && !passed.pane)
  await expectBlocks([])
  assert.match(passed.vt, /Backup succeeded/)
  assert.doesNotMatch(passed.vt + failed.vt, /Private layout instructions/)
  assert.deepEqual(errors, [])
  console.log(
    'Passed: parallel Rex panes, live Ghostty, combined project, retry, cancellation, archived VT and mobile layout',
  )
} catch (error) {
  console.error(await browser.contexts()[0]?.pages()[0]?.locator('body').innerText())
  console.error(
    errors,
    await api('graphs')
      .then(async (graphs) => api(`graphs/${graphs.find((g) => g.name === 'Pane test')?.id}/runs`))
      .then((runs) => runs.map((r) => r.steps)),
  )
  throw error
} finally {
  app.locals.close()
  server.close()
  await browser.close()
  const found = JSON.parse(rex('ls', '--json')).sessions.find((s) => s.label === session)
  if (found) rex('session', 'kill', found.session_id)
  rmSync(dir, { recursive: true, force: true })
}
