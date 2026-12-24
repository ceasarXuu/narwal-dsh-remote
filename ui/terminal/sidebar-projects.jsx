import { terminalApi } from './api.js'
import { TERMINAL_PANEL_ID } from './panel.jsx'

function isUngroupedRowKey(key) {
  return key === '' || key === 'ungrouped' || key === '__ungrouped__'
}

function matchesWorkspace(terminal, rowKey) {
  if (isUngroupedRowKey(rowKey)) return !terminal.workspaceId
  return terminal.workspaceId === rowKey
}

function dotClass(terminal) {
  if (terminal.state === 'dormant') return 'nrt-dot dormant'
  if (terminal.commandRunning || terminal.turnRunning) return 'nrt-dot working'
  return 'nrt-dot running'
}

function dimLabel(terminal) {
  if (terminal.state === 'dormant') return '休眠'
  return `${terminal.cols}×${terminal.rows}`
}

/**
 * Pure-DOM sidebar injector so Project terminal rows remain visible even while
 * a normal chat session is open in DSH's `main` pane (no standalone sidebar entry!).
 */
export function registerSidebarProjects(ctx, store) {
  const groups = new Map()
  let scheduled = false
  let disposed = false

  const openNew = (workspaceId, cwd) => {
    void terminalApi.open(workspaceId || null, cwd || undefined).then(res => {
      if (disposed || !res?.terminal) return
      store.upsert(res.terminal)
      store.select(res.terminal.id)
      store.setPanelActive(true)
      ctx.layout?.selectPanel?.(TERMINAL_PANEL_ID)
    }).catch(err => store.showToast(err?.message || '新建远程终端失败'))
  }

  const renderRow = (term, active) => {
    const row = document.createElement('div')
    row.setAttribute('role', 'button')
    row.tabIndex = 0
    row.className = active ? 'nrt-sidebar-row active' : 'nrt-sidebar-row'
    row.title = `${term.title || 'Terminal'} (${term.cols}×${term.rows})`
    const select = () => {
      store.select(term.id)
      store.setPanelActive(true)
      ctx.layout?.selectPanel?.(TERMINAL_PANEL_ID)
    }
    row.onclick = select
    row.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select() }
    }
    const glyph = document.createElement('span')
    glyph.className = 'nrt-term-glyph'
    glyph.textContent = '>_'
    const dot = document.createElement('span')
    dot.className = dotClass(term)
    const title = document.createElement('span')
    title.className = 'nrt-row-title'
    title.textContent = term.title || 'Terminal'
    const dim = document.createElement('span')
    dim.className = 'nrt-row-dim'
    dim.textContent = dimLabel(term)
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'nrt-row-close'
    close.setAttribute('aria-label', `关闭 ${term.title || 'Terminal'}`)
    close.textContent = '×'
    close.onclick = event => {
      event.stopPropagation()
      void terminalApi.close(term.id).then(() => store.remove(term.id)).catch(err => store.showToast(err.message))
    }
    row.append(glyph, dot, title, dim, close)
    return row
  }

  const sync = () => {
    scheduled = false
    if (disposed || typeof document?.querySelector !== 'function') return
    const area = document.querySelector('[data-sidebar-list-area]')
    if (!area) {
      for (const el of groups.values()) el.remove()
      groups.clear()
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
        host.setAttribute('data-narwal-terminal-group', key)
        groups.set(key, host)
      }
      if (host.previousSibling !== row && row.parentNode) {
        row.parentNode.insertBefore(host, row.nextSibling)
      }
      host.replaceChildren(...matched.map(term => renderRow(term, snap.panelActive && snap.selectedId === term.id)))
    }
    for (const [key, el] of groups.entries()) {
      if (!seen.has(key)) {
        el.remove()
        groups.delete(key)
      }
    }
  }

  const schedule = () => {
    if (disposed || scheduled) return
    scheduled = true
    queueMicrotask(sync)
  }

  const unsubStore = store.subscribe(schedule)
  const observer = new MutationObserver(schedule)
  if (document?.body && typeof observer.observe === 'function') {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'data-row-key'],
    })
  }
  schedule()

  // Register workspace `...` context menu defensively (contextMenus may mount separately).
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
    unsubStore()
    observer.disconnect()
    for (const el of groups.values()) el.remove()
    groups.clear()
    try {
      if (typeof disposeMenu === 'function') disposeMenu()
      else disposeMenu?.dispose?.()
    } catch { /* ignore */ }
  }
}
