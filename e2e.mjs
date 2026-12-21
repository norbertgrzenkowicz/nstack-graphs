import { chromium } from 'playwright'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { createApp } from './server.mjs'
import { installHarnesses } from './harness-fixture.mjs'
import { installSkills } from './skill-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'graphs-ui-'))
const home = process.env.HOME
Object.assign(process.env, {
  HOME: dir,
  NSTACK_PROJECT_DISCOVERY: '1',
  NSTACK_PROJECTS: '{}',
  NSTACK_MAC_HOST: '',
})
mkdirSync(join(dir, 'Projects'))
installHarnesses(dir)
installSkills(dir)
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
    await page.getByText('6 steps · 7 connections').waitFor()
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
    await click(`Restore QA ${width}`)
    await page.getByText('2 steps · 1 connection').waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    await page.close()
    console.log(`Passed at ${width}px`)
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
