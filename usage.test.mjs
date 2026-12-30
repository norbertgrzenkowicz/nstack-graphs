import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { replay } from './harness.mjs'
import {
  createUsageAccumulator,
  recordUsageEvent,
  finishUsageAccumulator,
  sanitizeAttemptUsage,
  summarizeUsage,
  validateUsageConfig,
  formatTokens,
  formatUSD,
  formatPercent,
} from './usage.mjs'
import { loadUsageConfig } from './usage-config.mjs'

const graph = {
  id: 'g',
  version: 1,
  name: 'Test',
  nodes: [
    {
      id: 'doer',
      label: 'Doer',
      kind: 'agent',
      harness: 'opencode',
      model: 'test/chat',
      prompt: 'secret prompt should never appear',
    },
  ],
  edges: [],
}
const event = (data) => ({ at: '2026-01-01T00:00:00.000Z', nodeId: 'doer', ...data })
const usage = (models, extra = {}) => ({
  version: 1,
  source: 'opencode',
  tokensKnown: true,
  models,
  ...extra,
})
const tokens = (values = {}) => ({
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
  ...values,
})

test('model events normalize OpenCode, Codex and Claude usage without double counting', () => {
  const opencode = createUsageAccumulator('opencode', 'test/chat')
  recordUsageEvent(opencode, {
    type: 'step_finish',
    part: {
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 40 } },
      cost: 0.001,
    },
  })
  recordUsageEvent(opencode, {
    type: 'step_finish',
    part: {
      tokens: { input: 200, output: 10, reasoning: 2, cache: { read: 0, write: 0 } },
      cost: 0.002,
    },
  })
  const open = finishUsageAccumulator(opencode)
  assert.equal(open.models.length, 1)
  assert.deepEqual(open.models[0].tokens, {
    input: 300,
    cacheRead: 30,
    cacheWrite: 40,
    output: 37,
    reasoning: 7,
  })
  assert.equal(open.reportedCostUSD, 0.003)

  const codex = createUsageAccumulator('codex', 'gpt-5-codex')
  recordUsageEvent(codex, {
    type: 'turn.completed',
    usage: {
      input_tokens: 1000,
      cached_input_tokens: 400,
      output_tokens: 200,
      reasoning_output_tokens: 50,
    },
  })
  const code = finishUsageAccumulator(codex)
  assert.deepEqual(code.models[0].tokens, {
    input: 600,
    cacheRead: 400,
    cacheWrite: 0,
    output: 200,
    reasoning: 50,
  })
  assert.equal(code.reportedCostUSD, undefined)

  const claude = createUsageAccumulator('claude', 'opus')
  recordUsageEvent(
    claude,
    {
      type: 'assistant',
      message: { usage: { input_tokens: 9999, output_tokens: 9999 } },
    },
    'claude',
  )
  recordUsageEvent(
    claude,
    {
      type: 'result',
      total_cost_usd: 0.25,
      usage: { input_tokens: 9999, output_tokens: 9999 },
      modelUsage: {
        opus: {
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadInputTokens: 200,
          cacheCreationInputTokens: 300,
          costUSD: 0.2,
        },
      },
    },
    'claude',
  )
  recordUsageEvent(
    claude,
    {
      type: 'rate_limit_event',
      rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.42, resetsAt: 1767225600 },
    },
    'claude',
  )
  const cl = finishUsageAccumulator(claude)
  assert.deepEqual(cl.models[0].tokens, {
    input: 1000,
    cacheRead: 200,
    cacheWrite: 300,
    output: 500,
    reasoning: 0,
  })
  assert.equal(cl.reportedCostUSD, 0.25)
  assert.equal(cl.allowances[0].percent, 42)
  assert.equal(cl.allowances[0].window, 'five_hour')
  assert.match(cl.allowances[0].resetsAt, /^2026-01-01T/)
})

test('subscription balance zero uses list price and counts reasoning once across backup attempts', () => {
  const acc = createUsageAccumulator('opencode', 'probe/probe')
  recordUsageEvent(acc, { type: 'step_finish', part: {
    tokens: { input: 800, output: 100, reasoning: 30, cache: { read: 250 } }, cost: 0,
  } })
  const entry = event({status: 'passed', attempts: 2, modelAttempt: true, usage: finishUsageAccumulator(acc)})
  const config = validateUsageConfig({
    rates: { 'probe/probe': { inputPerMillion: 10, outputPerMillion: 20, cacheReadPerMillion: 1 } },
    plans: { 'probe/probe': {metric:'tokens', unit:'tokens', limit: 1e7, window:'month'} },
  })
  const run = {graph, usageTracked: 1, events: [entry]}
  assert.equal(summarizeUsage(run).cost, null)
  const complete = summarizeUsage(run, config)
  assert.equal(complete.costState, 'complete')
  assert.equal(complete.cost, 0.01085)
  assert.equal(complete.total, 1180)
  run.events.unshift(event({status:'failed', attempts:1, modelAttempt:true}))
  const partial = summarizeUsage(run, config)
  for (const summary of [partial, partial.steps[0]]) {
    assert.equal(summary.costState, 'partial')
    assert.equal(summary.total, 1180)
    assert.equal(formatPercent(summary.plans[0].percent), '<0.1%')
  }
})

test('provider records with missing fields never become complete zeros', () => {
  const parse = (harness, event) => {
    const acc = createUsageAccumulator(harness)
    recordUsageEvent(acc, event)
    return sanitizeAttemptUsage(finishUsageAccumulator(acc))
  }
  assert.equal(parse('codex', { type:'turn.completed', usage:{ input_tokens:null } }), null)
  assert.equal(parse('opencode', {type:'step_finish', tokens:{ total:9999 }}), null)
  const claude = parse('claude', {type:'result', modelUsage:{ 'opus[1m]':{inputTokens:123} }})
  assert.equal(claude.models[0].tokens.input, 123)
  const agy = parse('agy', {type:'result', usage:{
    input_tokens: 80, cache_read_tokens: 50, output_tokens: 10, thinking_tokens: 5, total_tokens: 95,
  }})
  assert.equal(agy.tokensKnown, true)
  assert.deepEqual(agy.models[0].tokens, tokens({input:30, cacheRead:50, output:15, reasoning:5}))
})

test('usage sanitization keeps only bounded numeric usage and never prompt or secret fields', () => {
  const sanitized = sanitizeAttemptUsage({
    version: 1,
    source: 'claude',
    tokensKnown: true,
    prompt: 'do not store this',
    apiKey: 'sk-secret',
    models: [
      {
        harness: 'claude',
        model: 'opus',
        tokens: { input: 10, output: 5, reasoning: 2, cacheRead: 1, cacheWrite: 3, secret: 9 },
        text: 'private output',
      },
      { harness: 'claude', model: 'opus', tokens: { input: 5, output: 1 } },
    ],
    reportedCostUSD: 0.02,
    allowances: [
      { provider: 'claude', harness: 'claude', window: 'five_hour', percent: 12.5, prompt: 'x' },
    ],
    extra: 'drop',
  })
  assert.deepEqual(sanitized, {
    version: 1,
    source: 'claude',
    tokensKnown: true,
    models: [
      {
        harness: 'claude',
        model: 'opus',
        tokens: { input: 15, cacheRead: 1, cacheWrite: 3, output: 6, reasoning: 2 },
      },
    ],
    reportedCostUSD: 0.02,
    allowances: [
      { provider: 'claude', harness: 'claude', window: 'five_hour', percent: 12.5 },
    ],
  })
  assert.equal(sanitizeAttemptUsage({ version: 1, source: 'x', prompt: 'secret' }), null)
  assert.equal(sanitizeAttemptUsage({ version: 1, models: [{ model: 'bad prompt text', tokens: {} }] }), null)
})

test('run summary counts attempts once across retries, backups and loops and replays by cursor', () => {
  const run = {
    id: 'r',
    graph,
    task: 'secret task',
    usageTracked: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    events: [
      event({ nodeId: null, status: 'running', output: '', attempts: 0 }),
      event({ status: 'running', output: '', attempts: 1 }),
      event({
        status: 'failed',
        output: 'retry',
        attempts: 1,
        backup: 1,
        modelAttempt: true,
        usage: usage(
          [{ harness: 'opencode', model: 'test/chat', tokens: tokens({ input: 100, output: 10 }) }],
          { reportedCostUSD: 0.01 },
        ),
      }),
      // backup pending shares attempt number and must not add a second charge
      event({ status: 'pending', output: '', attempts: 1, backup: 2 }),
      event({ status: 'running', output: '', attempts: 2, backup: 2 }),
      event({
        status: 'passed',
        output: 'done',
        attempts: 2,
        backup: 2,
        modelAttempt: true,
        usage: usage(
          [{ harness: 'opencode', model: 'test/chat', tokens: tokens({ input: 300, output: 20, cacheRead: 50 }) }],
          { reportedCostUSD: 0.02 },
        ),
      }),
      // a loop retry is a third attempt
      event({ status: 'running', output: '', attempts: 3 }),
      event({
        status: 'passed',
        output: 'done again',
        attempts: 3,
        modelAttempt: true,
        usage: usage([
          { harness: 'opencode', model: 'test/chat', tokens: tokens({ input: 50, output: 5 }) },
        ]),
      }),
    ],
  }
  const config = validateUsageConfig({
    rates: {
      'opencode/test/chat': {
        inputPerMillion: 2,
        outputPerMillion: 8,
        cacheReadPerMillion: 0.5,
      },
    },
    plans: { opencode: { label: 'OpenCode Go', metric: 'tokens', unit: 'tokens', limit: 1000, window: 'month' } },
  })
  const summary = summarizeUsage(run, config)
  assert.equal(summary.state, 'complete')
  assert.equal(summary.attempts, 3)
  assert.equal(summary.missingAttempts, 0)
  assert.equal(summary.total, 100 + 10 + 300 + 20 + 50 + 50 + 5)
  assert.equal(summary.tokens.reasoning, 0)
  assert.equal(Number(summary.cost.toFixed(8)), 0.03014)
  assert.equal(summary.costSource, 'mixed')
  assert.equal(summary.costState, 'complete')
  assert.equal(summary.plans.length, 1)
  assert.equal(summary.plans[0].tokens, 535)
  assert.equal(summary.plans[0].percent, 53.5)
  assert.equal(summary.plans[0].partial, false)
  assert.equal(summary.steps.length, 1)
  assert.equal(summary.steps[0].attempts.length, 3)
  assert.equal(summary.steps[0].total, 535)
  assert.deepEqual(
    summary.steps[0].attempts.map((a) => [
      a.attempt,
      a.backup,
      a.total,
      Number(a.cost.toFixed(8)),
    ]),
    [
      [1, 1, 110, 0.01],
      [2, 2, 370, 0.02],
      [3, undefined, 55, 0.00014],
    ],
  )
  assert.equal(summary.steps[0].costSource, 'mixed')

  const early = summarizeUsage(replay(run, 2), config)
  assert.equal(early.state, 'unknown')
  assert.equal(early.total, 0)
  assert.equal(early.cost, null)
  assert.equal(early.costState, 'unknown')
  assert.equal(early.plans.length, 0)

  const middle = summarizeUsage(replay(run, 3), config)
  assert.equal(middle.state, 'complete')
  assert.equal(middle.attempts, 1)
  assert.equal(middle.total, 110)
  assert.equal(middle.cost, 0.01)
})

test('summary distinguishes partial, unknown, legacy, none and true zero, and estimates from configured rates', () => {
  const base = { id: 'r', graph, task: 'Task', usageTracked: 1, createdAt: '2026-01-01T00:00:00.000Z' }
  const noPlan = {}
  const partial = summarizeUsage(
    {
      ...base,
      events: [
        event({ status: 'running', output: '', attempts: 1 }),
        event({
          status: 'passed',
          output: 'a',
          attempts: 1,
          modelAttempt: true,
          usage: usage([{ harness: 'claude', model: 'opus', tokens: tokens({ input: 1000, output: 100 }) }]),
        }),
        event({ status: 'running', output: '', attempts: 2 }),
        event({ status: 'failed', output: 'timeout', attempts: 2, modelAttempt: true, usageMissing: true }),
      ],
    },
    noPlan,
  )
  assert.equal(partial.state, 'partial')
  assert.equal(partial.attempts, 2)
  assert.equal(partial.missingAttempts, 1)
  assert.equal(partial.total, 1100)
  assert.equal(partial.cost, null)
  assert.equal(partial.costState, 'unconfigured')

  const unknown = summarizeUsage(
    {
      ...base,
      events: [
        event({ status: 'running', output: '', attempts: 1 }),
        event({ status: 'failed', output: 'timeout', attempts: 1, modelAttempt: true, usageMissing: true }),
      ],
    },
    noPlan,
  )
  assert.equal(unknown.state, 'unknown')
  assert.equal(unknown.attempts, 1)
  assert.equal(unknown.cost, null)

  const legacy = summarizeUsage({
    ...base,
    usageTracked: undefined,
    events: [
      event({ status: 'running', output: '', attempts: 1 }),
      event({ status: 'passed', output: 'old', attempts: 1 }),
    ],
  })
  assert.equal(legacy.state, 'legacy')
  assert.equal(legacy.attempts, 1)
  assert.equal(legacy.missingAttempts, 1)

  const none = summarizeUsage({
    ...base,
    graph: { ...graph, nodes: [{ id: 'note', label: 'Note', kind: 'note', prompt: 'hi' }] },
    events: [event({ nodeId: 'note', status: 'passed', output: 'hi', attempts: 1 })],
  })
  assert.equal(none.state, 'none')
  assert.equal(none.attempts, 0)

  const zero = summarizeUsage({
    ...base,
    events: [
      event({
        status: 'passed',
        output: 'ok',
        attempts: 1,
        modelAttempt: true,
        usage: usage([{ harness: 'claude', model: 'opus', tokens: tokens() }]),
      }),
    ],
  })
  assert.equal(zero.state, 'complete')
  assert.equal(zero.total, 0)
  assert.equal(zero.tokensKnown, true)
  assert.equal(zero.cost, 0)
  assert.equal(zero.costSource, 'zero')

  const config = validateUsageConfig({
    rates: {
      'claude/opus': {
        inputPerMillion: 10,
        outputPerMillion: 20,
        cacheReadPerMillion: 1,
        cacheWritePerMillion: 2,
      },
    },
    plans: { 'claude/opus': { metric: 'tokens', unit: 'tokens', limit: 4400, window: '5h' } },
  })
  const estimated = summarizeUsage(
    {
      ...base,
      events: [
        event({
          status: 'passed',
          output: 'ok',
          attempts: 1,
          modelAttempt: true,
          usage: usage([
            {
              harness: 'claude',
              model: 'opus',
              tokens: tokens({ input: 1000, cacheRead: 200, cacheWrite: 100, output: 100, reasoning: 50 }),
            },
          ]),
        }),
      ],
    },
    config,
  )
  assert.equal(estimated.total, 1400)
  assert.equal(estimated.cost, (1000 * 10 + 200 * 1 + 100 * 2 + 100 * 20) / 1e6)
  assert.equal(estimated.costSource, 'estimated')
  assert.equal(estimated.plans[0].percent, (1400 / 4400) * 100)
  assert.equal(estimated.tokens.reasoning, 50)
})

test('reported subscription allowances take latest values and ratings config rejects cost plans', () => {
  const config = validateUsageConfig({})
  const run = {
    id: 'r',
    graph: { ...graph, nodes: [{ ...graph.nodes[0], harness: 'claude', model: 'opus' }] },
    task: 'Task',
    usageTracked: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    events: [
      event({
        status: 'passed',
        output: 'a',
        attempts: 1,
        modelAttempt: true,
        usage: usage(
          [{ harness: 'claude', model: 'opus', tokens: tokens({ input: 10, output: 2 }) }],
          { allowances: [{ provider: 'claude', harness: 'claude', window: 'five_hour', percent: 20 }] },
        ),
      }),
      event({
        status: 'passed',
        output: 'b',
        attempts: 2,
        modelAttempt: true,
        usage: usage(
          [{ harness: 'claude', model: 'opus', tokens: tokens({ input: 5, output: 1 }) }],
          { allowances: [{ provider: 'claude', harness: 'claude', window: 'five_hour', percent: 31.5 }] },
        ),
      }),
    ],
  }
  const summary = summarizeUsage(run, config)
  assert.equal(summary.reportedAllowances.length, 1)
  assert.equal(summary.reportedAllowances[0].percent, 31.5)
  assert.equal(summary.plans.length, 0)

  assert.throws(
    () =>
      validateUsageConfig({
        plans: { claude: { metric: 'cost', unit: 'USD', limit: 100, window: 'month' } },
      }),
    /must use metric "tokens"/,
  )
  assert.throws(
    () => validateUsageConfig({ plans: { claude: { metric: 'tokens', unit: 'tokens', limit: 0, window: 'month' } } }),
    /positive/,
  )
  assert.throws(
    () =>
      validateUsageConfig({
        plans: { claude: { metric: 'tokens', unit: 'tokens', limit: 100, window: '' } },
      }),
    /window/,
  )
  assert.throws(() => validateUsageConfig({ rates: { x: { inputPerMillion: 1 } } }), /outputPerMillion/)
  assert.throws(() => validateUsageConfig({ other: {} }), /Unknown/)
})

test('operator config loads from NSTACK_USAGE_CONFIG and ignores invalid files with a warning', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'usage.json')
  writeFileSync(
    file,
    JSON.stringify({
      rates: { 'claude/opus': { inputPerMillion: 15, outputPerMillion: 75 } },
      plans: { claude: { metric: 'tokens', unit: 'tokens', limit: 1000000, window: 'month' } },
    }),
  )
  const loaded = loadUsageConfig({ NSTACK_USAGE_CONFIG: file })
  assert.equal(loaded.warning, undefined)
  assert.equal(loaded.config.plans.claude.limit, 1000000)
  assert.equal(loaded.config.rates['claude/opus'].cacheReadPerMillion, 0)
  writeFileSync(file, '{bad')
  const broken = loadUsageConfig({ NSTACK_USAGE_CONFIG: file })
  assert.match(broken.warning, /Usage configuration ignored/)
  assert.deepEqual(broken.config, { rates: {}, plans: {} })
  assert.deepEqual(loadUsageConfig({}).config, { rates: {}, plans: {} })
})

test('token and cost availability stay independent for cost-only, empty and partially priced streams', () => {
  const costOnly = createUsageAccumulator('opencode', 'test/chat')
  recordUsageEvent(costOnly, { type: 'step_finish', part: { cost: 0.03 } })
  const costOnlyUsage = finishUsageAccumulator(costOnly)
  assert.deepEqual(costOnlyUsage, {
    version: 1,
    source: 'opencode',
    tokensKnown: false,
    models: [],
    reportedCostUSD: 0.03,
  })

  const emptyCodex = createUsageAccumulator('codex', 'gpt-5')
  recordUsageEvent(emptyCodex, { type: 'turn.completed', usage: {} })
  assert.equal(finishUsageAccumulator(emptyCodex), null)

  const claudeCostOnly = createUsageAccumulator('claude', 'opus')
  recordUsageEvent(claudeCostOnly, { type: 'result', total_cost_usd: 0.5 }, 'claude')
  assert.deepEqual(finishUsageAccumulator(claudeCostOnly), {
    version: 1,
    source: 'claude',
    tokensKnown: false,
    models: [],
    reportedCostUSD: 0.5,
  })

  const claudeModelCost = createUsageAccumulator('claude', 'opus')
  recordUsageEvent(
    claudeModelCost,
    { type: 'result', modelUsage: { opus: { costUSD: 0.2 } } },
    'claude',
  )
  assert.deepEqual(finishUsageAccumulator(claudeModelCost), {
    version: 1,
    source: 'claude',
    tokensKnown: false,
    models: [],
    reportedCostUSD: 0.2,
  })

  const partlyPriced = createUsageAccumulator('opencode', 'test/chat')
  recordUsageEvent(partlyPriced, {
    type: 'step_finish',
    part: { tokens: { input: 100, output: 20 }, cost: 0.01 },
  })
  recordUsageEvent(partlyPriced, {
    type: 'step_finish',
    part: { tokens: { input: 50, output: 5 } },
  })
  const partlyPricedUsage = finishUsageAccumulator(partlyPriced)
  assert.equal(partlyPricedUsage.tokensKnown, true)
  assert.equal(partlyPricedUsage.costPartial, true)
  assert.equal(partlyPricedUsage.reportedCostUSD, 0.01)
  assert.deepEqual(partlyPricedUsage.models[0].tokens, {
    input: 150,
    cacheRead: 0,
    cacheWrite: 0,
    output: 25,
    reasoning: 0,
  })

  const base = { id: 'r', graph, task: 'Task', usageTracked: 1, createdAt: '2026-01-01T00:00:00.000Z' }
  const costOnlySummary = summarizeUsage(
    {
      ...base,
      events: [
        event({
          status: 'passed',
          output: 'ok',
          attempts: 1,
          modelAttempt: true,
          usage: sanitizeAttemptUsage(costOnlyUsage),
        }),
      ],
    },
    {},
  )
  assert.equal(costOnlySummary.state, 'partial')
  assert.equal(costOnlySummary.tokensRecorded, false)
  assert.equal(costOnlySummary.total, 0)
  assert.equal(costOnlySummary.cost, 0.03)
  assert.equal(costOnlySummary.costSource, 'provider')
  assert.equal(costOnlySummary.costState, 'complete')
  assert.equal(costOnlySummary.missingAttempts, 0)
  assert.equal(costOnlySummary.partialAttempts, 1)

  const emptyCodexSummary = summarizeUsage(
    {
      ...base,
      events: [event({ status: 'failed', output: 'empty', attempts: 1, modelAttempt: true, usageMissing: true })],
    },
    {},
  )
  assert.equal(emptyCodexSummary.state, 'unknown')
  assert.equal(emptyCodexSummary.attempts, 1)
  assert.equal(emptyCodexSummary.total, 0)
  assert.equal(emptyCodexSummary.cost, null)
  assert.equal(emptyCodexSummary.costState, 'unknown')

  const partlyPricedSummary = summarizeUsage(
    {
      ...base,
      events: [
        event({
          status: 'passed',
          output: 'ok',
          attempts: 1,
          modelAttempt: true,
          usage: sanitizeAttemptUsage(partlyPricedUsage),
        }),
      ],
    },
    validateUsageConfig({
      plans: { opencode: { metric: 'tokens', unit: 'tokens', limit: 350, window: 'month' } },
    }),
  )
  assert.equal(partlyPricedSummary.state, 'partial')
  assert.equal(partlyPricedSummary.tokensKnown, true)
  assert.equal(partlyPricedSummary.total, 175)
  assert.equal(partlyPricedSummary.cost, 0.01)
  assert.equal(partlyPricedSummary.costState, 'partial')
  assert.equal(partlyPricedSummary.plans[0].percent, 50)
  assert.equal(partlyPricedSummary.plans[0].partial, false)
  assert.equal(partlyPricedSummary.partialAttempts, 1)
})

test('task plan percentages stay separate from account-wide reported utilization and multiple plans', () => {
  const config = validateUsageConfig({
    plans: {
      opencode: {
        label: 'OpenCode Go',
        metric: 'tokens',
        unit: 'tokens',
        limit: 1000,
        window: 'month',
      },
      'claude/opus': {
        label: 'Claude Max',
        metric: 'tokens',
        unit: 'tokens',
        limit: 100000,
        window: '5h',
      },
    },
  })
  const run = {
    id: 'r',
    graph: {
      ...graph,
      nodes: [
        { ...graph.nodes[0] },
        {
          id: 'reviewer',
          label: 'Reviewer',
          kind: 'review',
          harness: 'claude',
          model: 'opus',
          prompt: 'Review',
        },
      ],
    },
    task: 'Task',
    usageTracked: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    events: [
      event({
        nodeId: 'doer',
        status: 'passed',
        output: 'ok',
        attempts: 1,
        modelAttempt: true,
        usage: usage([{ harness: 'opencode', model: 'test/chat', tokens: tokens({ input: 500 }) }]),
      }),
      event({
        nodeId: 'reviewer',
        status: 'passed',
        output: 'ok',
        attempts: 1,
        modelAttempt: true,
        usage: usage(
          [{ harness: 'claude', model: 'opus', tokens: tokens({ input: 100 }) }],
          { allowances: [{ provider: 'claude', harness: 'claude', window: 'five_hour', percent: 72 }] },
        ),
      }),
    ],
  }
  const summary = summarizeUsage(run, config)
  assert.equal(summary.plans.length, 2)
  const opencodePlan = summary.plans.find((plan) => plan.key === 'opencode')
  const claudePlan = summary.plans.find((plan) => plan.key === 'claude/opus')
  assert.equal(opencodePlan.label, 'OpenCode Go')
  assert.equal(opencodePlan.window, 'month')
  assert.equal(opencodePlan.percent, 50)
  assert.equal(claudePlan.label, 'Claude Max')
  assert.equal(claudePlan.window, '5h')
  assert.equal(claudePlan.percent, 0.1)
  assert.equal(claudePlan.partial, false)
  assert.equal(summary.reportedAllowances.length, 1)
  assert.equal(summary.reportedAllowances[0].provider, 'claude')
  assert.equal(summary.reportedAllowances[0].window, 'five_hour')
  assert.equal(summary.reportedAllowances[0].percent, 72)
})

test('interrupted attempts remain counted after resume and manual decisions', () => {
  const base = { id: 'r', graph, task: 'Task', usageTracked: 1, createdAt: '2026-01-01T00:00:00.000Z' }
  const interrupted = summarizeUsage(
    {
      ...base,
      events: [
        event({ status: 'running', output: '', attempts: 1 }),
        event({ status: 'waiting', output: 'Interrupted. Verify the result before passing or failing.', attempts: 1 }),
        event({ status: 'passed', output: 'manual evidence', attempts: 1 }),
      ],
    },
    {},
  )
  assert.equal(interrupted.state, 'unknown')
  assert.equal(interrupted.attempts, 1)
  assert.equal(interrupted.missingAttempts, 1)
  assert.equal(interrupted.total, 0)
  assert.equal(interrupted.cost, null)

  const recovered = summarizeUsage(
    {
      ...base,
      events: [
        event({ status: 'running', output: '', attempts: 1 }),
        event({
          status: 'waiting',
          output: 'Interrupted. Verify the result before passing or failing.',
          attempts: 1,
          modelAttempt: true,
          usage: usage(
            [{ harness: 'opencode', model: 'test/chat', tokens: tokens({ input: 100, output: 10 }) }],
            { reportedCostUSD: 0.01 },
          ),
        }),
        event({ status: 'passed', output: 'manual evidence', attempts: 1 }),
      ],
    },
    {},
  )
  assert.equal(recovered.state, 'complete')
  assert.equal(recovered.attempts, 1)
  assert.equal(recovered.total, 110)
  assert.equal(recovered.cost, 0.01)
  assert.equal(recovered.costSource, 'provider')
})

test('compact usage formatters keep zero and unknown distinct', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1200), '1.2K')
  assert.equal(formatTokens(2_500_000), '2.5M')
  assert.equal(formatUSD(0), '$0.00')
  assert.equal(formatUSD(0.0042), '$0.0042')
  assert.equal(formatUSD(1.234), '$1.23')
  assert.equal(formatPercent(0), '0%')
  assert.equal(formatPercent(0.04), '<0.1%')
  assert.equal(formatPercent(12.34), '12.3%')
})
