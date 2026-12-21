export const grokBot = { harness: 'grokbot', model: 'Grok Bot' }

export function attemptRoute(node, step) {
  return step.backup ? node.backups[step.backup - 1] : node
}

export function external(route) {
  return route.harness === grokBot.harness
}

export function replay(run, count = run.events.length) {
  const steps = Object.fromEntries(
    run.graph.nodes.map(({ id }) => [id, { status: 'pending', attempts: 0, output: '' }]),
  )
  const events = run.events.slice(0, count)
  let status = 'running'
  for (const { nodeId, at, ...step } of events) {
    if (nodeId === null) status = step.status
    else steps[nodeId] = step
  }
  return { ...run, steps, events, status, updatedAt: events.at(-1)?.at ?? run.createdAt }
}

export function appendGraph(graph, other, uid) {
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
  const ends = graph.nodes.filter((n) => !graph.edges.some((e) => !e.loop && e.source === n.id))
  const roots = other.nodes.filter((n) => !other.edges.some((e) => !e.loop && e.target === n.id))
  if (edges.length + ends.length * roots.length > 5000 || nodes.length > 1000) return null
  for (const end of ends)
    for (const root of roots)
      edges.push({ id: uid(), source: end.id, target: ids.get(root.id), label: '' })
  return { nodes, edges }
}
