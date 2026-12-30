import React, { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  History,
  Play,
  RotateCcw,
  Square,
  SquareTerminal,
  X,
} from 'lucide-react'
import './runs.css'
import { RunSkills, SkillPlan } from './Skills'
import { kindLabel } from './Canvas'
import { HarnessIcon, names } from './ModelPicker'
import { attemptRoute, external, replay } from './harness.mjs'
import { CopyText } from './Session'
import { summarizeUsage, formatTokens, formatUSD, formatPercent } from './usage.mjs'

const costSourceLong = {
  provider: 'provider-reported',
  estimated: 'estimated from rates',
  mixed: 'provider + estimated',
  zero: 'no tokens',
}
const costSourceShort = {
  provider: 'provider',
  estimated: 'est.',
  mixed: 'mixed',
  zero: 'no tokens',
}

function costSourceLabel(source, long = false) {
  const names = long ? costSourceLong : costSourceShort
  return names[source] || (long ? 'estimated from rates' : 'est.')
}

function planIdentity(plan) {
  return plan.label === plan.key ? plan.label : `${plan.label} (${plan.key})`
}

function planLabel(plan) {
  const provider = plan.key.split('/')[0]
  return plan.label.toLowerCase().includes(provider.toLowerCase())
    ? plan.label
    : planIdentity(plan)
}

function StepUsageLine({ usage }) {
  if (!usage.tokensRecorded && usage.cost === null) return null
  const tokens = usage.tokensRecorded
    ? `${usage.tokensKnown ? '' : '≥'}${formatTokens(usage.total)} tok${usage.tokensKnown ? '' : ' partial'}`
    : '— tok'
  const cost =
    usage.cost === null
      ? '—'
      : `${formatUSD(usage.cost)}${usage.costState === 'partial' ? '+' : ''} ${costSourceLabel(usage.costSource)}${usage.costState === 'partial' ? ' partial' : ''}`
  return (
    <small className="runs-step-figures">
      <span>{tokens}</span> · <span>{cost}</span>
      {usage.plans.map((plan) => (
        <React.Fragment key={plan.key}>
          {' · '}
          <span
            title={`${planIdentity(plan)} · ${plan.window}`}
            aria-label={`${formatPercent(plan.percent)} of ${planIdentity(plan)} ${plan.window}${plan.partial ? ' partial' : ''}`}
          >
            {formatPercent(plan.percent)}
            {plan.partial ? ' partial' : ''}
          </span>
        </React.Fragment>
      ))}
    </small>
  )
}

function UsageAttempts({ usage }) {
  return (
    <div className="runs-step-usage">
      <small>
        Usage · {usage.attempts.length} {usage.attempts.length === 1 ? 'attempt' : 'attempts'}
        {usage.partialAttempts > 0 ? ` · ${usage.partialAttempts} incomplete` : ''}
      </small>
      <ol className="runs-usage-attempts">
        {usage.attempts.map((attempt, index) => {
          const attemptTokens = attempt.tokensRecorded
            ? `${attempt.tokensKnown ? '' : '≥'}${formatTokens(attempt.total)} tok${attempt.tokensKnown ? '' : ' partial'}`
            : 'tokens not recorded'
          const attemptCost =
            attempt.cost === null
              ? 'cost not recorded'
              : `${formatUSD(attempt.cost)}${attempt.costPartial ? '+' : ''} ${costSourceLabel(attempt.costSource)}${attempt.costPartial ? ' partial' : ''}`
          const attemptPlans = attempt.plans.map(
            (plan) =>
              `${formatPercent(plan.percent)} ${planIdentity(plan)} · ${plan.window}${plan.partial || !attempt.tokensKnown ? ' partial' : ''}`,
          )
          return (
            <li key={`${attempt.attempt}:${attempt.backup ?? 0}:${index}`}>
              <span>
                Attempt {attempt.attempt}
                {attempt.backup ? ` · backup ${attempt.backup}` : ''}
              </span>
              <small>{[attemptTokens, attemptCost, ...attemptPlans].join(' · ')}</small>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

async function request(path, options) {
  const response = await fetch(path, options)
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || response.statusText)
  return data
}

function timestamp(at) {
  if (!at) return ''
  return new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  })
}

function Status({ status }) {
  const Icon =
    {
      passed: CircleCheck,
      failed: CircleX,
      waiting: CirclePause,
      running: CircleDashed,
      cancelled: CircleX,
    }[status] || Circle
  return (
    <span className="runs-status" data-status={status}>
      <Icon />
      {status}
    </span>
  )
}

function Step({
  runId,
  node,
  step,
  usage,
  plan,
  open,
  toggle,
  busy,
  act,
  readOnly,
  canRestart,
  openStep,
}) {
  const [output, setOutput] = useState('')
  const route = attemptRoute(node, step)
  const showUsageAttempts =
    usage &&
    usage.attempts.length > 0 &&
    (usage.attempts.length > 1 ||
      usage.partialAttempts > 0 ||
      usage.attempts[0].attempt > 1 ||
      usage.attempts[0].backup)
  return (
    <div className="runs-step">
      <button className="runs-row" aria-expanded={open} onClick={toggle}>
        {open ? <ChevronDown /> : <ChevronRight />}
        <span className="runs-name">
          <span>{node.label || node.id}</span>
          {usage && <StepUsageLine usage={usage} />}
        </span>
        <Status status={step.status} />
      </button>
      {open && (
        <div className="runs-inspect">
          <small>
            {route.harness && <HarnessIcon id={route.harness} />}
            {[
              step.backup && `Backup ${step.backup}`,
              names[route.harness] || kindLabel(node.kind),
              external(route) ? 'External' : route.model,
              route.effort,
              step.attempts > 0 && `Attempt ${step.attempts}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
          {showUsageAttempts && <UsageAttempts usage={usage} />}
          {node.prompt && (
            <details>
              <summary>Prompt</summary>
              <pre className="runs-quote">{node.prompt}</pre>
            </details>
          )}
          {plan && (
            <details>
              <summary>Skills · {plan.items.length}</summary>
              <SkillPlan plan={plan} />
            </details>
          )}
          {step.attempts > 0 && (
            <button onClick={() => openStep(node.id)}>
              <SquareTerminal /> Open session
            </button>
          )}
          {!readOnly && step.status === 'waiting' && (
            <>
              {external(route) && (
                <>
                  <small>
                    Send this handoff to Grok Bot. It can report through MCP, or you can paste its
                    evidence below.
                  </small>
                  <CopyText
                    label="Copy Grok Bot handoff"
                    showLabel
                    getText={() =>
                      `Use nstack-graphs MCP at ${location.origin}/mcp. Call grokbot_handoff with ${JSON.stringify({ runId, nodeId: node.id, attempt: step.attempts })}. Only perform the returned step within its approved scope. Stop if the attempt is stale or the scope is unclear. Report evidence or blockers through actions for the same attempt.`
                    }
                  />
                </>
              )}
              <label>
                Evidence
                <textarea
                  rows={3}
                  value={output}
                  onChange={(event) => setOutput(event.target.value)}
                  placeholder="Paste results or explain your decision"
                />
              </label>
              <div className="runs-line">
                {['pass', 'fail'].map((action) => (
                  <button
                    key={action}
                    className={action === 'pass' ? 'runs-primary' : 'runs-danger'}
                    disabled={busy || !output.trim()}
                    onClick={() =>
                      act({
                        action,
                        nodeId: node.id,
                        attempt: step.attempts,
                        output: output.trim(),
                      })
                    }
                  >
                    {action === 'pass' ? (
                      <>
                        <Check />
                        Pass
                      </>
                    ) : (
                      <>
                        <X />
                        Fail
                      </>
                    )}
                  </button>
                ))}
              </div>
            </>
          )}
          {!readOnly && step.status === 'failed' && (
            <button disabled={busy} onClick={() => act({ action: 'retry', nodeId: node.id })}>
              <RotateCcw />
              Retry
            </button>
          )}
          {canRestart && ['passed', 'failed'].includes(step.status) && (
            <button
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    'Run this step and all downstream steps again? Previous results stay in replay.',
                  )
                )
                  act({ action: 'restart', nodeId: node.id })
              }}
            >
              <RotateCcw />
              Rerun branch
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function UsageSection({ summary }) {
  const stateLabel =
    {
      complete: 'Recorded',
      partial: `Partial usage · ${summary.partialAttempts} of ${summary.attempts} incomplete`,
      unknown: 'Usage unavailable',
      legacy: 'Not recorded · older run',
      none: 'No model calls',
    }[summary.state] || summary.state
  if (summary.state === 'none') return null
  if (!summary.tokensRecorded && summary.cost === null && !summary.reportedAllowances.length)
    return (
      <section className="runs-usage" aria-label="Usage">
        <div className="runs-usage-head">
          <h3>Usage</h3>
          <span className="runs-usage-state" data-state={summary.state}>
            {stateLabel}
          </span>
        </div>
      </section>
    )
  const tokensValue = summary.tokensRecorded
    ? `${summary.tokensKnown ? '' : '≥'}${summary.total.toLocaleString('en-US')}`
    : '—'
  const tokensNote = !summary.tokensRecorded
    ? 'not recorded'
    : summary.tokensKnown
      ? 'in + cache + out'
      : 'partial'
  const costValue =
    summary.cost === null
      ? '—'
      : `${formatUSD(summary.cost)}${summary.costState === 'partial' ? '+' : ''}`
  const costNote =
    summary.cost === null
      ? summary.costState === 'unconfigured'
        ? 'Rates not set'
        : 'No cost data'
      : [
          costSourceLabel(summary.costSource, true),
          summary.costState === 'partial' && 'partial',
        ]
          .filter(Boolean)
          .join(' · ')
  return (
    <section className="runs-usage" aria-label="Usage">
      <div className="runs-usage-head">
        <h3>Usage</h3>
        <span className="runs-usage-state" data-state={summary.state}>
          {stateLabel}
        </span>
      </div>
      <dl className="runs-metrics">
        <div>
          <dt>Tokens</dt>
          <dd>
            <strong
              title={summary.tokensRecorded ? `${summary.total.toLocaleString()} tokens` : undefined}
            >
              {tokensValue}
            </strong>
            <small>{tokensNote}</small>
          </dd>
        </div>
        <div>
          <dt>API-equivalent</dt>
          <dd>
            <strong>{costValue}</strong>
            <small>{costNote}</small>
          </dd>
        </div>
      </dl>
      <div className="runs-plans">
        <h4>Subscription</h4>
        {summary.plans.length === 0 ? (
          <small>Allowance not set</small>
        ) : (
          summary.plans.map((plan) => (
            <div
              className="runs-plan-row"
              key={plan.key}
              title={`${planIdentity(plan)} · ${plan.window} · ${formatTokens(plan.tokens)} of ${formatTokens(plan.limit)} ${plan.unit}`}
            >
              <strong>
                {formatPercent(plan.percent)}
              </strong>
              <span>
                {planLabel(plan)} · {plan.window} ·{' '}
                {formatTokens(plan.tokens)}/{formatTokens(plan.limit)} {plan.unit}
                {plan.partial ? ' partial' : ''}
              </span>
            </div>
          ))
        )}
      </div>
      {summary.reportedAllowances.length > 0 && (
        <div className="runs-account" aria-label="Account usage reported by provider">
          <h4>Account usage (reported)</h4>
          {summary.reportedAllowances.map((allowance) => (
            <div className="runs-account-row" key={`${allowance.provider}\0${allowance.window}`}>
              <strong>{formatPercent(allowance.percent)}</strong>
              <small>
                {allowance.provider} · {allowance.window}
              </small>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

function RunDetail({ run, back, busy, act, onRun, openStep, usageConfig }) {
  const [showTask, setShowTask] = useState(false)
  const [cursor, setCursor] = useState(null)
  const [expanded, setExpanded] = useState()
  const viewing = cursor !== null
  const frame = useMemo(() => (viewing ? replay(run, cursor) : run), [run, cursor, viewing])
  const usage = useMemo(() => summarizeUsage(frame, usageConfig), [frame, usageConfig])
  const usageByNode = useMemo(
    () => new Map(usage.steps.map((step) => [step.id, step])),
    [usage],
  )
  useEffect(() => {
    onRun(frame)
  }, [frame, onRun])
  const { nodes } = frame.graph
  const event = frame.events.at(-1)
  const focus = viewing
    ? event?.nodeId
    : nodes.find((node) => ['waiting', 'failed'].includes(frame.steps[node.id]?.status))?.id
  const terminal = ['passed', 'cancelled'].includes(run.status)
  const created = timestamp(run.createdAt || run.events[0]?.at)
  const replayLabel = viewing ? 'Exit replay' : 'Replay'
  function seek(value) {
    setExpanded(undefined)
    setCursor(value)
  }
  return (
    <>
      <div className="runs-block">
        <div className="runs-line">
          <button className="runs-quiet" onClick={back} disabled={busy}>
            <ArrowLeft />
            All runs
          </button>
          <Status status={run.status} />
        </div>
        <div className="runs-summary">
          <button
            className="runs-quiet runs-task"
            title={[run.project, run.task].filter(Boolean).join('\n')}
            aria-expanded={showTask}
            onClick={() => setShowTask(!showTask)}
          >
            {showTask ? <ChevronDown /> : <ChevronRight />}
            <span>{run.task}</span>
            <small>
              v{run.graph.version} · {created}
            </small>
          </button>
          <button
            title={replayLabel}
            aria-label={replayLabel}
            disabled={busy || !run.events.length}
            onClick={() => seek(viewing ? null : 1)}
          >
            <History />
          </button>
          {!viewing && ['cancelled', 'running'].includes(run.status) && (
            <button
              title="Resume"
              aria-label="Resume"
              disabled={busy}
              onClick={() => act({ action: 'resume' })}
            >
              <Play />
            </button>
          )}
          {!viewing && !terminal && (
            <button
              title="Cancel"
              aria-label="Cancel"
              disabled={busy}
              onClick={() => act({ action: 'cancel' })}
            >
              <Square />
            </button>
          )}
        </div>
        {showTask && (
          <div>
            <small>
              {[run.project, `v${run.graph.version}`, created].filter(Boolean).join(' · ')}
            </small>
            <pre className="runs-quote">{run.task}</pre>
          </div>
        )}
        {viewing && (
          <div className="runs-replay">
            <div className="runs-line">
              <span>At this event</span>
              <Status status={frame.status} />
            </div>
            <div className="runs-line">
              <span>
                Event {cursor} of {run.events.length}
              </span>
              <small>{timestamp(event.at)}</small>
            </div>
            <input
              aria-label="Replay event"
              type="range"
              min={1}
              max={run.events.length}
              value={cursor}
              onChange={(e) => seek(Number(e.target.value))}
            />
            <div>
              {nodes.find((node) => node.id === event.nodeId)?.label || 'Run'} · {event.status}
            </div>
            {!event.nodeId && event.output && <pre>{event.output}</pre>}
          </div>
        )}
        <UsageSection summary={usage} />
      </div>
      <div className="runs-list">
        <h3>
          Steps <small>{nodes.length}</small>
        </h3>
        {nodes.map((node) => {
          const step = frame.steps[node.id] || { status: 'pending' }
          const open = (expanded === undefined ? focus : expanded) === node.id
          return (
            <Step
              key={`${node.id}:${run.steps[node.id].attempts}:${run.steps[node.id].status}`}
              runId={run.id}
              node={node}
              usage={usageByNode.get(node.id)}
              plan={run.skillPlan?.[node.id]}
              openStep={openStep}
              step={step}
              open={open}
              toggle={() => setExpanded(open ? null : node.id)}
              busy={busy}
              canRestart={!viewing && !['running', 'cancelled'].includes(run.status)}
              readOnly={viewing || terminal}
              act={(body) => {
                setExpanded(undefined)
                act(body)
              }}
            />
          )
        })}
      </div>
    </>
  )
}

function useProjects(enabled) {
  const [sources, setSources] = useState({})
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const active = new Set()
    async function read(scope) {
      if (active.has(scope)) return
      active.add(scope)
      try {
        const data = await request(`/api/projects?details=1&scope=${scope}`, {
          signal: controller.signal,
          cache: 'no-store',
        })
        if (!controller.signal.aborted) setSources((previous) => ({ ...previous, [scope]: data }))
      } catch {
        if (!controller.signal.aborted)
          setSources((previous) => ({
            ...previous,
            [scope]: { items: [], warnings: [`Couldn’t load ${scope} projects`] },
          }))
      } finally {
        active.delete(scope)
      }
    }
    function sync() {
      if (document.hidden) return
      read('local')
      read('remote')
    }
    sync()
    const timer = setInterval(sync, 30000)
    window.addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      controller.abort()
      clearInterval(timer)
      window.removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [enabled])
  const lists = [sources.local, sources.remote].filter(Boolean)
  return {
    items: lists.flatMap((list) => list.items),
    warnings: lists.flatMap((list) => list.warnings),
  }
}

function RunPanel({ graph, onRun, close, openStep, creating, id, setId }) {
  const path = `/api/graphs/${encodeURIComponent(graph.id)}/runs`
  const [history, setHistory] = useState(null)
  const [task, setTask] = useState('')
  const [project, setProject] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [usageConfig, setUsageConfig] = useState({ rates: {}, plans: {} })
  const run = history?.find((item) => item.id === id)
  const { items: projects, warnings } = useProjects(creating)
  const selected = projects.find((item) => item.id === project)
  const missing = Boolean(project && !selected)

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/usage/config', { signal: controller.signal, cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((config) => {
        if (config && !controller.signal.aborted) setUsageConfig(config)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [])

  useEffect(() => {
    setError('')
    if (creating || id) return
    const controller = new AbortController()
    request(path, { signal: controller.signal })
      .then(setHistory)
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message)
      })
    return () => controller.abort()
  }, [path, reload, creating, id])

  useEffect(() => {
    if (!id) onRun(null)
  }, [id, onRun])
  useEffect(() => () => onRun(null), [onRun])

  useEffect(() => {
    if (creating || busy || !history || (run && ['passed', 'cancelled'].includes(run.status)))
      return
    const controller = new AbortController()
    const timer = setInterval(
      async () => {
        try {
          const fresh = await request(run ? `/api/runs/${run.id}` : path, {
            signal: controller.signal,
          })
          if (controller.signal.aborted) return
          if (!run) setHistory(fresh)
          else if (fresh.events.length > run.events.length)
            setHistory((items) => items.map((item) => (item.id === fresh.id ? fresh : item)))
        } catch (err) {
          if (!controller.signal.aborted) setError(err.message)
        }
      },
      run?.status === 'running' ? 1000 : 3500,
    )
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [busy, run, history, path, creating])

  async function submit(body) {
    setBusy(true)
    setError('')
    try {
      const next = await request(run ? `/api/runs/${encodeURIComponent(run.id)}` : path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      setHistory((items) =>
        run ? items.map((item) => (item.id === next.id ? next : item)) : [next, ...(items ?? [])],
      )
      setId(next.id)
      setTask('')
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="runs" aria-label={creating ? 'Start a run' : 'Runs'}>
      <div className="runs-head">
        <h2>{creating ? 'Start a run' : run ? `Run #${run.runNumber}` : 'Runs'}</h2>
        <button className="runs-quiet" onClick={close} aria-label="Close runs">
          <X />
        </button>
      </div>
      {error && (
        <div className="runs-error" role="alert">
          {error}
          {!creating && !history && (
            <button
              onClick={() => {
                setError('')
                setReload(reload + 1)
              }}
            >
              Reload
            </button>
          )}
        </div>
      )}
      <div className="runs-scroll" key={creating ? 'new' : id}>
        {run ? (
          <RunDetail
            run={run}
            usageConfig={usageConfig}
            onRun={onRun}
            openStep={openStep}
            busy={busy}
            act={submit}
            back={() => {
              setError('')
              setId(null)
            }}
          />
        ) : creating ? (
          <form
            className="runs-block"
            onSubmit={(event) => {
              event.preventDefault()
              submit({ task: task.trim(), version: graph.version, project: project || undefined })
            }}
          >
            {(projects.length > 0 || missing) && (
              <label>
                Project
                <select
                  aria-label="Project"
                  value={project}
                  disabled={busy}
                  onChange={(e) => setProject(e.target.value)}
                >
                  <option value="">No project</option>
                  {missing && (
                    <option value={project} disabled>
                      {project} · unavailable
                    </option>
                  )}
                  {Object.entries(Object.groupBy(projects, (item) => item.group)).map(
                    ([group, items]) => (
                      <optgroup key={group} label={group}>
                        {items.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name}
                          </option>
                        ))}
                      </optgroup>
                    ),
                  )}
                </select>
                {selected && (
                  <small>
                    {selected.group} · {selected.git ? 'Git' : 'Folder'}
                  </small>
                )}
              </label>
            )}
            {warnings.map((text) => (
              <small role="status" key={text}>
                {text}
              </small>
            ))}
            <label>
              Task
              <textarea
                rows={3}
                autoFocus
                required
                value={task}
                disabled={busy}
                onChange={(e) => setTask(e.target.value)}
                placeholder="What should this graph do?"
              />
            </label>
            <small>
              {missing
                ? 'Choose an available project to start.'
                : project
                  ? selected.git
                    ? 'Starts from the current commit. Changes stay on separate branches.'
                    : 'Starts from an isolated snapshot of this folder.'
                  : 'Unconfigured models wait for manual results. Approvals always require a decision.'}
            </small>
            <RunSkills
              key={JSON.stringify([task, project])}
              graph={graph}
              task={task}
              project={project}
            />
            <button
              className="runs-primary"
              disabled={busy || missing || !task.trim() || !graph.nodes.length}
            >
              <Play />
              {busy ? 'Starting…' : 'Start run'}
            </button>
          </form>
        ) : (
          <div className="runs-list">
            <h3>
              History <small>{history?.length}</small>
            </h3>
            {!history && !error && <p role="status">Loading runs…</p>}
            {history?.length === 0 && <p>No runs yet.</p>}
            {history?.map((item) => (
              <button
                key={item.id}
                className="runs-row"
                disabled={busy}
                onClick={() => {
                  setError('')
                  setId(item.id)
                }}
              >
                <span className="runs-name">
                  <span className="runs-number">Run #{item.runNumber}</span>
                  {item.task}
                  <small>
                    {item.project && `${item.project} · `}v{item.graph.version} ·{' '}
                    {timestamp(item.createdAt || item.events[0]?.at)}
                  </small>
                </span>
                <Status status={item.status} />
                <ChevronRight />
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

export default function Runs(props) {
  return <RunPanel key={props.graph.id} {...props} />
}
