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
  X,
} from 'lucide-react'
import './runs.css'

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

function replay(run, count) {
  const events = run.events.slice(0, count)
  const steps = Object.fromEntries(
    run.graph.nodes.map(({ id }) => [id, { status: 'pending', attempts: 0, output: '' }]),
  )
  let status = 'running'
  for (const { nodeId, status: state, output, attempts } of events) {
    if (nodeId === null) status = state
    else steps[nodeId] = { status: state, output, attempts }
  }
  return { ...run, steps, events, status, updatedAt: events.at(-1)?.at ?? run.createdAt }
}

function Step({ node, step, open, toggle, busy, act, readOnly, canRestart }) {
  const [output, setOutput] = useState('')
  return (
    <div className="runs-step">
      <button className="runs-row" aria-expanded={open} onClick={toggle}>
        {open ? <ChevronDown /> : <ChevronRight />}
        <span className="runs-name">{node.label || node.id}</span>
        <Status status={step.status} />
      </button>
      {open && (
        <div className="runs-inspect">
          <small>
            {[node.kind, node.model, step.attempts > 0 && `Attempt ${step.attempts}`]
              .filter(Boolean)
              .join(' · ')}
          </small>
          {node.prompt && (
            <details>
              <summary>Prompt</summary>
              <pre>{node.prompt}</pre>
            </details>
          )}
          {step.output && (
            <div>
              <small>Output</small>
              <pre>{step.output}</pre>
            </div>
          )}
          {!readOnly && step.status === 'waiting' && (
            <>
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
                      act({ action, nodeId: node.id, attempt: step.attempts, output: output.trim() })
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

function RunDetail({ run, back, busy, act, onRun }) {
  const [cursor, setCursor] = useState(null)
  const [expanded, setExpanded] = useState()
  const viewing = cursor !== null
  const frame = useMemo(() => (viewing ? replay(run, cursor) : run), [run, cursor, viewing])
  useEffect(() => {
    onRun(frame)
  }, [frame, onRun])
  const { nodes } = frame.graph
  const event = frame.events.at(-1)
  const focus = viewing
    ? event?.nodeId
    : nodes.find((node) => ['waiting', 'failed'].includes(frame.steps[node.id]?.status))?.id
  const terminal = ['passed', 'cancelled'].includes(run.status)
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
        <div className="runs-task">{run.task}</div>
        <small>
          v{run.graph.version} · {timestamp(run.createdAt || run.events[0]?.at)}
        </small>
        <div className="runs-line">
          <button disabled={busy || !run.events.length} onClick={() => seek(viewing ? null : 1)}>
            <History />
            {viewing ? 'Exit replay' : 'Replay'}
          </button>
          {!viewing && ['cancelled', 'running'].includes(run.status) && (
            <button disabled={busy} onClick={() => act({ action: 'resume' })}>
              <Play />
              Resume
            </button>
          )}
          {!viewing && !terminal && (
            <button disabled={busy} onClick={() => act({ action: 'cancel' })}>
              <Square />
              Cancel
            </button>
          )}
        </div>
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
              node={node}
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

function RunPanel({ graph, onRun, close }) {
  const path = `/api/graphs/${encodeURIComponent(graph.id)}/runs`
  const [history, setHistory] = useState(null)
  const [task, setTask] = useState('')
  const [id, setId] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const run = history?.find((item) => item.id === id)

  useEffect(() => {
    const controller = new AbortController()
    request(path, { signal: controller.signal })
      .then(setHistory)
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message)
      })
    return () => controller.abort()
  }, [path, reload])

  useEffect(() => {
    if (!id) onRun(null)
  }, [id, onRun])
  useEffect(() => () => onRun(null), [onRun])

  useEffect(() => {
    if (busy || !history || (run && ['passed', 'cancelled'].includes(run.status))) return
    const controller = new AbortController()
    const timer = setInterval(
      async () => {
        try {
          const fresh = await request(run ? `/api/runs/${run.id}` : path, { signal: controller.signal })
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
  }, [busy, run, history, path])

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
        run ? items.map((item) => (item.id === next.id ? next : item)) : [next, ...items],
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
    <section className="runs" aria-label="Runs">
      <div className="runs-head">
        <h2>Runs</h2>
        <button className="runs-quiet" onClick={close} aria-label="Close runs">
          <X />
        </button>
      </div>
      {error && (
        <div className="runs-error" role="alert">
          {error}
          {!history && (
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
      <div className="runs-scroll" key={id}>
        {run ? (
          <RunDetail
            run={run}
            onRun={onRun}
            busy={busy}
            act={submit}
            back={() => {
              setError('')
              setId(null)
            }}
          />
        ) : (
          <>
            <form
              className="runs-block"
              onSubmit={(event) => {
                event.preventDefault()
                submit({ task: task.trim(), version: graph.version })
              }}
            >
              <label>
                Task
                <textarea
                  rows={3}
                  required
                  value={task}
                  disabled={busy}
                  onChange={(e) => setTask(e.target.value)}
                  placeholder="What should this graph do?"
                />
              </label>
              <small>
                Unconfigured models wait for manual results. Approvals always require a decision.
              </small>
              <button
                className="runs-primary"
                disabled={busy || !history || !task.trim() || !graph.nodes.length}
              >
                <Play />
                {busy ? 'Starting…' : 'Start run'}
              </button>
            </form>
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
                    {item.task}
                    <small>
                      v{item.graph.version} · {timestamp(item.createdAt || item.events[0]?.at)}
                    </small>
                  </span>
                  <Status status={item.status} />
                  <ChevronRight />
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  )
}

export default function Runs({ graph, onRun, close }) {
  return <RunPanel key={graph.id} graph={graph} onRun={onRun} close={close} />
}
