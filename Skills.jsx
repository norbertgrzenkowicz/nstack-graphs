import React, { useEffect, useState } from 'react'
import { Pin, X } from 'lucide-react'
import { useCatalog } from './ModelPicker'

function usePreview(input) {
  const body = input && JSON.stringify(input)
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!body) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/api/skills/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: controller.signal,
        })
        const data = await response.json()
        if (!response.ok) throw Error(data.error)
        if (!controller.signal.aborted) setResult({ body, data })
      } catch (error) {
        if (!controller.signal.aborted) setResult({ body, error: error.message })
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [body])
  return result?.body === body ? result : {}
}

export function SkillPlan({ plan, automatic = false }) {
  if (!plan) return null
  return (
    <div className="skill-plan">
      {plan.warning && <span className="model-warning">{plan.warning}</span>}
      {!plan.items.length && !plan.warning && <span>No matching skills.</span>}
      {plan.items.map(({ id, reason }) =>
        automatic && reason === 'Pinned' ? null : (
          <div key={id}>
            <span>{id}</span> {reason}
          </div>
        ),
      )}
    </div>
  )
}

export function RunSkills({ graph, task, project }) {
  const [open, setOpen] = useState(false)
  const { data, error } = usePreview(open && { id: graph.id, task, project: project || undefined })
  if (
    !graph.nodes.some(
      (n) =>
        !['approval', 'note'].includes(n.kind) &&
        (n.skills ? n.skills.mode !== 'off' : graph.norbMode),
    )
  )
    return null
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Preview skills</summary>
      {error ? (
        <span className="model-warning">{error}</span>
      ) : !data ? (
        <small>Checking skills…</small>
      ) : !Object.keys(data).length ? (
        <small>No routed steps.</small>
      ) : (
        graph.nodes.map(
          (n) =>
            data[n.id] && (
              <div className="skill-step" key={n.id}>
                {n.label}
                <SkillPlan plan={data[n.id]} />
              </div>
            ),
        )
      )}
    </details>
  )
}

export default function Skills({ graph, node, patch }) {
  const [search, filter] = useState('')
  const [adding, show] = useState(false)
  const inherited = graph.norbMode ? 'auto' : 'off'
  const { mode, pins = [] } = node.skills ?? { mode: inherited }
  const builtin = node.kind === 'test' && /^(?:nonempty$|contains:|$)/.test(node.prompt.trim())
  const active = !builtin && mode !== 'off'
  const { data, alert } = useCatalog(active && adding ? '/api/skills' : null)
  const preview = usePreview(
    active && { draft: { name: graph.name, norbMode: !!graph.norbMode, nodes: [node], edges: [] } },
  )
  function update(next, ids) {
    patch({
      skills:
        next === inherited && !ids.length
          ? undefined
          : { mode: next, ...(ids.length ? { pins: ids } : {}) },
    })
    filter('')
    show(false)
  }
  if (builtin) return <small>Built-in checks run without skills.</small>
  const term = search.toLowerCase().trim()
  const choices = data?.items.filter(
    ({ id, description }) =>
      !pins.includes(id) && `${id} ${description}`.toLowerCase().includes(term),
  )
  if (term) choices?.sort((a, b) => Number(b.id.includes(term)) - Number(a.id.includes(term)))
  return (
    <section className="skills" aria-label="Skills">
      <label>
        Skills
        <select
          aria-label="Skills"
          value={mode}
          onChange={(event) => update(event.target.value, event.target.value === 'off' ? [] : pins)}
        >
          <option value="auto">Auto · NORB mode</option>
          <option value="pinned">Pinned only</option>
          <option value="off">Off</option>
        </select>
      </label>
      {active && (
        <>
          {mode === 'auto' && (
            <small>
              Matches this step now. The task and project refine the selection at run time.
            </small>
          )}
          {pins.map((id) => (
            <button
              key={id}
              className="skill-pin"
              aria-label={`Unpin ${id}`}
              onClick={() =>
                update(
                  mode,
                  pins.filter((pin) => pin !== id),
                )
              }
            >
              <Pin size={14} />
              {id}
              <X size={15} />
            </button>
          ))}
          {preview.error && (
            <small className="model-warning" role="alert">
              {preview.error}
            </small>
          )}
          {mode === 'auto' && <SkillPlan automatic plan={preview.data?.[node.id]} />}
          {pins.length < 8 && (
            <button className="skill-add" aria-expanded={adding} onClick={() => show(!adding)}>
              <Pin size={14} />
              {adding ? 'Close skill picker' : 'Pin skill'}
            </button>
          )}
          {adding && (
            <div className="skill-search">
              <input
                type="search"
                autoFocus
                aria-label="Search skills"
                placeholder="Search skills and playbooks"
                value={search}
                onChange={(event) => filter(event.target.value)}
              />
              {alert ||
                (!choices ? (
                  <small>Loading skills…</small>
                ) : !choices.length ? (
                  <small>No skills found.</small>
                ) : (
                  <div className="skill-options" key={search}>
                    {choices.map(({ id, description }) => (
                      <button
                        key={id}
                        aria-label={`Pin ${id}`}
                        onClick={() => update(mode, [...pins, id])}
                      >
                        {id}
                        <small>{description}</small>
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          )}
        </>
      )}
      {node.skills && (
        <button className="skill-add" onClick={() => patch({ skills: undefined })}>
          Use workflow default · {inherited === 'auto' ? 'Auto' : 'Off'}
        </button>
      )}
    </section>
  )
}
