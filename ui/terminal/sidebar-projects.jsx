import { terminalApi } from './api.js'
import { TERMINAL_PANEL_ID } from './panel.jsx'

const GROUP_ATTR = 'data-narwal-terminal-group'
const SVG_NS = 'http://www.w3.org/2000/svg'

function isUngroupedRowKey(key) {
  return key === '' || key === 'ungrouped' || key === '__ungrouped__'
}

function matchesWorkspace(terminal, rowKey) {
  if (isUngroupedRowKey(rowKey)) return !terminal.workspaceId
  return terminal.workspaceId === rowKey
}

function createTerminalSvg() {
  const wrap = document.createElement('span')
  wrap.className = 'nrt-term-icon'
  if (typeof document.createElementNS !== 'function') {
    wrap.textContent = '>_'
    return wrap
  }
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.4')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const rect = document.createElementNS(SVG_NS, 'rect')
  rect.setAttribute('x', '1.75')
  rect.setAttribute('y', '2.75')
  rect.setAttribute('width', '12.5')
  rect.setAttribute('height', '10.5')
  rect.setAttribute('rx', '2.25')
  const chev = document.createElementNS(SVG_NS, 'path')
  chev.setAttribute('d', 'M4.75 6.25L6.75 8L4.75 9.75')
  const line = document.createElementNS(SVG_NS, 'path')
  line.setAttribute('d', 'M8.25 9.75H11')
  svg.append(rect, chev, line)
  wrap.append(svg)
  return wrap
}

function isOwnElement(node) {
  return Boolean(node && node.nodeType === 1 && (
    node.hasAttribute?.(GROUP_ATTR) || node.closest?.(`[${GROUP_ATTR}]`)
  ))
}

function nodeTouchesSidebar(node) {
  if (!node || node.nodeType !== 1) return false
  if (isOwnElement(node)) return false
  if (node.matches?.('[data-sidebar-list-area], [data-row-key^="workspace:"]')) return true
  if (node.closest?.('[data-sidebar-list-area]')) return true
  return Boolean(node.querySelector?.('[data-sidebar-list-area], [data-row-key^="workspace:"]'))
}

function isRelevantMutation(record) {
  if (!record || isOwnElement(record.target)) return false
  if (record.type === 'attributes') {
    return Boolean(record.target?.matches?.('[data-row-key^="workspace:"]'))
  }
  if (record.type === 'childList') {
    const added = record.addedNodes ? [...record.addedNodes] : []
    const removed = record.removedNodes ? [...record.removedNodes] : []
    const changed = [...added, ...removed]
    if (changed.length === 0) return false
    if (changed.every(isOwnElement)) return false
    return changed.some(nodeTouchesSidebar) || Boolean(record.target?.closest?.('[data-sidebar-list-area]'))
  }
  return false
}

function groupSignature(matched, snap) {
  return matched.map(term => [
    term.id,
    term.title || 'Terminal',
    snap.panelActive && snap.selectedId === term.id ? 1 : 0,
  ].join('\x1f')).join('\x1e')
}

/**
 * Pure-DOM sidebar injector so Project terminal rows remain visible even while
 * a normal chat session is open in DSH's `main` pane (no standalone sidebar entry!).
 */
export function registerSidebarProjects(ctx, store) {
  const groups = new Map()
  const sigs = new Map()
  let rafId
  let timerId
  let scheduled = false
  let disposed = false

  const openNew = (workspaceId, cwd) => {
    void terminalApi.open(workspaceId || null, cwd || undefined).then(res => {
      if (disposed || !res?.terminal) return
      store.upsert(res.terminal)
      store.select(res.terminal.id)
      store.setPanelActive(true)
      ctx.layout?.selectPanel?.(TERMINAL_PANEL_ID)
    }).catch(err => store.setError(err?.message || '新建远程终端失败'))
  }

  const renderRow = (term, active) => {
    const row = document.createElement('div')
    row.setAttribute('role', 'button')
    row.tabIndex = 0
    row.className = active ? 'nrt-sidebar-row active' : 'nrt-sidebar-row'
    const select = () => {
      store.select(term.id)
      store.setPanelActive(true)
      ctx.layout?.selectPanel?.(TERMINAL_PANEL_ID)
      if (term.state === 'dormant') {
        void terminalApi.revive(term.id).then(res => {
          if (!disposed && res?.terminal) store.upsert(res.terminal)
        }).catch(err => {
          if (!disposed) store.setError(err?.message || '终端启动失败')
        })
      }
    }
    row.onclick = select
    row.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select() }
    }
    const icon = createTerminalSvg()
    const title = document.createElement('span')
    title.className = 'nrt-row-title'
    title.textContent = term.title || 'Terminal'
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'nrt-row-close'
    close.setAttribute('aria-label', `关闭 ${term.title || 'Terminal'}`)
    close.textContent = '×'
    close.onclick = event => {
      event.stopPropagation()
      void terminalApi.close(term.id).then(() => store.remove(term.id)).catch(err => store.setError(err.message))
    }
    row.append(icon, title, close)
    return row
  }

  const observer = new MutationObserver(records => {
    if (disposed || scheduled) return
    if (Array.isArray(records) && records.some(isRelevantMutation)) schedule()
  })

  const clearScheduled = () => {
    scheduled = false
    if (rafId !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (timerId !== undefined) {
      clearTimeout(timerId)
      timerId = undefined
    }
  }

  const sync = () => {
    clearScheduled()
    if (disposed || typeof document?.querySelector !== 'function') return
    const area = document.querySelector('[data-sidebar-list-area]')
    if (!area) {
      for (const el of groups.values()) el.remove()
      groups.clear()
      sigs.clear()
      observer.takeRecords?.()
      return
    }
    const snap = store.getSnapshot()
    const seen = new Set()
    const rows = area.querySelectorAll('[data-row-key^="workspace:"]')
    for (const row of rows) {
      const key = (row.getAttribute('data-row-key') || '').slice('workspace:'.length)
      const expanded = row.getAttribute('aria-expanded') === 'true'
      const matched = snap.terminals.filter(term => matchesWorkspace(term, key))
      if (!expanded || matched.length === 0) continue
      seen.add(key)
      let host = groups.get(key)
      if (!host) {
        host = document.createElement('div')
        host.className = 'nrt-sidebar-group'
        host.setAttribute(GROUP_ATTR, key)
        groups.set(key, host)
      }
      if (host.previousSibling !== row && row.parentNode) {
        row.parentNode.insertBefore(host, row.nextSibling)
      }
      const nextSig = groupSignature(matched, snap)
      if (sigs.get(key) !== nextSig) {
        sigs.set(key, nextSig)
        host.replaceChildren(...matched.map(term => renderRow(term, snap.panelActive && snap.selectedId === term.id)))
      }
    }
    for (const [key, el] of groups.entries()) {
      if (!seen.has(key)) {
        el.remove()
        groups.delete(key)
        sigs.delete(key)
      }
    }
    observer.takeRecords?.()
  }

  function schedule() {
    if (disposed || scheduled) return
    scheduled = true
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(sync)
    } else {
      timerId = setTimeout(sync, 16)
    }
  }

  const unsubStore = store.subscribe(schedule)
  if (document?.body && typeof observer.observe === 'function') {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'data-row-key'],
    })
  }
  schedule()

  let disposeMenu
  const mountMenu = inner => {
    try {
      if (typeof inner?.contextMenus?.register !== 'function') return
      return inner.contextMenus.register({
        id: 'narwal.workspace.newRemoteTerminal',
        target: 'workspace',
        order: 50,
        resolve: ({ workspaceId, path }) => [{
          id: 'newRemoteTerminal',
          label: '新建远程终端',
          icon: { key: 'narwal.terminal' },
          run: () => openNew(workspaceId, path),
        }],
      })
    } catch {
      return undefined
    }
  }
  if (typeof ctx?.inject === 'function') {
    disposeMenu = ctx.inject(['contextMenus'], mountMenu)
  } else if (ctx?.contextMenus) {
    disposeMenu = mountMenu(ctx)
  }

  return () => {
    disposed = true
    clearScheduled()
    unsubStore()
    observer.disconnect()
    for (const el of groups.values()) el.remove()
    groups.clear()
    sigs.clear()
    try {
      if (typeof disposeMenu === 'function') disposeMenu()
      else disposeMenu?.dispose?.()
    } catch { /* ignore */ }
  }
}
