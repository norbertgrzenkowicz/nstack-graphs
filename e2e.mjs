import { chromium } from 'playwright'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { createApp } from './server.mjs'
import { installHarnesses } from './harness-fixture.mjs'
import { installSkills } from './skill-fixture.mjs'
import { replay } from './harness.mjs'

const dir = mkdtempSync(join(tmpdir(), 'graphs-ui-'))
const home = process.env.HOME
for (const key of [
  'NSTACK_REX',
  'NSTACK_REX_SESSION',
  'NSTACK_STEP_CWD',
  'NSTACK_STATE_DIR',
  'NSTACK_RUN_PROJECT',
  'NSTACK_GRAPH_WORKER_TIMEOUT_MS',
])
  delete process.env[key]
Object.assign(process.env, {
  HOME: dir,
  NSTACK_PROJECT_DISCOVERY: '1',
  NSTACK_PROJECTS: '{}',
  NSTACK_MAC_HOST: '',
  NSTACK_WORKSPACE_ROOT: join(dir, 'workspaces'),
})
mkdirSync(join(dir, 'Projects'))
mkdirSync(join(dir, 'workspaces'))
installHarnesses(dir)
installSkills(dir)
writeFileSync(
  join(dir, 'usage.json'),
  JSON.stringify({
    rates: {
      'opencode/test/chat': {
        inputPerMillion: 2,
        outputPerMillion: 8,
        cacheReadPerMillion: 0.5,
      },
      'claude/opus': { inputPerMillion: 15, outputPerMillion: 75 },
    },
    plans: {
      opencode: { label: 'OpenCode Go', metric: 'tokens', unit: 'tokens', limit: 10000, window: 'month' },
      'claude/opus': { label: 'Claude' + 'x'.repeat(58), metric: 'tokens', unit: 'tokens', limit: 100000, window: '5h' },
    },
  }),
)
process.env.NSTACK_USAGE_CONFIG = join(dir, 'usage.json')

function metricsRun(graph) {
  const at = '2026-02-01T12:00:00.000Z'
  const tokens = (input, output) => ({
    input,
    cacheRead: 0,
    cacheWrite: 0,
    output,
    reasoning: 0,
  })
  const opencodeUsage = (input, output, extra = {}) => ({
    version: 1,
    source: 'opencode',
    tokensKnown: true,
    models: [{ harness: 'opencode', model: 'test/chat', tokens: tokens(input, output) }],
    ...extra,
  })
  const ev = (nodeId, data) => ({ at, nodeId, ...data })
  const events = [
    ev(null, { status: 'running', output: '', attempts: 0 }),
    ev('work', { status: 'running', output: '', attempts: 1 }),
    ev('work', {
      status: 'failed',
      output: 'Retry',
      attempts: 1,
      modelAttempt: true,
      usage: opencodeUsage(1000, 100, { reportedCostUSD: 0.05 }),
    }),
    ev('work', { status: 'running', output: '', attempts: 2 }),
    ev('work', {
      status: 'passed',
      output: 'done',
      attempts: 2,
      modelAttempt: true,
      usage: opencodeUsage(3000, 100),
    }),
    ...Array.from({ length: 20 }, (_, index) => [
      ev('many', { status: 'running', output: '', attempts: index + 1 }),
      ev('many', {
        status: 'passed',
        output: 'done',
        attempts: index + 1,
        modelAttempt: true,
        usage: opencodeUsage(10, 1, { reportedCostUSD: 0.001 }),
      }),
    ]).flat(),
    ev('review', { status: 'running', output: '', attempts: 1 }),
    ev('review', {
      status: 'passed',
      output: 'ok',
      attempts: 1,
      modelAttempt: true,
      usage: {
        version: 1,
        source: 'claude',
        tokensKnown: true,
        models: [{ harness: 'claude', model: 'opus', tokens: tokens(100, 0) }],
        allowances: [
          { provider: 'claude', harness: 'claude', window: 'five_hour', percent: 72 },
        ],
      },
    }),
    ev('partial', { status: 'running', output: '', attempts: 1 }),
    ev('partial', {
      status: 'passed',
      output: 'ok',
      attempts: 1,
      modelAttempt: true,
      usage: opencodeUsage(200, 20, { reportedCostUSD: 0.01, costPartial: true }),
    }),
    ev(null, { status: 'passed', output: '', attempts: 0 }),
  ]
  return replay({
    id: randomUUID(),
    graphId: graph.id,
    graph,
    task: 'Metrics flow',
    createdAt: at,
    usageTracked: 1,
    runNumber: 1,
    events,
  })
}

const server = createApp(join(dir, 'state')).listen(0, '127.0.0.1')
await once(server, 'listening')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  env: { ...process.env, HOME: home },
})
const errors = []
try {
  for (const width of [1340, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 830 },
      hasTouch: width < 500,
      isMobile: width < 500,
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    page.setDefaultTimeout(4000)
    page.on('pageerror', (err) => errors.push(err.message))
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    if (width < 500) await click('Open sidebar')
    await click('New graph')
    assert.ok(await page.getByLabel('NORB mode').isChecked())
    await page.getByLabel('Graph name').fill(`QA ${width}`)
    await click('Create graph')
    await click('Add your first step')
    const field = (name, root = page) => root.getByRole('combobox', { name, exact: true })
    assert.equal(await field('Skills').inputValue(), 'auto')
    await page.getByLabel('Instructions', { exact: true }).fill('Design the screen')
    await page.locator('.skills .skill-plan').filter({ hasText: 'Step · screen' }).waitFor()
    await click('Pin skill')
    await page.getByLabel('Search skills').fill('swift')
    await click('Pin swift')
    await field('Skills').selectOption('pinned')
    await page.getByRole('radio', { name: 'Claude Code' }).check()
    await field('Model').selectOption('opus')
    await field('Effort').selectOption('high')
    await page.getByText('Claude Code is signed out on the runner.').waitFor()
    assert.equal(
      await page
        .locator('.harness-icon')
        .evaluateAll(
          (images) => images.filter((i) => i.closest('.harness') && i.naturalWidth > 0).length,
        ),
      5,
    )
    await click('Add backup')
    const backup = (n) => page.getByRole('region', { name: `Backup ${n}` })
    await field('Model', backup(1)).selectOption('codex-test')
    await field('Effort', backup(1)).selectOption('high')
    await click('Add backup')
    await field('Model', backup(2)).selectOption('test/chat')
    await field('Effort', backup(2)).selectOption('low')
    await click('Move backup 2 up')
    await page.locator('.backup').first().getByRole('radio', { name: 'OpenCode' }).waitFor()
    await click('Save graph')
    await page.waitForSelector('.save:disabled')
    await page.reload()
    await page.locator('.caption[title="New step"]').click()
    assert.equal(await field('Skills').inputValue(), 'pinned')
    await click('Unpin swift')
    await field('Skills').selectOption('off')
    assert.equal(await page.locator('.skill-plan').count(), 0)
    await click('Backup 1')
    await field('Model', backup(1))
      .locator('option[value="test/chat"]')
      .waitFor({ state: 'attached' })
    assert.equal(await field('Effort', backup(1)).inputValue(), 'low')
    assert.equal(await field('Model', backup(1)).locator('optgroup option').count(), 1)
    await click('Remove backup 2')
    await backup(1).getByRole('radio', { name: 'Antigravity' }).check()
    await field('Model', backup(1)).selectOption('gemini')
    assert.equal(await field('Effort', backup(1)).inputValue(), 'low')
    await click('Remove backup 1')
    await click('Runs')
    await page.getByText('No runs yet.').waitFor()
    await click('Close runs')
    await page.locator('.caption[title="New step"]').click()
    await page.getByRole('radio', { name: 'Grok Bot' }).check()
    assert.equal(await field('Model').count(), 0)
    assert.equal(await field('Effort').count(), 0)
    await click('Start a run')
    await page.getByLabel('Task', { exact: true }).fill('External check')
    await click('Start run')
    await click('Copy Grok Bot handoff')
    await page.getByRole('button', { name: 'Copied' }).waitFor()
    assert.match(
      await page.evaluate(() => navigator.clipboard.readText()),
      /grokbot_handoff.*"attempt":1/,
    )
    await page.getByLabel('Evidence', { exact: true }).fill('Site checked')
    await click('Pass')
    await page.waitForSelector('.runs-block [data-status="passed"]')
    await click('Close runs')
    await page.locator('.caption[title="New step"]').click()
    assert.ok(await page.getByRole('radio', { name: 'Grok Bot' }).isChecked())
    await page.getByLabel('Label', { exact: true }).fill('Evidence')
    await page.getByLabel('Type', { exact: true }).selectOption('note')
    await page.getByLabel('Notes').fill('verified')
    await click('Add next step')
    await page.getByLabel('Label', { exact: true }).fill('Gate')
    await page.getByLabel('Type', { exact: true }).selectOption('approval')
    assert.equal(await field('Skills').count(), 0)
    await click('Close inspector')
    await click('Save graph')
    await page.waitForSelector('.save:disabled')
    await page.reload()
    await page.getByText('2 steps · 1 connection').waitFor()
    const folder = join(dir, 'Projects', `Project ${width}`)
    mkdirSync(folder)
    await click('Runs')
    await page.locator('.runs-list .runs-row').filter({ hasText: 'External check' }).waitFor()
    assert.equal(await page.locator('.runs form').count(), 0)
    await click('Start a run')
    assert.equal(await page.locator('.runs-list').count(), 0)
    await page.getByLabel('Task', { exact: true }).fill('Check approval')
    const picker = page.getByRole('combobox', { name: 'Project' })
    await picker.selectOption(`Linux:~/Projects/Project ${width}`)
    renameSync(folder, folder + ' new')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByText('Choose an available project to start.').waitFor()
    assert.ok(await page.getByRole('button', { name: 'Start run' }).isDisabled())
    await picker.selectOption(`Linux:~/Projects/Project ${width} new`)
    await click('Start run')
    await page.getByLabel('Evidence', { exact: true }).fill('QA rejected')
    await click('Fail')
    await click('Retry')
    await page.getByLabel('Evidence', { exact: true }).fill('QA approved')
    await click('Pass')
    await page.waitForSelector('.runs-block [data-status="passed"]')
    await click('Replay')
    await page.getByLabel('Replay event').waitFor()
    await click('Exit replay')
    await click('Runs')
    await page.locator('.runs-row').filter({ hasText: 'Check approval' }).click()
    await page.waitForSelector('.runs-block [data-status="passed"]')
    await click('Close runs')
    await click('Append workflow')
    await page.locator('.fields button').filter({ hasText: 'Ship a change' }).click()
    await page.getByText('6 steps · 9 connections').waitFor()
    await click(width < 500 ? 'Undo change' : 'Undo')
    await page.getByText('2 steps · 1 connection').waitFor()
    await click('Append workflow')
    await page.locator('.fields button').filter({ hasText: 'Adversarial loop' }).click()
    await page.getByText('5 steps · 5 connections').waitFor()
    await click(width < 500 ? 'Undo change' : 'Undo')
    await page.getByText('2 steps · 1 connection').waitFor()
    await page.getByTitle('Rename graph').click()
    await click('Archive graph')
    if (width < 500) await click('Open sidebar')
    await page.getByText('Archived', { exact: true }).click()
    const menu = (name) => page.getByRole('menuitem', { name, exact: true }).click()
    const row = (name) => page.locator('aside').getByRole('button', { name, exact: true })
    const name = `QA ${width}`
    await row(name).click()
    await menu('Restore')
    await page.getByText('2 steps · 1 connection').waitFor()
    if (width < 500) {
      await click('Open sidebar')
      await row(`Manage ${name}`).tap()
    } else {
      await row(name).dblclick()
      await page.keyboard.press('End')
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Move to Trash')
      await page.keyboard.press('Escape')
      assert.ok(await row(name).evaluate((el) => el === document.activeElement))
      await row(name).press('Shift+F10')
    }
    await menu('Duplicate')
    await click('Create graph')
    await page
      .locator('.bar .name')
      .filter({ hasText: `${name} copy` })
      .waitFor()
    await page.locator('.caption[title="Evidence"]').click()
    await page.getByLabel('Label', { exact: true }).fill('Unrelated draft')
    if (width < 500) await click('Open sidebar')
    await row(name).click({ button: 'right' })
    await menu('Rename')
    await page.getByLabel('Graph name').fill(`${name} original`)
    await click('Rename')
    await row(`${name} original`).click({ button: 'right' })
    await menu('Move to Trash')
    await page.getByText('Trash', { exact: true }).waitFor()
    assert.equal(await page.locator('.bar .name').textContent(), `${name} copy`)
    if (width < 500) await click('Collapse sidebar')
    assert.equal(await page.getByLabel('Label', { exact: true }).inputValue(), 'Unrelated draft')
    await click('Save graph')
    await page.waitForSelector('.save:disabled')
    await page.reload()
    if (width < 500) await click('Open sidebar')
    await page.getByText('Trash', { exact: true }).click()
    await row(`${name} original`).click()
    await menu('Restore')
    await page
      .locator('.bar .name')
      .filter({ hasText: `${name} original` })
      .waitFor()
    await click('Runs')
    await page.locator('.runs-row').filter({ hasText: 'Check approval' }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    const usageRun = await page.evaluate(async (name) => {
      const post = (path, body) =>
        fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }).then((response) => response.json())
      const created = await post('/api/graphs', {
        name,
        nodes: [
          {
            id: 'work',
            label: 'Usage work',
            kind: 'agent',
            harness: 'opencode',
            model: 'test/chat',
            effort: 'low',
            prompt: 'Measure this step',
            x: 0,
            y: 0,
          },
        ],
        edges: [],
      })
      let run = await post(`/api/graphs/${created.id}/runs`, {
        task: 'Usage flow',
        version: created.version,
      })
      const end = Date.now() + 8000
      while (run.status === 'running' && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        run = await fetch(`/api/runs/${run.id}`).then((response) => response.json())
      }
      return run
    }, `Usage ${width}`)
    assert.equal(usageRun.status, 'passed')
    await page.reload()
    if (width < 500) await click('Open sidebar')
    await page.locator('aside').getByRole('button', { name: `Usage ${width}`, exact: true }).click()
    const usageCollapse1 = page.getByRole('button', { name: 'Collapse sidebar', exact: true })
    if (await usageCollapse1.isVisible().catch(() => false)) await usageCollapse1.click()
    await click('Runs')
    await page.locator('.runs-row').filter({ hasText: 'Usage flow' }).click()
    const usage = page.locator('.runs-usage')
    await usage.waitFor()
    const text = await usage.innerText()
    assert.match(text, /Recorded/)
    assert.match(text, /1,950/)
    assert.match(text, /\$0\.0123/)
    assert.match(text, /19\.5%/)
    assert.match(text, /month/)
    const stepsText = await page.locator('.runs-list').innerText()
    assert.match(stepsText, /Usage work/)
    assert.match(stepsText, /1\.9K tok/)
    const box = await usage.boundingBox()
    assert.ok(box.width <= width && box.x >= 0, JSON.stringify(box))
    await page.reload()
    if (width < 500) await click('Open sidebar')
    await page.locator('aside').getByRole('button', { name: `Usage ${width}`, exact: true }).click()
    const usageCollapse2 = page.getByRole('button', { name: 'Collapse sidebar', exact: true })
    if (await usageCollapse2.isVisible().catch(() => false)) await usageCollapse2.click()
    await click('Runs')
    await page.locator('.runs-row').filter({ hasText: 'Usage flow' }).click()
    await page.locator('.runs-usage').filter({ hasText: '19.5%' }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    const metricsGraph = await page.evaluate(async (name) => {
      const response = await fetch('/api/graphs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          nodes: [
            {
              id: 'work',
              label: 'Usage work',
              kind: 'agent',
              harness: 'opencode',
              model: 'test/chat',
              effort: 'low',
              prompt: 'Measure',
              x: 0,
              y: 0,
            },
            {
              id: 'many',
              label: 'Many attempts',
              kind: 'agent',
              harness: 'opencode',
              model: 'test/chat',
              effort: 'low',
              prompt: 'Repeat',
              x: 0,
              y: 0,
            },
            {
              id: 'review',
              label: 'Claude review',
              kind: 'review',
              harness: 'claude',
              model: 'opus',
              effort: 'high',
              prompt: 'Review',
              x: 0,
              y: 0,
            },
            {
              id: 'partial',
              label: 'Partial work',
              kind: 'agent',
              harness: 'opencode',
              model: 'test/chat',
              effort: 'low',
              prompt: 'Partial',
              x: 0,
              y: 0,
            },
          ],
          edges: [],
        }),
      })
      return response.json()
    }, `Metrics ${width}`)
    const crafted = metricsRun(metricsGraph)
    const db = new DatabaseSync(join(dir, 'state', 'runs.sqlite'), { timeout: 5000 })
    db.prepare(
      'INSERT INTO runs (id, graphId, revision, owner, data) VALUES (?, ?, 1, NULL, ?)',
    ).run(crafted.id, crafted.graphId, JSON.stringify(crafted))
    db.close()
    await page.reload()
    const openSidebar = page.getByRole('button', { name: 'Open sidebar', exact: true })
    const metricsButton = page.locator('aside').getByRole('button', { name: `Metrics ${width}`, exact: true })
    await openSidebar.or(metricsButton).first().waitFor()
    if (await openSidebar.isVisible()) await openSidebar.click()
    await metricsButton.click()
    const metricsCollapse = page.getByRole('button', { name: 'Collapse sidebar', exact: true })
    if (await metricsCollapse.isVisible().catch(() => false)) await metricsCollapse.click()
    await click('Runs')
    await page.locator('.runs-row').filter({ hasText: 'Metrics flow' }).click()
    const metricsUsage = page.locator('.runs-usage')
    await metricsUsage.waitFor()
    const metricsText = await metricsUsage.innerText()
    assert.match(metricsText, /Partial usage · 1 of 24 incomplete/)
    assert.match(metricsText, /4,740/)
    assert.match(metricsText, /\$0\.0883\+/)
    assert.match(metricsText, /provider \+ estimated · partial/)
    assert.match(metricsText, /OpenCode Go · month · 4\.6K\/10K tokens/)
    assert.match(metricsText, /46\.4%/)
    assert.match(metricsText, /Claudex{58} · 5h · 100\/100K tokens/)
    assert.ok(await page.locator('.runs-scroll').evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.doesNotMatch(metricsText, /≥</)
    assert.match(metricsText, /0\.1%/)
    const accountText = await metricsUsage.locator('.runs-account').innerText()
    assert.match(accountText, /Account usage \(reported\)/)
    assert.match(accountText, /72%/)
    assert.match(accountText, /claude · five_hour/)
    const subscriptionText = await metricsUsage.locator('.runs-plans').innerText()
    assert.match(subscriptionText, /46\.4%/)
    assert.match(subscriptionText, /0\.1%/)
    assert.doesNotMatch(subscriptionText, /72%/)
    const stepsList = page.locator('.runs-list')
    const partialRow = stepsList.locator('.runs-step').filter({ hasText: 'Partial work' })
    const partialStepText = await partialRow.innerText()
    assert.match(partialStepText, /\$0\.01\+/)
    assert.match(partialStepText, /provider partial/)
    assert.match(partialStepText, /2\.2%/)
    const stepsBox = await page.locator('.runs-list h3').filter({ hasText: 'Steps' }).boundingBox()
    assert.ok(stepsBox.y < 760, `Steps started at y=${stepsBox.y}`)
    assert.equal(await stepsList.locator('.runs-step-usage').count(), 0)
    const manyStep = stepsList.locator('.runs-step').filter({ hasText: 'Many attempts' })
    await manyStep.locator('.runs-row').click()
    const manyUsage = manyStep.locator('.runs-step-usage')
    assert.match(await manyUsage.innerText(), /Usage · 20 attempts/)
    assert.equal(await manyUsage.locator('li').count(), 20)
    await manyStep.locator('.runs-row').click()
    const workStep = stepsList.locator('.runs-step').filter({ hasText: 'Usage work' })
    await workStep.locator('.runs-row').click()
    const workUsage = await workStep.locator('.runs-step-usage').innerText()
    assert.match(workUsage, /\$0\.05 provider/)
    assert.match(workUsage, /\$0\.0068 est\./)
    await workStep.locator('.runs-row').click()
    await partialRow.locator('.runs-row').click()
    assert.match(await partialRow.locator('.runs-step-usage').innerText(), /1 attempt · 1 incomplete/)
    await page.close()
    console.log(`Passed at ${width}px`)
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
