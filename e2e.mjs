import { chromium } from 'playwright'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { createApp } from './server.mjs'

const dir = mkdtempSync(join(tmpdir(), 'graphs-ui-'))
const home = process.env.HOME
Object.assign(process.env, {
  HOME: dir,
  NSTACK_PROJECT_DISCOVERY: '1',
  NSTACK_PROJECTS: '{}',
  NSTACK_MAC_HOST: '',
})
mkdirSync(join(dir, 'Projects'))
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
    })
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    page.setDefaultTimeout(4000)
    page.on('pageerror', (err) => errors.push(err.message))
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    if (width < 500) await click('Open sidebar')
    await click('New graph')
    await page.getByLabel('Graph name').fill(`QA ${width}`)
    await click('Create graph')
    await click('Add your first step')
    await page.getByLabel('Label', { exact: true }).fill('Evidence')
    await page.getByLabel('Type', { exact: true }).selectOption('note')
    await page.getByLabel('Notes').fill('verified')
    await click('Add next step')
    await page.getByLabel('Label', { exact: true }).fill('Gate')
    await page.getByLabel('Type', { exact: true }).selectOption('approval')
    await click('Close inspector')
    await click('Save graph')
    await page.waitForSelector('.save:disabled')
    await page.reload()
    await page.getByText('2 steps · 1 connection').waitFor()
    const folder = join(dir, 'Projects', `Project ${width}`)
    mkdirSync(folder)
    await click('Runs')
    await page.getByText('No runs yet.').waitFor()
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
    await page.locator('.fields button').filter({ hasText: 'Design' }).click()
    await page.getByText('7 steps · 7 connections').waitFor()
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
