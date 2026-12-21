import React, { createContext, useContext, useEffect, useId, useState } from 'react'
import { ArrowUp, Plus, X } from 'lucide-react'
import claude from '@lobehub/icons-static-svg/icons/claudecode-color.svg'
import codex from '@lobehub/icons-static-svg/icons/codex-color.svg'
import opencode from '@lobehub/icons-static-svg/icons/opencode.svg'
import agy from '@lobehub/icons-static-svg/icons/antigravity-color.svg'
import grokbot from '@lobehub/icons-static-svg/icons/grokbot.svg'
import { external, grokBot } from './harness.mjs'

const icons = { claude, codex, opencode, agy, grokbot }
export const names = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  agy: 'Antigravity',
  grokbot: grokBot.model,
}
const Catalog = createContext(null)

export function ModelCatalog({ children }) {
  const info = useCatalog('/api/models')
  return <Catalog.Provider value={info}>{children}</Catalog.Provider>
}

export function useSelection(node) {
  const aliases = useContext(Catalog).data?.aliases
  return !node.harness && aliases && Object.hasOwn(aliases, node.model) ? aliases[node.model] : node
}

function initialRoute(harness) {
  return harness === grokBot.harness
    ? { ...grokBot, effort: undefined }
    : { harness, model: '', effort: undefined }
}

export function HarnessIcon({ id }) {
  return <img className={`harness-icon ${id}`} alt="" src={icons[id]} />
}

export function useCatalog(path) {
  const [result, setResult] = useState(null)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    fetch(path, { signal: controller.signal })
      .then(async (response) => {
        const data = await response.json()
        if (!response.ok) throw Error(data.error)
        if (!controller.signal.aborted) setResult({ path, data })
      })
      .catch((error) => {
        if (!controller.signal.aborted) setResult({ path, error: error.message })
      })
    return () => controller.abort()
  }, [path, retry])
  const { data, error } = result?.path === path ? result : {}
  return {
    data,
    alert: error && (
      <div className="model-warning" role="alert">
        {error}{' '}
        <button
          type="button"
          onClick={() => {
            setResult(null)
            refresh(retry + 1)
          }}
        >
          Retry
        </button>
      </div>
    ),
  }
}

function Choices({ selection, patch, children }) {
  const { harness, model, effort } = selection
  const { data, alert } = useCatalog(`/api/models/${harness}`)
  const models = data?.models ?? []
  const selected =
    model === undefined ? models.find((m) => m.default) : models.find((m) => m.id === model)
  const efforts = selected?.efforts ?? []
  const required = harness === 'agy' && efforts.length > 0
  const stale = model && !selected && data
  const options = (items) =>
    items.map((m) => (
      <option key={m.id} value={m.id}>
        {m.name}
      </option>
    ))
  function choose(id) {
    const levels = models.find((m) => m.id === id).efforts
    const initial =
      harness === 'agy' ? (levels.includes('medium') ? 'medium' : levels[0]) : undefined
    patch({ harness, model: id, effort: levels.includes(effort) ? effort : initial })
  }
  return (
    <>
      <label>
        Model
        <select
          aria-label="Model"
          value={selected?.id ?? ''}
          disabled={!data}
          onChange={(e) => choose(e.target.value)}
        >
          {!selected && (
            <option value="" disabled>
              {alert
                ? 'Unavailable'
                : !data
                  ? 'Loading models…'
                  : stale
                    ? `${model} · unavailable`
                    : 'Choose model…'}
            </option>
          )}
          {harness === 'opencode'
            ? Object.entries(Object.groupBy(models, (m) => m.group)).map(([group, items]) => (
                <optgroup key={group} label={group}>
                  {options(items)}
                </optgroup>
              ))
            : options(models)}
        </select>
      </label>
      <label>
        Effort
        <select
          aria-label="Effort"
          value={effort ?? ''}
          disabled={!efforts.length}
          onChange={(e) =>
            patch({ harness, model: selected.id, effort: e.target.value || undefined })
          }
        >
          {!required && (
            <option value="">{selected && !efforts.length ? 'Not adjustable' : 'Default'}</option>
          )}
          {effort && !efforts.includes(effort) && (
            <option disabled value={effort}>
              {effort} · unavailable
            </option>
          )}
          {efforts.map((level) => (
            <option key={level} value={level}>
              {level === 'xhigh' ? 'Extra high' : level[0].toUpperCase() + level.slice(1)}
            </option>
          ))}
        </select>
      </label>
      {alert}
      {data?.warning && (
        <small className="model-warning" role="status">
          {data.warning}
        </small>
      )}
      {children?.({ harness, model: model ?? selected?.id, effort })}
    </>
  )
}

function HandoffInfo() {
  return (
    <small className="handoff-info">
      External browser step. When it’s ready, copy the handoff from Runs to Grok Bot. The step waits
      for evidence via MCP or here.
    </small>
  )
}

function Harness({ id, enabled, patch, children, last = true }) {
  const group = useId()
  return (
    <fieldset className="harness">
      <legend>Harness</legend>
      {Object.entries(names).map(
        ([key, name]) =>
          (last || key !== grokBot.harness) && (
            <label key={key} title={enabled.includes(key) ? name : 'Not enabled on this runner'}>
              <input
                type="radio"
                name={group}
                value={key}
                checked={id === key}
                disabled={!enabled.includes(key)}
                onChange={() => patch(initialRoute(key))}
              />
              <HarnessIcon id={key} />
              {name}
              {key === grokBot.harness && <small aria-hidden="true">External</small>}
            </label>
          ),
      )}
      {children}
    </fieldset>
  )
}

function Backups({ primary, backups = [], enabled, patch }) {
  const [expanded, expand] = useState(() => backups.findIndex((b) => !b.model))
  const save = (items) => patch({ ...primary, backups: items.length ? items : undefined })
  const spare = enabled.find(
    (id) => id !== primary.harness && !backups.some((b) => b.harness === id),
  )
  function move(i) {
    const items = [...backups]
    items.splice(i - 1, 0, ...items.splice(i, 1))
    expand(i - 1)
    save(items)
  }
  function remove(i) {
    expand(expanded === i ? -1 : expanded > i ? expanded - 1 : expanded)
    save(backups.filter((_, j) => j !== i))
  }
  if (!backups.length && (!primary.model || !spare)) return null
  return (
    <div className="backups">
      {backups.length > 0 && <small>Try in order if a harness is unavailable or times out.</small>}
      {backups.map((route, i) => {
        const update = (next) => save(backups.map((b, j) => (i === j ? next : b)))
        const open = i === expanded
        const label = `Backup ${i + 1}`
        return (
          <section key={i} aria-label={label} className="backup">
            <div className="backup-head">
              <button
                className="backup-toggle"
                aria-label={label}
                aria-expanded={open}
                onClick={() => expand(open ? -1 : i)}
              >
                <HarnessIcon id={route.harness} />
                <span>
                  {label} · {names[route.harness]}
                  <small title={route.model}>
                    {[route.model.split('/').at(-1) || 'Choose model…', route.effort]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </span>
              </button>
              {i > 0 && !external(route) && (
                <button aria-label={`Move backup ${i + 1} up`} onClick={() => move(i)}>
                  <ArrowUp size={15} />
                </button>
              )}
              <button aria-label={`Remove backup ${i + 1}`} onClick={() => remove(i)}>
                <X size={16} />
              </button>
            </div>
            {open && (
              <>
                <Harness
                  enabled={enabled}
                  id={route.harness}
                  patch={update}
                  last={i === backups.length - 1}
                />
                {external(route) ? (
                  <HandoffInfo />
                ) : (
                  <Choices key={route.harness} selection={route} patch={update} />
                )}
              </>
            )}
          </section>
        )
      })}
      {spare &&
        backups.length < 3 &&
        primary.model &&
        backups.every((b) => b.model && !external(b)) && (
          <button
            className="add-backup"
            onClick={() => {
              expand(backups.length)
              save([...backups, initialRoute(spare)])
            }}
          >
            <Plus size={15} /> Add backup
          </button>
        )}
    </div>
  )
}

export default function ModelPicker({ node, patch }) {
  const { data, alert } = useContext(Catalog)
  const selection = useSelection(node)
  if (!data) return alert || <small role="status">Loading harnesses…</small>
  const { aliases, workers, enabled } = data
  const id = selection.harness
  const other = workers.filter((name) => !Object.hasOwn(aliases, name))
  const reset = (model = '') =>
    patch({ harness: undefined, model, effort: undefined, backups: undefined })
  return (
    <>
      <Harness
        id={id}
        enabled={enabled}
        patch={(route) => patch(external(route) ? { ...route, backups: undefined } : route)}
      >
        <button type="button" className="manual" aria-pressed={!id} onClick={() => reset()}>
          {other.length ? 'Other workers / manual' : 'Manual'}
        </button>
      </Harness>
      {external(selection) ? (
        <HandoffInfo />
      ) : id ? (
        <Choices key={id} selection={selection} patch={patch}>
          {(primary) => (
            <Backups primary={primary} backups={node.backups} enabled={enabled} patch={patch} />
          )}
        </Choices>
      ) : other.length || node.model ? (
        <label>
          Worker
          <select aria-label="Worker" value={node.model} onChange={(e) => reset(e.target.value)}>
            <option value="">Manual</option>
            {node.model && !other.includes(node.model) && (
              <option value={node.model}>{node.model} · manual</option>
            )}
            {other.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
      ) : null}
    </>
  )
}
