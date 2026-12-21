import React, { useEffect, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Copy, Ellipsis, Pencil, Trash2, Workflow } from 'lucide-react'

export default function GraphRow({ graph, active, busy, open, manage }) {
  const menu = useRef()
  const trigger = useRef()
  const [expanded, expand] = useState(false)
  const { name, archived, trashed } = graph
  const Icon = trashed ? Trash2 : archived ? Archive : Workflow

  function show(e) {
    e.preventDefault()
    if (busy) return
    const popup = menu.current
    trigger.current = e.currentTarget
    const rect = trigger.current.getBoundingClientRect()
    const pointer = e.type === 'contextmenu' && (e.clientX || e.clientY)
    popup.showPopover()
    const x = pointer ? e.clientX : rect.right - popup.offsetWidth
    const y = pointer ? e.clientY : rect.bottom + 3
    popup.style.left = `${Math.max(6, Math.min(x, innerWidth - popup.offsetWidth - 6))}px`
    popup.style.top = `${Math.max(6, Math.min(y, innerHeight - popup.offsetHeight - 6))}px`
    popup.querySelector('button').focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!expanded) return
    const dismiss = (e) => {
      if (e.target !== menu.current) menu.current?.hidePopover()
    }
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', dismiss, true)
    return () => {
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', dismiss, true)
    }
  }, [expanded])

  function close() {
    menu.current.hidePopover()
    trigger.current.focus({ preventScroll: true })
  }
  function navigate(e) {
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
      return
    }
    const items = [...menu.current.querySelectorAll('button')]
    const i = items.indexOf(document.activeElement)
    const index = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key]
    if (index === undefined) return
    e.preventDefault()
    items[(index + items.length) % items.length].focus()
  }
  function item(label, Glyph, className) {
    return (
      <button
        role="menuitem"
        className={className}
        tabIndex={-1}
        onClick={() => {
          close()
          manage(graph, label)
        }}
      >
        <Glyph size={15} />
        {label}
      </button>
    )
  }
  return (
    <div className="graph-row">
      <button
        className={'row' + (active ? ' active' : '')}
        aria-current={active || undefined}
        aria-haspopup="menu"
        disabled={busy}
        onClick={archived ? show : () => open(graph)}
        onDoubleClick={show}
        onContextMenu={show}
        onKeyDown={(e) => {
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) show(e)
        }}
      >
        <Icon size={16} />
        <span title={name}>{name}</span>
      </button>
      <button
        className="graph-more"
        aria-label={`Manage ${name}`}
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={busy}
        onClick={show}
        onContextMenu={show}
      >
        <Ellipsis size={17} />
      </button>
      <div
        ref={menu}
        popover="auto"
        role="menu"
        aria-label={name}
        className="graph-menu"
        onToggle={(e) => expand(e.newState === 'open')}
        onKeyDown={navigate}
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget))
            e.currentTarget.hidePopover()
        }}
      >
        <div title={name}>{name}</div>
        {archived ? item('Restore', ArchiveRestore) : item('Rename', Pencil)}
        {item('Duplicate', Copy)}
        {!archived && item('Archive', Archive)}
        {!trashed && item('Move to Trash', Trash2, 'danger')}
      </div>
    </div>
  )
}
