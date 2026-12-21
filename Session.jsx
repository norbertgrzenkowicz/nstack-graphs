import React, { memo, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown from 'react-markdown'
import { names } from './ModelPicker'
import { attemptRoute } from './harness.mjs'
import { SkillPlan } from './Skills'
import remarkGfm from 'remark-gfm'
import {
  ArrowDownToLine,
  ArrowUpRight,
  Check,
  Copy,
  GitBranch,
  Maximize,
  Minimize,
  Search,
  X,
} from 'lucide-react'
import wasmUrl from 'ghostty-web/ghostty-vt.wasm?url'
import './session.css'

export function CopyText({ getText, label = 'Copy', showLabel = label === 'Copy' }) {
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 2000)
    return () => clearTimeout(timer)
  }, [message])
  async function copy() {
    try {
      await navigator.clipboard.writeText(getText())
      setMessage('Copied')
    } catch {
      setMessage('Copy failed')
    }
  }
  return (
    <button
      type="button"
      onClick={copy}
      aria-live="polite"
      aria-label={message || label}
      title={message || label}
    >
      {message === 'Copied' ? <Check /> : <Copy />} {showLabel && (message || label)}
    </button>
  )
}

function CodeBlock({ children }) {
  const pre = useRef(null)
  return (
    <div className="session-code">
      <div>
        <span>{children.props.className?.replace(/^language-/, '') || 'Code'}</span>
        <CopyText getText={() => pre.current.textContent} />
      </div>
      <pre ref={pre}>{children}</pre>
    </div>
  )
}

const components = {
  pre: CodeBlock,
  img: ({ alt }) => alt || null,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="session-table">
      <table>{children}</table>
    </div>
  ),
}

const Markdown = memo(function Markdown({ text }) {
  return (
    <div className="session-markdown">
      <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

function useArchive(path, running) {
  const [archive, setArchive] = useState(null)
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    let timer
    async function read() {
      let live = running
      try {
        const response = await fetch(path, { signal: controller.signal, cache: 'no-store' })
        if (!response.ok && response.status !== 404) throw Error()
        const data = response.ok ? await response.json() : { available: false }
        live = data.live
        if (!controller.signal.aborted) setArchive(data)
      } catch {
        if (controller.signal.aborted) return
        setArchive((previous) => ({ ...previous, error: true }))
      }
      if (live && !controller.signal.aborted) timer = setTimeout(read, 1500)
    }
    read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, running])
  return archive
}

let loader
function loadTerminal() {
  loader ??= import('ghostty-web')
    .then(async ({ Ghostty, Terminal }) => ({
      Terminal,
      ghostty: await Ghostty.load(wasmUrl),
    }))
    .catch((error) => {
      loader = null
      throw error
    })
  return loader
}

function plainText(vt) {
  return vt
    .replace(/\r\n/g, '\n')
    .replace(
      /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][A-Z0-9]|\x1b./g,
      '',
    )
}

function Capture({ vt, cols, rows, follow, setFollow }) {
  const viewport = useRef(null)
  const host = useRef(null)
  const [terminal, setTerminal] = useState(null)
  const [failed, setFailed] = useState(false)
  const painted = useRef(null)

  useEffect(() => {
    if (failed) return
    let disposed = false
    let term
    loadTerminal()
      .then(({ Terminal, ghostty }) => {
        if (disposed) return
        term = new Terminal({
          ghostty,
          cols,
          rows,
          disableStdin: true,
          cursorBlink: false,
          scrollback: 50000,
          fontSize: 13,
          fontFamily: 'ui-monospace, monospace',
          theme: { background: '#101012', foreground: '#e4e4e9' },
        })
        term.open(host.current)
        setTerminal(term)
      })
      .catch(() => {
        if (!disposed) setFailed(true)
      })
    return () => {
      disposed = true
      term?.dispose()
    }
  }, [cols, rows, failed])

  useLayoutEffect(() => {
    const view = viewport.current
    if (!view) return
    if (terminal && !failed && painted.current !== vt) {
      try {
        // A capture replaces the screen, modes and scrollback, not just visible cells.
        terminal.reset()
        terminal.write(vt.replace(/\r?\n/g, '\r\n'))
        painted.current = vt
        const height = host.current.querySelector('canvas').offsetHeight
        view.style.maxHeight = `${height}px`
        view.style.setProperty('--history', `${(terminal.getScrollbackLength() * height) / rows}px`)
      } catch {
        setFailed(true)
        return
      }
    }
    function sync() {
      if (follow) view.scrollTop = view.scrollHeight
      if (!failed && terminal) {
        // Ghostty 0.4 counts lines from the bottom. Native scrolling also handles touch.
        const line = host.current.offsetHeight / rows
        terminal.viewportY = Math.max(
          0,
          terminal.getScrollbackLength() - Math.floor(view.scrollTop / line),
        )
      }
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(view)
    function scroll() {
      if (follow && view.scrollTop + view.clientHeight < view.scrollHeight - 2) setFollow(false)
      else sync()
    }
    view.addEventListener('scroll', scroll)
    return () => {
      observer.disconnect()
      view.removeEventListener('scroll', scroll)
    }
  }, [terminal, failed, follow, vt, rows, setFollow])

  if (failed)
    return (
      <pre key="fallback" className="session-logs" ref={viewport} tabIndex={0}>
        {plainText(vt)}
      </pre>
    )
  return (
    <div
      className="session-screen"
      ref={viewport}
      tabIndex={0}
      role="region"
      aria-label="Read-only terminal"
    >
      {!terminal && <span className="session-loading">Loading terminal…</span>}
      <div className="session-ghost" ref={host} inert />
      <div style={{ height: 'var(--history)' }} />
      <span className="session-reader">{plainText(vt)}</span>
    </div>
  )
}

const Diff = memo(function Diff({ text }) {
  return (
    <pre className="session-diff">
      {text.split('\n').map((line, index) => {
        const type = /^(diff --git |index |--- |\+\+\+ )/.test(line)
          ? 'file'
          : line.startsWith('@@')
            ? 'hunk'
            : line[0] === '+'
              ? 'add'
              : line[0] === '-'
                ? 'remove'
                : ''
        return (
          <span data-line={type} key={index}>
            {line}
            {'\n'}
          </span>
        )
      })}
    </pre>
  )
})

function Rex({ archive, path }) {
  const [client, setClient] = useState('')
  const [state, setState] = useState('')
  const clients = archive?.clients || []
  if (!archive?.pane || !clients.length) return null
  const clientId = clients.find((c) => c.id === client)?.id ?? clients[0].id
  async function focus() {
    setState('opening')
    try {
      const response = await fetch(`${path}/focus`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId }),
      })
      if (!response.ok) {
        const { error } = await response.json()
        setState(error || 'Couldn’t open pane')
        return
      }
      setState('')
    } catch {
      setState('Couldn’t open pane')
    }
  }
  return (
    <>
      {clients.length > 1 && (
        <select
          aria-label="Rex client"
          value={clientId}
          onChange={(event) => {
            setState('')
            setClient(event.target.value)
          }}
        >
          {clients.map((c) => (
            <option value={c.id} key={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      )}
      <button disabled={state === 'opening'} onClick={focus}>
        <ArrowUpRight />
        Open in Rex
      </button>
      {state && state !== 'opening' && <span role="alert">{state}</span>}
    </>
  )
}

const tabs = ['result', 'terminal', 'changes']

function Attempt({ path, step, tab, setTab, id, plan }) {
  const archive = useArchive(path, step.status === 'running')
  const [follow, setFollow] = useState(false)
  const [query, setQuery] = useState(null)
  const filter = query?.trim().toLowerCase()
  const loading = path && !archive
  const unavailable = !archive?.available && !archive?.live
  const empty = loading
    ? 'Loading session…'
    : archive?.error
      ? 'Couldn’t load session.'
      : unavailable
        ? 'No session was archived for this attempt.'
        : null
  function navigate(event) {
    const current = tabs.indexOf(tab)
    const next = { ArrowRight: (current + 1) % 3, ArrowLeft: (current + 2) % 3, Home: 0, End: 2 }[
      event.key
    ]
    if (next === undefined) return
    event.preventDefault()
    setTab(tabs[next])
    event.currentTarget.children[next].focus()
  }
  return (
    <>
      <div className="session-nav">
        <div role="tablist" aria-label="Session views" onKeyDown={navigate}>
          {tabs.map((name) => (
            <button
              key={name}
              id={`${id}-${name}`}
              role="tab"
              aria-controls={`${id}-panel`}
              aria-selected={tab === name}
              tabIndex={tab === name ? 0 : -1}
              onClick={() => setTab(name)}
            >
              {name[0].toUpperCase() + name.slice(1)}
            </button>
          ))}
        </div>
        <Rex archive={archive} path={path} />
      </div>
      {tab === 'terminal' && (
        <div className="session-meta">
          {query === null ? (
            <span>
              {archive?.live ? 'Live' : 'Read-only'}
              {archive?.cols > 0 && ` · ${archive.cols} × ${archive.rows}`}
            </span>
          ) : (
            <input
              type="search"
              autoFocus
              aria-label="Filter terminal lines"
              placeholder="Filter lines"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          )}
          {archive?.vt && (
            <>
              <button
                aria-label={query === null ? 'Search terminal' : 'Close search'}
                onClick={() => setQuery(query === null ? '' : null)}
              >
                {query === null ? <Search /> : <X />}
              </button>
              <CopyText label="Copy terminal output" getText={() => plainText(archive.vt)} />
            </>
          )}
          {query === null && (
            <button aria-pressed={follow} onClick={() => setFollow(!follow)}>
              <ArrowDownToLine />
              Follow
            </button>
          )}
        </div>
      )}
      {tab === 'changes' && archive?.branch && (
        <div className="session-meta">
          <GitBranch />
          <span>{archive.branch}</span>
          <CopyText label="Copy branch" getText={() => archive.branch} />
        </div>
      )}
      <div
        className="session-panel"
        key={tab}
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-${tab}`}
        tabIndex={0}
      >
        {tab === 'result' && plan && (
          <details className="session-skills">
            <summary>Skills · {plan.items.length}</summary>
            <SkillPlan plan={plan} />
          </details>
        )}
        {tab === 'result' &&
          (step.output ? (
            <Markdown text={step.output} />
          ) : (
            <p role="status">
              {step.status === 'running'
                ? 'Waiting for the result…'
                : 'No result for this attempt.'}
            </p>
          ))}
        {tab === 'terminal' &&
          (archive?.vt && filter ? (
            <pre className="session-logs">
              {plainText(archive.vt)
                .split('\n')
                .filter((line) => line.toLowerCase().includes(filter))
                .join('\n') || 'No matching lines.'}
            </pre>
          ) : archive?.vt ? (
            <Capture
              key={`${archive.cols}-${archive.rows}`}
              vt={archive.vt}
              cols={archive.cols || 100}
              rows={archive.rows || 30}
              follow={follow}
              setFollow={setFollow}
            />
          ) : (
            <p role="status">
              {empty || (archive.live ? 'Waiting for terminal output…' : 'No terminal output.')}
            </p>
          ))}
        {tab === 'changes' &&
          (archive?.diff ? (
            <Diff text={archive.diff} />
          ) : (
            <p role="status">{empty || 'No changes recorded.'}</p>
          ))}
      </div>
    </>
  )
}

export default function Session({ run, nodeId, close, initialTab = 'result' }) {
  const dialog = useRef(null)
  const gesture = useRef(null)
  const id = useId()
  const [full, setFull] = useState(false)
  const [tab, setTab] = useState(initialTab)
  const [selected, select] = useState(null)
  const attempts = new Map()
  for (const event of run.events) {
    if (event.nodeId === nodeId && event.attempts && event.status !== 'pending')
      attempts.set(event.attempts, event)
  }
  const current = run.steps[nodeId]
  if (current.attempts && current.status !== 'pending') attempts.set(current.attempts, current)
  const number = selected ?? current.attempts
  const step = attempts.get(number) || current
  const node = run.graph.nodes.find((node) => node.id === nodeId)
  const label = node.label || nodeId
  const path = number
    ? `/api/runs/${encodeURIComponent(run.id)}/steps/${encodeURIComponent(nodeId)}/${number}`
    : null

  useLayoutEffect(() => {
    const element = dialog.current
    element.showModal()
    element.querySelector('[aria-selected=true]').focus()
    return () => element.close()
  }, [])

  function start(event, resize) {
    if (
      full ||
      event.button !== 0 ||
      !event.isPrimary ||
      event.target.closest('button, select') ||
      matchMedia('(max-width: 640px)').matches
    )
      return
    const { left, top, width, height } = dialog.current.getBoundingClientRect()
    gesture.current = { left, top, width, height, resize, x: event.clientX, y: event.clientY }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  function move(event) {
    const g = gesture.current
    if (!g || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const dx = event.clientX - g.x,
      dy = event.clientY - g.y
    const style = dialog.current.style
    style.setProperty('--left', `${g.left + (g.resize ? 0 : dx)}px`)
    style.setProperty('--top', `${g.top + (g.resize ? 0 : dy)}px`)
    if (g.resize) {
      style.setProperty('--width', `${Math.min(innerWidth - g.left, g.width + dx)}px`)
      style.setProperty('--height', `${Math.min(innerHeight - g.top, g.height + dy)}px`)
    }
  }
  const drag = (resize) => ({
    onPointerDown: (event) => start(event, resize),
    onPointerMove: move,
    onLostPointerCapture: () => {
      gesture.current = null
    },
  })
  return createPortal(
    <dialog
      ref={dialog}
      className="session"
      data-full={full}
      aria-labelledby={`${id}-title`}
      onCancel={close}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        if (event.target !== dialog.current) return
        const r = event.target.getBoundingClientRect()
        if (
          event.clientX < r.left ||
          event.clientX > r.right ||
          event.clientY < r.top ||
          event.clientY > r.bottom
        )
          close()
      }}
    >
      <header {...drag(false)}>
        <h2 id={`${id}-title`} title={label}>
          <span className="session-run">Run #{run.runNumber} · </span>
          {label}
        </h2>
        <i data-status={step.status} />
        <select
          aria-label="Attempt"
          value={number}
          disabled={attempts.size < 2}
          onChange={(event) => select(Number(event.target.value))}
        >
          {[...attempts].reverse().map(([n, entry]) => (
            <option key={n} value={n}>
              {[`Attempt ${n}`, names[attemptRoute(node, entry).harness], entry.status]
                .filter(Boolean)
                .join(' · ')}
            </option>
          ))}
          {!number && <option value={0}>{step.status}</option>}
        </select>
        <button
          aria-label={full ? 'Exit full screen' : 'Full screen'}
          onClick={() => setFull(!full)}
        >
          {full ? <Minimize /> : <Maximize />}
        </button>
        <button aria-label="Close session" onClick={close}>
          <X />
        </button>
      </header>
      <Attempt
        key={path}
        path={path}
        step={step}
        tab={tab}
        setTab={setTab}
        id={id}
        plan={run.skillPlan?.[nodeId]}
      />
      {!full && <div aria-hidden className="session-resize" {...drag(true)} />}
    </dialog>,
    document.body,
  )
}
