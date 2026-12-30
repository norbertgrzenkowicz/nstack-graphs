export const EMPTY_USAGE_CONFIG = { rates: {}, plans: {} }
export const tokenKeys = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']

const identifier = /^[A-Za-z0-9._:@/+#\[\]-]{1,160}$/
const short = /^[A-Za-z0-9 _.-]{1,32}$/
const finite = (value) => typeof value === 'number' && Number.isFinite(value)
const nonNegative = (value) => finite(value) && value >= 0

export const zeroTokens = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 })

export function addTokens(target, source) {
  for (const key of tokenKeys) {
    const value = source?.[key]
    if (nonNegative(value)) target[key] += value
  }
  return target
}

export function tokenTotal(tokens) {
  return (
    (tokens?.input ?? 0) +
    (tokens?.cacheRead ?? 0) +
    (tokens?.cacheWrite ?? 0) +
    (tokens?.output ?? 0)
  )
}

function cleanString(value, max, pattern) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (!cleaned || cleaned.length > max) return undefined
  if (pattern && !pattern.test(cleaned)) return undefined
  return cleaned
}

function count(value) {
  return nonNegative(value) ? Math.round(value) : 0
}

function normalizeRate(value, key) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error(`Usage rate ${key} must be an object`)
  const allowed = new Set([
    'inputPerMillion',
    'outputPerMillion',
    'cacheReadPerMillion',
    'cacheWritePerMillion',
  ])
  for (const field of Object.keys(value))
    if (!allowed.has(field)) throw Error(`Unknown usage rate field ${key}.${field}`)
  for (const field of ['inputPerMillion', 'outputPerMillion'])
    if (!nonNegative(value[field])) throw Error(`Usage rate ${key}.${field} must be a non-negative number`)
  for (const field of ['cacheReadPerMillion', 'cacheWritePerMillion'])
    if (value[field] !== undefined && !nonNegative(value[field]))
      throw Error(`Usage rate ${key}.${field} must be a non-negative number`)
  return {
    inputPerMillion: value.inputPerMillion,
    outputPerMillion: value.outputPerMillion,
    cacheReadPerMillion: value.cacheReadPerMillion ?? 0,
    cacheWritePerMillion: value.cacheWritePerMillion ?? 0,
  }
}

function normalizePlan(value, key) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error(`Usage plan ${key} must be an object`)
  const allowed = new Set(['label', 'metric', 'unit', 'limit', 'window'])
  for (const field of Object.keys(value))
    if (!allowed.has(field)) throw Error(`Unknown usage plan field ${key}.${field}`)
  if (value.metric !== 'tokens' || value.unit !== 'tokens')
    throw Error(`Usage plan ${key} must use metric "tokens" and unit "tokens"`)
  if (!nonNegative(value.limit) || value.limit <= 0)
    throw Error(`Usage plan ${key}.limit must be a positive number`)
  const window = cleanString(value.window, 32, short)
  if (!window) throw Error(`Usage plan ${key}.window must be text such as month or 5h`)
  const label = value.label === undefined ? key : cleanString(value.label, 80)
  if (!label) throw Error(`Usage plan ${key}.label must be short text`)
  return { label, metric: 'tokens', unit: 'tokens', limit: value.limit, window }
}

export function validateUsageConfig(raw) {
  if (raw == null) return { rates: {}, plans: {} }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw Error('Usage configuration must be a JSON object')
  for (const key of Object.keys(raw))
    if (!['rates', 'plans'].includes(key)) throw Error(`Unknown usage configuration field ${key}`)
  const rates = {}
  const plans = {}
  for (const [section, target, normalize] of [
    ['rates', rates, normalizeRate],
    ['plans', plans, normalizePlan],
  ]) {
    const value = raw[section] ?? {}
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw Error(`Usage configuration ${section} must be an object`)
    for (const [key, entry] of Object.entries(value)) {
      if (!identifier.test(key) || key.length > 160)
        throw Error(`Invalid usage ${section} key ${key}`)
      target[key] = normalize(entry, key)
    }
  }
  return { rates, plans }
}

export function sanitizeAttemptUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) return null
  const source = cleanString(raw.source, 32, /^[A-Za-z0-9_-]{1,32}$/) || 'unknown'
  let tokensKnown = raw.tokensKnown === true
  if (raw.models?.length > 16) tokensKnown = false
  const merged = new Map()
  for (const entry of Array.isArray(raw.models) ? raw.models.slice(0, 16) : []) {
    if (!entry || typeof entry !== 'object' || !tokenKeys.some(k => nonNegative(entry.tokens?.[k]))) {
      tokensKnown = false
      continue
    }
    const harness = cleanString(entry.harness ?? source, 32, /^[A-Za-z0-9_-]{1,32}$/)
    const model = cleanString(entry.model, 160, identifier)
    if (!harness || !model) {
      tokensKnown = false
      continue
    }
    const key = `${harness}\0${model}`
    const tokens = merged.get(key)?.tokens ?? zeroTokens()
    for (const field of tokenKeys)
      tokens[field] += count(entry.tokens?.[field] ?? 0)
    merged.set(key, { harness, model, tokens })
  }
  const models = [...merged.values()].slice(0, 16)
  const reportedCostUSD = nonNegative(raw.reportedCostUSD)
    ? Math.min(raw.reportedCostUSD, 1e9)
    : undefined
  const costPartial = reportedCostUSD !== undefined && raw.costPartial === true
  const allowances = []
  const seenAllowances = new Set()
  for (const entry of Array.isArray(raw.allowances) ? raw.allowances.slice(0, 8) : []) {
    if (!entry || typeof entry !== 'object') continue
    const provider = cleanString(entry.provider, 32, /^[A-Za-z0-9_-]{1,32}$/)
    const harness = cleanString(entry.harness ?? provider, 32, /^[A-Za-z0-9_-]{1,32}$/)
    const window = cleanString(entry.window, 32, short)
    if (!provider || !harness || !window || !nonNegative(entry.percent)) continue
    const percent = Math.min(entry.percent, 1e6)
    const key = `${provider}\0${window}`
    if (seenAllowances.has(key)) continue
    seenAllowances.add(key)
    const resetsAt = cleanString(entry.resetsAt, 40, /^[0-9T:.Z+-]{1,40}$/)
    allowances.push({
      provider,
      harness,
      window,
      percent,
      ...(resetsAt ? { resetsAt } : {}),
    })
  }
  if (!models.length && !tokensKnown && reportedCostUSD === undefined && !allowances.length)
    return null
  return {
    version: 1,
    source,
    tokensKnown,
    models,
    ...(reportedCostUSD === undefined ? {} : { reportedCostUSD }),
    ...(costPartial ? { costPartial: true } : {}),
    ...(allowances.length ? { allowances } : {}),
  }
}

export function createUsageAccumulator(harness, requestedModel = 'Unknown') {
  return {
    harness,
    requestedModel: requestedModel || 'Unknown',
    tokensSeen: false,
    tokensIncomplete: false,
    models: new Map(),
    reportedCostUSD: undefined,
    costSeen: false,
    costIncomplete: false,
    allowances: new Map(),
  }
}

export function usageAddModel(acc, tokens, { model = acc.requestedModel, harness = acc.harness } = {}) {
  const key = `${harness}\0${model}`
  const current = acc.models.get(key) ?? { harness, model, tokens: zeroTokens() }
  addTokens(current.tokens, tokens)
  acc.models.set(key, current)
  acc.tokensSeen = true
}

export function usageAddCost(acc, cost) {
  if (!nonNegative(cost)) return false
  acc.reportedCostUSD = (acc.reportedCostUSD ?? 0) + cost
  acc.costSeen = true
  return true
}

export function usageSetAllowance(acc, { provider, harness = provider, window, percent, resetsAt }) {
  if (!provider || !window || !nonNegative(percent)) return
  acc.allowances.set(`${provider}\0${window}`, {
    provider,
    harness,
    window,
    percent: Math.min(percent, 1e6),
    ...(resetsAt ? { resetsAt } : {}),
  })
}

export function finishUsageAccumulator(acc) {
  if (!acc.tokensSeen && !acc.costSeen && !acc.allowances.size) return null
  const tokensKnown = acc.tokensSeen && !acc.tokensIncomplete
  const costPartial = acc.costSeen && acc.costIncomplete
  return {
    version: 1,
    source: acc.harness,
    tokensKnown,
    models: [...acc.models.values()],
    ...(acc.reportedCostUSD === undefined ? {} : { reportedCostUSD: acc.reportedCostUSD }),
    ...(costPartial ? { costPartial: true } : {}),
    ...(acc.allowances.size ? { allowances: [...acc.allowances.values()] } : {}),
  }
}

function hasOpenCodeTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return false
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {}
  return (
    ['input', 'output', 'reasoning', 'cacheRead', 'cache_read', 'cacheWrite', 'cache_write'].some(
      (key) => nonNegative(tokens[key]),
    ) ||
    nonNegative(cache.read) ||
    nonNegative(cache.write)
  )
}

function hasCodexTokens(usage) {
  return ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'].some(
    (key) => nonNegative(usage?.[key]),
  )
}

function hasClaudeTokens(entry) {
  return [
    'inputTokens',
    'input_tokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens',
    'outputTokens',
    'output_tokens',
  ].some((key) => nonNegative(entry?.[key]))
}

function hasAgyTokens(usage) {
  return [
    'input_tokens',
    'inputTokens',
    'output_tokens',
    'outputTokens',
    'cache_read_input_tokens',
    'cacheReadInputTokens',
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
    'reasoning_output_tokens',
    'reasoningTokens',
  ].some((key) => nonNegative(usage?.[key]))
}

function claudeTokens(entry) {
  return {
    input: count(entry.inputTokens ?? entry.input_tokens),
    cacheRead: count(entry.cacheReadInputTokens ?? entry.cache_read_input_tokens),
    cacheWrite: count(entry.cacheCreationInputTokens ?? entry.cache_creation_input_tokens),
    output: count(entry.outputTokens ?? entry.output_tokens),
    reasoning: 0,
  }
}

function resetAt(value) {
  if (typeof value === 'string' && value) return value
  if (nonNegative(value)) {
    const ms = value > 1e12 ? value : value * 1000
    const date = new Date(ms)
    if (Number.isFinite(date.getTime())) return date.toISOString()
  }
  return undefined
}

export function recordUsageEvent(acc, event, harness = acc.harness) {
  if (!event || typeof event !== 'object') return
  if (harness === 'opencode') {
    const part = event.part && typeof event.part === 'object' ? event.part : event
    if (
      event.type === 'step_finish' ||
      event.type === 'step-finish' ||
      part.type === 'step-finish'
    ) {
      const hasTokens = hasOpenCodeTokens(part.tokens)
      const hasCost = nonNegative(part.cost)
      if (!hasTokens && !hasCost) {
        acc.tokensIncomplete = acc.costIncomplete = true
        return
      }
      if (hasTokens) {
        const tokens = part.tokens
        const cache = tokens.cache ?? {}
        const model =
          part.modelID && part.providerID
            ? `${part.providerID}/${part.modelID}`
            : acc.requestedModel
        const normalized = {
          input: count(tokens.input),
          cacheRead: count(tokens.cacheRead ?? tokens.cache_read ?? cache.read),
          cacheWrite: count(tokens.cacheWrite ?? tokens.cache_write ?? cache.write),
          output: count(tokens.output) + count(tokens.reasoning),
          reasoning: count(tokens.reasoning),
        }
        if (nonNegative(tokens.total) && tokens.total !== tokenTotal(normalized)) {
          if (tokens.total === tokenTotal(normalized) - normalized.reasoning)
            normalized.output -= normalized.reasoning
          else acc.tokensIncomplete = true
        }
        usageAddModel(acc, normalized, { model })
      } else acc.tokensIncomplete = true
      if (hasCost) usageAddCost(acc, part.cost)
      else acc.costIncomplete = true
    }
    return
  }
  if (harness === 'codex') {
    if (event.type === 'turn.completed' || event.type === 'turn_completed') {
      if (!hasCodexTokens(event.usage)) {
        acc.tokensIncomplete = true
        return
      }
      const usage = event.usage
      const cached = count(usage.cached_input_tokens)
      const input = Math.max(0, count(usage.input_tokens) - cached)
      usageAddModel(acc, {
        input,
        cacheRead: cached,
        cacheWrite: 0,
        output: count(usage.output_tokens),
        reasoning: count(usage.reasoning_output_tokens),
      })
    }
    return
  }
  if (harness === 'claude') {
    if (event.type === 'rate_limit_event' || event.type === 'rate_limit') {
      const info = event.rate_limit_info ?? event.rateLimitInfo ?? event.info
      if (info && nonNegative(info.utilization)) {
        const raw = info.utilization
        const percent = raw <= 1 ? raw * 100 : raw
        usageSetAllowance(acc, {
          provider: 'claude',
          harness: 'claude',
          window: cleanString(info.rateLimitType ?? info.rate_limit_type, 32, short) || 'window',
          percent,
          resetsAt: resetAt(info.resetsAt ?? info.resets_at),
        })
      }
      return
    }
    if (event.type === 'result') {
      const modelUsage =
        event.modelUsage && typeof event.modelUsage === 'object' ? event.modelUsage : null
      const usage = event.usage && typeof event.usage === 'object' ? event.usage : null
      let hasTokens = false
      let modelCost = 0
      let hasModelCost = false
      if (modelUsage) {
        for (const [model, entry] of Object.entries(modelUsage).slice(0, 16)) {
          if (!entry || typeof entry !== 'object') continue
          if (hasClaudeTokens(entry)) {
            usageAddModel(acc, claudeTokens(entry), { model })
            hasTokens = true
          }
          const cost = entry.costUSD ?? entry.cost_usd
          if (nonNegative(cost)) {
            modelCost += cost
            hasModelCost = true
          } else if (!nonNegative(event.total_cost_usd)) acc.costIncomplete = true
        }
      }
      if (!hasTokens && usage && hasClaudeTokens(usage)) {
        usageAddModel(acc, claudeTokens(usage), { model: acc.requestedModel })
        hasTokens = true
      }
      const carriesUsage = Boolean(
        (modelUsage && Object.keys(modelUsage).length) ||
          usage ||
          nonNegative(event.total_cost_usd) ||
          hasModelCost,
      )
      if (carriesUsage) {
        if (!hasTokens) acc.tokensIncomplete = true
        if (nonNegative(event.total_cost_usd)) usageAddCost(acc, event.total_cost_usd)
        else if (hasModelCost) usageAddCost(acc, modelCost)
        else acc.costIncomplete = true
      }
    }
    return
  }
  if (harness === 'agy' && event.type === 'result') {
    const usage = event.usage && typeof event.usage === 'object' ? event.usage : null
    const hasTokens = Boolean(usage && hasAgyTokens(usage))
    const hasCost = nonNegative(event.total_cost_usd)
    if (!hasTokens && !hasCost) return
    if (hasTokens) {
      const cached = count(usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? usage.cacheReadInputTokens)
      const thinking = count(usage.thinking_tokens ?? usage.reasoning_output_tokens ?? usage.reasoningTokens)
      const normalized = {
        input: count(usage.input_tokens ?? usage.inputTokens),
        cacheRead: cached,
        cacheWrite: count(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens),
        output: count(usage.output_tokens ?? usage.outputTokens) + count(usage.thinking_tokens),
        reasoning: thinking,
      }
      if (nonNegative(usage.total_tokens) && usage.total_tokens !== tokenTotal(normalized)) {
        if (usage.total_tokens === tokenTotal(normalized) - cached && normalized.input >= cached)
          normalized.input -= cached
        else acc.tokensIncomplete = true
      }
      usageAddModel(acc, normalized)
    } else acc.tokensIncomplete = true
    if (hasCost) usageAddCost(acc, event.total_cost_usd)
    else acc.costIncomplete = true
  }
}

export function lookupEntry(table, harness, model) {
  const candidates = [`${harness}/${model}`, model, harness]
  for (const key of candidates) {
    if (key && Object.hasOwn(table, key)) return { key, entry: table[key] }
  }
  return null
}

export function estimateCost(tokens, rate) {
  if (!rate) return null
  return (
    (tokens.input * rate.inputPerMillion +
      tokens.cacheRead * rate.cacheReadPerMillion +
      tokens.cacheWrite * rate.cacheWritePerMillion +
      tokens.output * rate.outputPerMillion) /
    1_000_000
  )
}

function isBuiltin(node) {
  const prompt = node.prompt?.trim()
  return (
    node.kind === 'test' && (!prompt || prompt === 'nonempty' || prompt.startsWith('contains:'))
  )
}

function isModelNode(node) {
  return Boolean(
    node?.harness &&
      node.harness !== 'grokbot' &&
      !['note', 'approval'].includes(node.kind) &&
      !isBuiltin(node),
  )
}

function combineCostSource(sources) {
  const set = new Set(sources)
  if (!set.size) return null
  if (set.size > 1) return 'mixed'
  return [...set][0]
}

function normalizeConfig(config) {
  if (!config || typeof config !== 'object') return EMPTY_USAGE_CONFIG
  return {
    rates: config.rates && typeof config.rates === 'object' ? config.rates : {},
    plans: config.plans && typeof config.plans === 'object' ? config.plans : {},
  }
}

function deriveAttempt(record, config) {
  const usage = record.usage
  const tokensKnown = usage?.tokensKnown === true
  const tokens = zeroTokens()
  let cost = null
  let costSource = null
  let costPartial = false
  const modelRows = []
  const planTotals = new Map()
  let unmatchedTokens = 0
  const tokensRecorded = Boolean(usage && (tokensKnown || (usage.models?.length ?? 0) > 0))
  if (usage) {
    for (const model of usage.models ?? []) {
      addTokens(tokens, model.tokens)
      const rate = lookupEntry(config.rates, model.harness, model.model)
      const estimate = estimateCost(model.tokens, rate?.entry)
      const plan = lookupEntry(config.plans, model.harness, model.model)
      const total = tokenTotal(model.tokens)
      if (plan) {
        const current = planTotals.get(plan.key) ?? { key: plan.key, plan: plan.entry, tokens: 0 }
        current.tokens += total
        planTotals.set(plan.key, current)
      } else if (total > 0) unmatchedTokens += total
      modelRows.push({
        harness: model.harness,
        model: model.model,
        tokens: { ...model.tokens },
        total,
        ...(estimate === null ? {} : { estimatedCostUSD: estimate }),
        ...(plan ? { planKey: plan.key } : {}),
      })
    }
    const balanceOnly = usage.source === 'opencode' && usage.reportedCostUSD === 0 && tokenTotal(tokens) > 0
    if (nonNegative(usage.reportedCostUSD) && !balanceOnly) {
      cost = usage.reportedCostUSD
      costSource = 'provider'
      costPartial = usage.costPartial === true
    } else if (tokensKnown && tokenTotal(tokens) === 0) {
      cost = 0
      costSource = 'zero'
    } else if (
      tokensRecorded &&
      modelRows.length &&
      modelRows.every((row) => row.estimatedCostUSD !== undefined)
    ) {
      cost = modelRows.reduce((sum, row) => sum + row.estimatedCostUSD, 0)
      costSource = 'estimated'
      costPartial = !tokensKnown
    }
  }
  const plans = [...planTotals.values()].map(({ key, plan, tokens: used }) => ({
    key,
    label: plan.label,
    metric: plan.metric,
    unit: plan.unit,
    limit: plan.limit,
    window: plan.window,
    tokens: used,
    percent: (used / plan.limit) * 100,
  }))
  return {
    nodeId: record.nodeId,
    label: record.label,
    attempt: record.attempt,
    backup: record.backup,
    status: record.status,
    recorded: Boolean(usage),
    tokensKnown,
    tokensRecorded,
    tokens,
    total: tokenTotal(tokens),
    cost,
    costSource,
    costPartial,
    models: modelRows,
    plans,
    unmatchedTokens,
  }
}

function aggregateAttempts(attempts, config) {
  const tokens = zeroTokens()
  const tokenAttempts = attempts.filter((attempt) => attempt.tokensRecorded)
  const tokensRecorded = tokenAttempts.length > 0
  const tokensKnown = attempts.length > 0 && attempts.every((attempt) => attempt.tokensKnown)
  const tokensPartial = tokensRecorded && !tokensKnown
  let cost = 0
  let costCount = 0
  const costSources = []
  const planMap = new Map()
  let unmatchedTokens = 0
  for (const attempt of attempts) {
    addTokens(tokens, attempt.tokens)
    if (attempt.cost !== null) {
      cost += attempt.cost
      costCount++
      costSources.push(attempt.costSource)
    }
    if (attempt.unmatchedTokens > 0) unmatchedTokens += attempt.unmatchedTokens
    for (const plan of attempt.plans) {
      const current = planMap.get(plan.key) ?? {
        ...plan,
        tokens: 0,
        percent: 0,
      }
      current.tokens += plan.tokens
      planMap.set(plan.key, current)
    }
  }
  const plans = [...planMap.values()].map((plan) => ({
    ...plan,
    percent: (plan.tokens / plan.limit) * 100,
    partial: !tokensKnown || unmatchedTokens > 0,
  }))
  let costState
  if (!attempts.length) costState = 'none'
  else if (costCount === 0) costState = tokensRecorded ? 'unconfigured' : 'unknown'
  else if (attempts.some((attempt) => attempt.cost === null || attempt.costPartial))
    costState = 'partial'
  else costState = 'complete'
  const missingAttempts = attempts.filter((attempt) => !attempt.recorded).length
  const partialAttempts = attempts.filter(
    (attempt) => !attempt.recorded || !attempt.tokensKnown || attempt.costPartial,
  ).length
  return {
    attempts: attempts.length,
    missingAttempts,
    partialAttempts,
    tokens,
    total: tokenTotal(tokens),
    tokensKnown,
    tokensRecorded,
    tokensPartial,
    cost: costCount ? cost : null,
    costSource: costCount ? combineCostSource(costSources) : null,
    costState,
    plans,
    unmatchedTokens,
  }
}

export function summarizeUsage(run, config, count = run.events.length) {
  const normalized = normalizeConfig(config)
  const events = run.events.slice(0, count)
  const nodes = new Map(run.graph.nodes.map((node) => [node.id, node]))
  const records = new Map()
  const allowances = new Map()
  function ensure(node, event) {
    const key = `${event.nodeId}\0${event.attempts}`
    let record = records.get(key)
    if (!record) {
      record = {
        nodeId: event.nodeId,
        label: node.label || node.id,
        attempt: event.attempts,
        backup: event.backup,
        status: event.status,
        usage: undefined,
      }
      records.set(key, record)
    }
    if (event.backup) record.backup = event.backup
    return record
  }
  for (const event of events) {
    if (event.nodeId == null) continue
    const node = nodes.get(event.nodeId)
    if (!node) continue
    const live = ['running', 'waiting', 'passed', 'failed', 'cancelled'].includes(event.status)
    if (event.usage) {
      const record = ensure(node, event)
      if (!record.usage) record.usage = event.usage
      record.status = event.status
      for (const allowance of event.usage.allowances ?? []) {
        allowances.delete(`${allowance.provider}\0${allowance.window}`)
        allowances.set(`${allowance.provider}\0${allowance.window}`, allowance)
      }
    }
    if (live && (event.modelAttempt || (isModelNode(node) && (!run.usageTracked || event.status === 'running'))))
      ensure(node, event).status = event.status
  }
  const attempts = [...records.values()]
    .map((record) => deriveAttempt(record, normalized))
  let state
  if (!attempts.length) state = 'none'
  else if (!run.usageTracked && attempts.some((attempt) => !attempt.recorded)) state = 'legacy'
  else if (
    attempts.every((attempt) => attempt.recorded && attempt.tokensKnown && !attempt.costPartial)
  )
    state = 'complete'
  else if (attempts.some((attempt) => attempt.recorded)) state = 'partial'
  else state = 'unknown'
  const aggregate = aggregateAttempts(attempts, normalized)
  const stepMap = new Map()
  for (const attempt of attempts) {
    if (!stepMap.has(attempt.nodeId))
      stepMap.set(attempt.nodeId, { id: attempt.nodeId, label: attempt.label, attempts: [] })
    stepMap.get(attempt.nodeId).attempts.push(attempt)
  }
  const steps = run.graph.nodes
    .filter((node) => stepMap.has(node.id))
    .map((node) => {
      const group = stepMap.get(node.id)
      const summary = aggregateAttempts(group.attempts, normalized)
      return {
        id: node.id,
        label: group.label,
        ...summary,
        attempts: group.attempts,
      }
    })
  return {
    tracked: Boolean(run.usageTracked),
    state,
    ...aggregate,
    reportedAllowances: [...allowances.values()],
    steps,
  }
}

export function formatTokens(value) {
  if (!Number.isFinite(value)) return '—'
  const units = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ]
  for (const [size, suffix] of units) {
    if (value >= size) {
      const scaled = value / size
      return `${scaled >= 100 ? Math.round(scaled) : Number(scaled.toFixed(1))}${suffix}`
    }
  }
  return String(Math.round(value))
}

export function formatUSD(value) {
  if (!Number.isFinite(value)) return '—'
  if (value === 0) return '$0.00'
  if (value < 0.000001) return '<$0.000001'
  if (value < 0.1) return `$${Number(value.toFixed(6))}`
  return `$${value.toFixed(2)}`
}

export function formatPercent(value) {
  if (!Number.isFinite(value)) return '—'
  if (value > 0 && value < 0.1) return '<0.1%'
  const rounded = Math.round(value * 10) / 10
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`
}
