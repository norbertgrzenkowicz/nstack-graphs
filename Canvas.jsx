import React, { useEffect, useState } from 'react'
import {
  ReactFlow,
  Background,
  Handle,
  Position,
  applyNodeChanges,
  useReactFlow,
  useViewport,
  MarkerType,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import {
  Scan,
  Minus,
  Plus,
  GitFork,
  ShieldCheck,
  FlaskConical,
  FileText,
  SquareTerminal,
  LayoutPanelTop,
  Undo2,
  Redo2,
} from 'lucide-react'
import dagre from '@dagrejs/dagre'
import { HarnessIcon, useSelection } from './ModelPicker'
import { attemptRoute } from './harness.mjs'

export const kinds = {
  agent: SquareTerminal,
  review: GitFork,
  test: FlaskConical,
  approval: ShieldCheck,
  note: FileText,
}
export const kindLabel = (kind) => (kind === 'approval' ? 'Human approval' : kind)
export function Title({ node, step }) {
  const Icon = kinds[node.kind]
  const route = useSelection(attemptRoute(node, step ?? {}))
  return (
    <>
      <span className={'glyph ' + node.kind}>
        <Icon size={19} />
      </span>
      <span className="caption" title={node.label}>
        {node.label || 'Untitled step'}
        <small title={[route.harness, route.model, route.effort].filter(Boolean).join(' · ')}>
          {route.harness && <HarnessIcon id={route.harness} />}
          {step?.status ||
            (node.harness
              ? [node.model.split('/').at(-1) || 'Choose model', node.effort]
                  .filter(Boolean)
                  .join(' · ')
              : [kindLabel(node.kind), node.model].filter(Boolean).join(' · '))}
        </small>
      </span>
    </>
  )
}
function Step({ data }) {
  return (
    <div className={'step ' + (data.step?.status || '')}>
      <Handle type="target" position={Position.Top} />
      <Title {...data} />
      <Handle type="source" position={Position.Bottom} />
    </div>
  )
}
const nodeTypes = { step: Step }
const fit = { padding: 0.32, maxZoom: 1.15 }
function readingView() {
  return matchMedia('(max-width:760px)').matches ? { ...fit, minZoom: 0.95 } : fit
}
export function arrange(graph) {
  const layout = new dagre.graphlib.Graph()
    .setGraph({ nodesep: 70, ranksep: 96 })
    .setDefaultEdgeLabel(() => ({}))
  graph.nodes.forEach((n) => layout.setNode(n.id, { width: 238, height: 76 }))
  graph.edges
    .filter((e) => !e.loop)
    .forEach((e) =>
      layout.setEdge(e.source, e.target, e.label ? { width: 160, height: 26 } : {}),
    )
  dagre.layout(layout)
  return graph.nodes.map((n) => ({
    ...n,
    x: layout.node(n.id).x - 119,
    y: layout.node(n.id).y - 38,
  }))
}
export function Tool({ icon: Icon, title, ...props }) {
  return (
    <button type="button" className="tool" title={title} aria-label={title} {...props}>
      <Icon size={17} />
    </button>
  )
}
function Tools({ layout, undo, redo }) {
  const { zoomIn, zoomOut, fitView } = useReactFlow()
  const { zoom } = useViewport()
  return (
    <div className="tools nodrag nopan">
      <Tool title="Undo" icon={Undo2} disabled={!undo} onClick={undo} />
      <Tool title="Redo" icon={Redo2} disabled={!redo} onClick={redo} />
      <i />
      <Tool
        title="Auto layout"
        icon={LayoutPanelTop}
        disabled={!layout}
        onClick={() => {
          layout()
          requestAnimationFrame(() => fitView(readingView()))
        }}
      />
      <Tool title="Fit graph" icon={Scan} onClick={() => fitView(fit)} />
      <i />
      <Tool title="Zoom out" icon={Minus} onClick={() => zoomOut()} />
      <button onClick={() => fitView(fit)}>{Math.round(zoom * 100)}%</button>
      <Tool title="Zoom in" icon={Plus} onClick={() => zoomIn()} />
    </div>
  )
}
export default function Canvas({ graph, run, select, selected, change, connect, undo, redo }) {
  const [nodes, set] = useState([])
  const [flow, init] = useState()
  useEffect(
    () =>
      set(
        graph.nodes.map((node) => ({
          id: node.id,
          type: 'step',
          position: { x: node.x, y: node.y },
          data: { node, step: run?.steps[node.id] },
          selected: selected === node.id,
        })),
      ),
    [graph, run, selected],
  )
  useEffect(() => {
    if (!flow) return
    const observer = new ResizeObserver(() => flow.fitView(readingView()))
    observer.observe(document.querySelector('.canvas'))
    return () => observer.disconnect()
  }, [flow])
  const edges = graph.edges.map((e) => {
    const loop = e.loop ? `max ${e.loop} rounds` : ''
    const label = e.label ? (loop ? `${e.label} · ${loop}` : e.label) : loop
    return {
      ...e,
      selected: e.id === selected,
      animated: run?.steps[e.source]?.status === 'running',
      ...(e.loop ? { style: { strokeDasharray: '7 5' } } : {}),
      markerEnd: { type: MarkerType.ArrowClosed, color: '#83848e' },
      label: label.length > 22 ? label.slice(0, 21) + '…' : label,
      ariaLabel: label || 'Connection',
      zIndex: label ? 2 : 0,
      labelBgStyle: { fill: '#25252c', stroke: '#494953' },
      labelStyle: { fill: '#f5f5fa', fontSize: 13 },
    }
  })
  return (
    <div className="canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onInit={init}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={readingView()}
        attributionPosition="top-right"
        minZoom={0.05}
        colorMode="dark"
        deleteKeyCode={null}
        onNodesChange={(changes) => set((ns) => applyNodeChanges(changes, ns))}
        nodesDraggable={!!change}
        nodesConnectable={!!change}
        multiSelectionKeyCode={null}
        onNodeDragStop={(_, m) =>
          change?.({ nodes: graph.nodes.map((n) => (n.id === m.id ? { ...n, ...m.position } : n)) })
        }
        onNodeClick={(_, n) => select(n.id)}
        onEdgeClick={(_, e) => select(e.id)}
        onPaneClick={() => select(null)}
        onConnect={connect}
      >
        <Background gap={22} size={1} color="#343438" />
      </ReactFlow>
      <Tools
        layout={change ? () => change({ nodes: arrange(graph) }) : null}
        undo={undo}
        redo={redo}
      />
    </div>
  )
}
