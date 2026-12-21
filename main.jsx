import React, { useEffect, useState, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider } from '@xyflow/react'
import {
  PanelLeft,
  Search,
  Plus,
  Workflow,
  Play,
  History,
  Trash2,
  X,
  Save,
  Check,
  List,
  Network,
  ArrowRight,
  ChevronDown,
  Layers2,
  Undo2,
} from 'lucide-react'
import Canvas, { arrange, kindLabel, kinds, Title, Tool } from './Canvas'
import Runs from './Runs'
import Session from './Session'
import ModelPicker, { ModelCatalog } from './ModelPicker'
import Skills from './Skills'
import '@fontsource-variable/inter'
import './style.css'

const uid = () => crypto.randomUUID()
async function request(path = '', body, method = 'POST') {
  const res = await fetch(
    '/api/graphs' + path,
    body
      ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {},
  )
  const data = await res.json()
  if (!res.ok) throw Error(data.error || 'Request failed')
  return data
}
function Inspector({ graph, selected, change, connect, select, add }) {
  const node = graph.nodes.find((n) => n.id === selected)
  const edge = graph.edges.find((e) => e.id === selected)
  if (!node && !edge) return null
  const key = node ? 'nodes' : 'edges'
  const patch = (props) =>
    change({
      [key]: graph[key].map((item) => (item.id === selected ? { ...item, ...props } : item)),
    })
  const name = (id) => graph.nodes.find((n) => n.id === id)?.label
  function remove() {
    change({
      nodes: graph.nodes.filter((n) => n.id !== selected),
      edges: graph.edges.filter((e) => ![e.source, e.target, e.id].includes(selected)),
    })
    select(null)
  }
  return (
    <section className="inspect">
      <header>
        {node ? 'Step' : 'Connection'}
        <Tool title="Close inspector" icon={X} onClick={() => select(null)} />
      </header>
      <div className="fields">
        {edge && (
          <p>
            {name(edge.source)} → {name(edge.target)}
          </p>
        )}
        <label>
          Label
          <input value={(node || edge).label} onChange={(e) => patch({ label: e.target.value })} />
        </label>
        {edge && (
          <label>
            Loop back passes
            <input
              type="number"
              min="1"
              max="20"
              placeholder="Off"
              value={edge.loop ?? ''}
              onChange={(e) => {
                const value = e.target.value
                if (value === '') return patch({ loop: undefined })
                const loop = Number(value)
                if (Number.isInteger(loop) && loop >= 1 && loop <= 20) patch({ loop })
              }}
            />
          </label>
        )}
        {node && (
          <>
            <label>
              Type
              <select
                aria-label="Type"
                value={node.kind}
                onChange={(e) =>
                  patch({
                    kind: e.target.value,
                    ...(['approval', 'note'].includes(e.target.value)
                      ? {
                          model: '',
                          harness: undefined,
                          effort: undefined,
                          backups: undefined,
                          skills: undefined,
                        }
                      : {}),
                  })
                }
              >
                {Object.keys(kinds).map((k) => (
                  <option key={k} value={k}>
                    {kindLabel(k)}
                  </option>
                ))}
              </select>
            </label>
            {!['note', 'approval'].includes(node.kind) && (
              <>
                <ModelPicker node={node} patch={patch} />
                <Skills graph={graph} node={node} patch={patch} />
              </>
            )}
            <label>
              {node.kind === 'note' ? 'Notes' : 'Instructions'}
              <textarea
                rows={5}
                value={node.prompt}
                onChange={(e) => patch({ prompt: e.target.value })}
              />
            </label>
            <label>
              Next step
              <select
                value=""
                onChange={(e) => connect({ source: selected, target: e.target.value })}
              >
                <option value="" disabled>
                  Connect to…
                </option>
                {graph.nodes
                  .filter(
                    (n) =>
                      n !== node &&
                      !graph.edges.some((e) => e.source === selected && e.target === n.id),
                  )
                  .map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.label}
                    </option>
                  ))}
              </select>
            </label>
            {graph.edges
              .filter((e) => [e.source, e.target].includes(selected))
              .map((e) => (
                <button className="relation" key={e.id} onClick={() => select(e.id)}>
                  {e.source === selected ? 'To' : 'From'} ·{' '}
                  {name(e.source === selected ? e.target : e.source)}
                </button>
              ))}
            <button onClick={() => add(node)}>
              <Plus size={16} />
              Add next step
            </button>
          </>
        )}
        <button className="danger" onClick={remove}>
          <Trash2 size={15} />
          Remove {node ? 'step' : 'connection'}
        </button>
      </div>
    </section>
  )
}
function App() {
  const mobile = matchMedia('(max-width:760px)').matches
  const [side, toggle] = useState(!mobile),
    [list, view] = useState(mobile),
    [filter, search] = useState('')
  const [graphs, library] = useState([]),
    [graph, set] = useState(null),
    [past, before] = useState([]),
    [future, after] = useState([])
  const [panel, show] = useState(null),
    [selected, pick] = useState(null),
    [run, onRun] = useState(null),
    [viewer, inspect] = useState(null),
    [versions, history] = useState([])
  const matches = graphs.filter(
    (g) =>
      !g.archived &&
      [g.name, ...g.nodes.map((n) => n.label)]
        .join(' ')
        .toLowerCase()
        .includes(filter.toLowerCase()),
  )
  const [error, warn] = useState(''),
    [busy, lock] = useState(false),
    [modal, dialog] = useState(null),
    [epoch, refresh] = useState(0)
  const finder = useRef()
  const dirty = !!graph && !graphs.includes(graph)
  const current = run?.graph || graph
  function select(id) {
    pick(id)
    show(id ? 'edit' : null)
    onRun(null)
  }
  function open(g) {
    set(g)
    before([])
    after([])
    select(null)
    warn('')
    search('')
    if (mobile) toggle(false)
    localStorage.graph = g.id
    refresh((x) => x + 1)
  }
  useEffect(() => {
    request()
      .then((gs) => {
        library(gs)
        open(
          gs.find((g) => g.id === localStorage.graph && !g.archived) ||
            gs.find((g) => !g.archived) ||
            gs[0],
        )
      })
      .catch((e) => warn(e.message))
  }, [])
  async function archive(g) {
    if (dirty || busy) return
    lock(true)
    try {
      const next = await request('/' + g.id, { ...g, archived: !g.archived }, 'PUT')
      const all = graphs.map((item) => (item.id === g.id ? next : item))
      library(all)
      open(next.archived ? all.find((item) => !item.archived) || next : next)
    } catch (e) {
      warn(e.message)
    } finally {
      lock(false)
    }
  }
  useEffect(() => {
    if (!graph || dirty || busy) return
    const controller = new AbortController()
    const id = setInterval(async () => {
      try {
        const gs = await request()
        if (controller.signal.aborted) return
        const latest = gs.find((g) => g.id === graph.id)
        if (latest && latest.version !== graph.version) {
          library(gs)
          set(latest)
          before([])
          after([])
        } else if (
          gs.some((g) => !graphs.some((old) => old.id === g.id && old.version === g.version))
        )
          library(gs.map((g) => (g.id === graph.id ? graph : g)))
      } catch {}
    }, 4000)
    return () => {
      clearInterval(id)
      controller.abort()
    }
  }, [graph, graphs, dirty, busy])
  function change(p) {
    if (!busy) {
      before([...past.slice(-99), graph])
      after([])
      set({ ...graph, ...p })
    }
  }
  function undo() {
    if (past.length && !busy) {
      const prev = past.at(-1)
      after([...future, graph])
      set(prev)
      before(past.slice(0, -1))
      if (![...prev.nodes, ...prev.edges].some((item) => item.id === selected)) select(null)
    }
  }
  function redo() {
    if (future.length && !busy) {
      before([...past, graph])
      set(future.at(-1))
      after(future.slice(0, -1))
      select(null)
    }
  }
  async function save() {
    if (!dirty) return true
    if (busy) return false
    lock(true)
    try {
      const saved = await request('/' + graph.id, graph, 'PUT')
      library(graphs.map((g) => (g.id === graph.id ? saved : g)))
      set(saved)
      before([])
      after([])
      warn('')
      return true
    } catch (e) {
      warn(e.message)
      return false
    } finally {
      lock(false)
    }
  }
  function add(parent) {
    const node = {
      id: uid(),
      label: 'New step',
      kind: 'agent',
      model: '',
      prompt: '',
      x: parent?.x ?? 0,
      y: parent ? parent.y + 150 : Math.max(-150, ...graph.nodes.map((n) => n.y)) + 150,
    }
    while (graph.nodes.some((n) => Math.abs(n.y - node.y) < 80 && Math.abs(n.x - node.x) < 250))
      node.x += 292
    change({
      nodes: [...graph.nodes, node],
      edges: parent
        ? [...graph.edges, { id: uid(), source: parent.id, target: node.id, label: '' }]
        : graph.edges,
    })
    select(node.id)
    refresh(epoch + 1)
  }
  function connect({ source, target }) {
    if (source !== target && !graph.edges.some((e) => e.source === source && e.target === target))
      change({ edges: [...graph.edges, { source, target, id: uid(), label: '' }] })
  }
  function append(other) {
    const ids = new Map(other.nodes.map((n) => [n.id, uid()]))
    const nodes = [...graph.nodes, ...other.nodes.map((n) => ({ ...n, id: ids.get(n.id) }))]
    const edges = [
      ...graph.edges,
      ...other.edges.map((e) => ({
        ...e,
        id: uid(),
        source: ids.get(e.source),
        target: ids.get(e.target),
      })),
    ]
    const ends = graph.nodes.filter((n) => !graph.edges.some((e) => e.source === n.id))
    const roots = other.nodes.filter((n) => !other.edges.some((e) => e.target === n.id))
    if (edges.length + ends.length * roots.length > 5000 || nodes.length > 1000) {
      warn('Combined graph is too large')
      return
    }
    for (const end of ends)
      for (const root of roots)
        edges.push({ id: uid(), source: end.id, target: ids.get(root.id), label: '' })
    change({ nodes: arrange({ nodes, edges }), edges })
    select(null)
    refresh(epoch + 1)
  }
  useEffect(() => {
    function keys(e) {
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'Escape') {
        if (modal) dialog(null)
        else if (mobile && side) toggle(false)
        else select(null)
      }
      if (!(e.ctrlKey || e.metaKey) || modal) return
      if (e.key === 'k') {
        e.preventDefault()
        toggle(true)
        requestAnimationFrame(() => finder.current?.focus())
      }
      if (e.key === 's') {
        e.preventDefault()
        save()
      }
      if (
        e.key.toLowerCase() === 'z' &&
        !e.target.matches('input,textarea') &&
        !panel?.startsWith('run')
      ) {
        e.preventDefault()
        e.shiftKey ? redo() : undo()
      }
    }
    function unload(e) {
      if (dirty) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    window.addEventListener('keydown', keys)
    window.addEventListener('beforeunload', unload)
    return () => {
      window.removeEventListener('keydown', keys)
      window.removeEventListener('beforeunload', unload)
    }
  })
  async function submit(e) {
    e.preventDefault()
    const name = e.target.elements.title.value.trim()
    const norbMode = e.target.elements.norbMode.checked
    if (!name || busy) return
    if (modal === 'Rename') {
      change({ name, norbMode })
      dialog(null)
      return
    }
    if (dirty && modal !== 'Duplicate' && !(await save())) return
    lock(true)
    try {
      const g = await request('', {
        name,
        norbMode,
        nodes: modal === 'Duplicate' ? graph.nodes : [],
        edges: modal === 'Duplicate' ? graph.edges : [],
      })
      library((gs) => [g, ...gs])
      open(g)
      dialog(null)
    } catch (e) {
      warn(e.message)
    } finally {
      lock(false)
    }
  }
  if (!graph) return <p>{error || 'Opening graphs…'}</p>
  const running = panel?.startsWith('run')
  async function openRuns(next) {
    if (next === 'run-new' && !(await save())) return
    pick(null)
    onRun(null)
    show(next)
  }
  function openStep(id, tab) {
    if (!running) return select(id)
    if (!id || !run?.steps[id]?.attempts) return
    inspect({
      nodeId: id,
      initialTab: tab || (run.steps[id].status === 'running' ? 'terminal' : 'result'),
    })
  }
  return (
    <>
      {side && (
        <>
          <div className="shade" onClick={() => toggle(false)} />
          <aside>
            <div className="brand">
              <Layers2 size={21} />
              nstack <span>graphs</span>
              <Tool title="Collapse sidebar" icon={PanelLeft} onClick={() => toggle(false)} />
            </div>
            <div className="find">
              <Search size={16} />
              <input
                ref={finder}
                value={filter}
                placeholder="Search graphs"
                aria-label="Search graphs"
                onChange={(e) => search(e.target.value)}
              />
              <kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
            </div>
            <button className="new" onClick={() => dialog('New graph')}>
              <Plus size={18} /> New graph
            </button>
            <div className="group">Graphs</div>
            {matches.map((g) => (
              <button
                key={g.id}
                className={'row ' + (g.id === graph.id ? 'active' : '')}
                onClick={async () => {
                  if (g.id === graph.id) {
                    if (mobile) toggle(false)
                    return
                  }
                  if (await save()) open(g)
                }}
              >
                <Workflow size={16} />
                <span>{g.name}</span>
              </button>
            ))}
            {!matches.length && <p className="group">No matching graphs</p>}
            {graphs.some((g) => g.archived) && (
              <details>
                <summary>Archived</summary>
                {graphs
                  .filter((g) => g.archived)
                  .map((g) => (
                    <button
                      className="row"
                      disabled={dirty || busy}
                      key={g.id}
                      onClick={() => archive(g)}
                    >
                      Restore {g.name}
                    </button>
                  ))}
              </details>
            )}
            <div className="foot">
              <button
                onClick={async () => {
                  try {
                    history(await request('/' + graph.id + '/history'))
                    select(null)
                    show('history')
                    if (mobile) toggle(false)
                  } catch (e) {
                    warn(e.message)
                  }
                }}
              >
                <History size={16} />
                Version history
              </button>
            </div>
          </aside>
        </>
      )}
      <main>
        <div className="bar">
          {!side && <Tool title="Open sidebar" icon={PanelLeft} onClick={() => toggle(true)} />}
          <button className="name" title="Rename graph" onClick={() => dialog('Rename')}>
            <span title={graph.name}>{graph.name}</span>
            <ChevronDown size={14} />
          </button>
          <span className="version">v{current.version}</span>
          <div className="space" />
          <Tool
            title={list ? 'Show canvas' : 'Show list'}
            icon={list ? Network : List}
            onClick={() => view(!list)}
          />
          {dirty && list && (
            <Tool title="Undo change" icon={Undo2} disabled={!past.length} onClick={undo} />
          )}
          <button className="save" aria-label="Save graph" disabled={!dirty || busy} onClick={save}>
            {dirty ? <Save size={16} /> : <Check size={16} />}
            <span>{dirty ? 'Save' : 'Saved'}</span>
          </button>
          <button
            className="run-history"
            aria-label="Runs"
            aria-expanded={panel === 'runs'}
            disabled={busy}
            onClick={() => openRuns('runs')}
          >
            <History size={16} />
            <span>Runs</span>
          </button>
          <button
            className="play"
            aria-label="Start a run"
            title="Start a run"
            aria-expanded={panel === 'run-new'}
            disabled={busy || !graph.nodes.length || graph.archived}
            onClick={() => openRuns('run-new')}
          >
            <Play size={14} fill="currentColor" />
            <span>Start a run</span>
          </button>
        </div>
        <div className="work">
          <div className="stage">
            <div className="sub">
              <span>
                {current.nodes.length} step{current.nodes.length === 1 ? '' : 's'} ·{' '}
                {current.edges.length} connection{current.edges.length === 1 ? '' : 's'}
              </span>
              {!running && (
                <>
                  <div className="space" />
                  <Tool
                    title="Append workflow"
                    icon={Layers2}
                    onClick={() => {
                      select(null)
                      show('append')
                    }}
                  />
                  <button onClick={() => add()}>
                    <Plus size={16} />
                    Add step
                  </button>
                </>
              )}
            </div>
            {list ? (
              <div className="outline">
                {current.nodes.map((n) => (
                  <div key={n.id}>
                    <button
                      disabled={running && !run?.steps[n.id]?.attempts}
                      className={'entry ' + (selected === n.id ? 'active' : '')}
                      onClick={() => openStep(n.id)}
                    >
                      <Title node={n} step={run?.steps[n.id]} />
                    </button>
                    {current.edges
                      .filter((e) => e.source === n.id)
                      .map((e) => (
                        <button
                          className="link"
                          key={e.id}
                          disabled={running}
                          onClick={() => select(e.id)}
                        >
                          <ArrowRight size={14} />
                          {e.label ? e.label + ' · ' : ''}
                          {current.nodes.find((n) => n.id === e.target)?.label}
                        </button>
                      ))}
                  </div>
                ))}
              </div>
            ) : (
              <ReactFlowProvider key={epoch + '-' + current.version}>
                <Canvas
                  graph={current}
                  run={run}
                  change={running ? null : change}
                  connect={connect}
                  selected={selected}
                  select={openStep}
                  undo={!running && past.length ? undo : null}
                  redo={!running && future.length ? redo : null}
                />
              </ReactFlowProvider>
            )}
            {!current.nodes.length && !running && (
              <button className="empty" onClick={() => add()}>
                <Plus size={18} />
                Add your first step
              </button>
            )}
          </div>
          {viewer && run && <Session {...viewer} run={run} close={() => inspect(null)} />}
          {panel && (
            <div className="drawer" key={running ? 'runs' : selected || panel}>
              {panel === 'append' && (
                <section className="inspect">
                  <header>
                    Append workflow
                    <Tool title="Close" icon={X} onClick={() => select(null)} />
                  </header>
                  <div className="fields">
                    <span>
                      Copy steps after the last steps of this graph. The original stays independent.
                    </span>
                    {graphs
                      .filter((g) => g.id !== graph.id && g.nodes.length)
                      .map((g) => (
                        <button key={g.id} onClick={() => append(g)}>
                          {g.name} · {g.nodes.length}
                        </button>
                      ))}
                  </div>
                </section>
              )}
              {running ? (
                <Runs
                  graph={graph}
                  onRun={onRun}
                  openStep={openStep}
                  close={() => select(null)}
                  creating={panel === 'run-new'}
                  id={panel.startsWith('run:') ? panel.slice(4) : null}
                  setId={(id) => show(id ? `run:${id}` : 'runs')}
                />
              ) : panel === 'history' ? (
                <section className="inspect">
                  <header>
                    Version history
                    <Tool title="Close history" icon={X} onClick={() => select(null)} />
                  </header>
                  <div className="fields">
                    Restore as a draft, then save to create a new version.
                    {versions.map((v) => (
                      <button
                        key={v.version}
                        disabled={v.version === graph.version}
                        className="row"
                        onClick={() => {
                          change({
                            nodes: v.nodes,
                            edges: v.edges,
                            name: v.name,
                            norbMode: !!v.norbMode,
                          })
                          select(null)
                          refresh(epoch + 1)
                        }}
                      >
                        {v.version === graph.version ? 'Current' : 'Restore'} v{v.version} ·{' '}
                        {v.name} · {v.nodes.length} {v.nodes.length === 1 ? 'step' : 'steps'}
                      </button>
                    ))}
                  </div>
                </section>
              ) : (
                <Inspector {...{ graph, selected, change, connect, select, add }} />
              )}
            </div>
          )}
        </div>
      </main>
      {modal && (
        <dialog
          ref={(el) => {
            if (el && !el.open) el.showModal()
          }}
          onCancel={() => dialog(null)}
        >
          <form onSubmit={submit}>
            <header>
              {modal}
              <Tool title="Close" icon={X} onClick={() => dialog(null)} />
            </header>
            <input
              autoFocus
              required
              aria-label="Graph name"
              placeholder="Graph name"
              name="title"
              defaultValue={
                modal === 'Rename' ? graph.name : modal === 'Duplicate' ? graph.name + ' copy' : ''
              }
            />
            <label className="norb-default">
              <input
                type="checkbox"
                name="norbMode"
                defaultChecked={modal === 'New graph' || !!graph.norbMode}
                aria-label="NORB mode"
              />
              <span>
                NORB mode
                <small>Automatically select skills for each step unless you override it.</small>
              </span>
            </label>
            {error && <p>{error}</p>}
            <button disabled={busy} className="play">
              {modal === 'Rename' ? 'Rename' : 'Create graph'}
            </button>
            {modal === 'Rename' && (
              <button
                type="button"
                disabled={dirty || busy}
                onClick={() => {
                  dialog(null)
                  archive(graph)
                }}
              >
                {graph.archived
                  ? 'Restore graph'
                  : dirty
                    ? 'Save before archiving'
                    : 'Archive graph'}
              </button>
            )}
          </form>
        </dialog>
      )}
      {error && (
        <div className="error">
          {error.startsWith('Graph changed') ? 'Graph changed. Save a copy or refresh.' : error}
          {dirty && error.startsWith('Graph changed') && (
            <button
              onClick={() => {
                warn('')
                dialog('Duplicate')
              }}
            >
              Save a copy
            </button>
          )}
          <Tool title="Dismiss" icon={X} onClick={() => warn('')} />
        </div>
      )}
    </>
  )
}
createRoot(document.getElementById('root')).render(
  <ModelCatalog>
    <App />
  </ModelCatalog>,
)
