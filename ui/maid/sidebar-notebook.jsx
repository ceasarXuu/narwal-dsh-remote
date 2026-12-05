import React from 'react'
import { Notebook } from './notebook.jsx'

const notebookKind = 'maidNotebook'
const notebookId = '@ceasarxuu/dsh-maid/notebook'
const guideKind = 'guide'
const guideId = '@deepseek-ai/dsh-client-ui-sidebar-right/guide'
const titleSlot = 'sidebar.right.pane.tab.title'
const maidKinds = [notebookKind, guideKind]
const movedKinds = new Set(['maidPersona', 'maidMemory'])
const panelSelector = sessionId => `[data-sidebar-right-panel][data-sidebar-right-session="${CSS.escape(sessionId)}"]`
const tabSelector = tabId => `[data-dockkit-tab="${CSS.escape(tabId)}"]`

function maidSidebarCss(panel, fixedTabs) {
  const closeButtons = fixedTabs.map(tab => `${panel} [data-dockkit-tab-close="${CSS.escape(tab.tabId)}"]`)
  closeButtons.push(`${panel} [data-dockkit-add-tab]`)
  return `
    ${closeButtons.join(', ')} { display: none !important; }
    ${panel} :is([data-dockkit-host="dock"]:not(:has([data-dockkit-strip-chrome])),
      [data-dockkit-host="float"], [data-dockkit-divider],
      [data-dockkit-empty], [data-dockkit-split-control]) { display: none !important; }
    ${panel} [data-dockkit-split] { grid-template-columns: minmax(0, 1fr) !important; }
    ${panel} [data-dockkit-host="dock"] { grid-column: 1 !important; }
    /* DockKit draws its outer border on logical column 0. The visible pane can occupy column 1. */
    ${panel}[data-sidebar-right-panel="push"] [data-dockkit-host="dock"][data-dockkit-column="1"] > [data-dockkit-content] {
      border-left: 0.5px solid var(--dsw-alias-border-l4);
    }
  `
}

function keepMaidTabsVisible(sidebar, attention) {
  const style = document.createElement('style')
  document.head.append(style)
  let panel
  let watching = false
  let queued = false
  let stopped = false

  function syncTabs() {
    const { sessionId } = attention.getSnapshot()
    const selector = sessionId ? panelSelector(sessionId) : undefined
    const onMaid = selector && sidebar.mounted.getSnapshot() === sessionId
    const tabs = sessionId ? sidebar.openTabs.getSnapshot().filter(tab => tab.sessionId === sessionId) : []
    const fixedTabs = tabs.filter(tab => maidKinds.includes(tab.kind))

    const css = selector ? maidSidebarCss(selector, fixedTabs) : ''
    if (style.textContent !== css) style.textContent = css
    const nextPanel = onMaid ? document.querySelector(selector) : null
    if (panel !== nextPanel || Boolean(onMaid) !== watching) {
      observer.disconnect()
      panel = nextPanel
      watching = Boolean(onMaid)
      if (watching) {
        observer.observe(panel ?? document.body, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ['data-sidebar-right-open', 'hidden', 'aria-selected', 'data-dockkit-float'],
        })
      }
    }
    if (!onMaid || !panel || !sidebar.isExpanded()) return
    const chromePane = panel.querySelector('[data-dockkit-strip-chrome]')?.closest('[data-dockkit-pane]')
    const paneId = chromePane?.dataset.dockkitPane
    if (!paneId) return
    const seededGuide = fixedTabs.length === 1 && fixedTabs[0].kind === guideKind
      && fixedTabs[0].tabId === chromePane.dataset.dockkitContent ? fixedTabs[0] : undefined
    const activeId = sidebar.active()?.id
    const activeKind = tabs.find(tab => tab.tabId === activeId)?.kind
    const activePane = activeId ? panel.querySelector(tabSelector(activeId))?.closest('[data-dockkit-pane]') : undefined
    for (const kind of maidKinds) {
      const existing = fixedTabs.find(tab => tab.kind === kind && tab !== seededGuide)
      if (existing) {
        const chip = panel.querySelector(tabSelector(existing.tabId))
        const owner = chip?.closest('[data-dockkit-pane]')
        const floating = panel.querySelector(`[data-dockkit-content="${CSS.escape(existing.tabId)}"][data-dockkit-float]`)
        if ((!owner || owner === chromePane) && !floating) continue
      }
      sidebar.openTab(kind, { paneId, replaceTab: kind === notebookKind ? seededGuide?.tabId : undefined })
      if (existing) sidebar.close(existing.tabId)
    }
    // Remove saved occurrences of the two views now hosted by the conversation.
    for (const tab of tabs) {
      if (movedKinds.has(tab.kind)) sidebar.close(tab.tabId)
    }
    // Launching a native tool replaces the guide. Restore the guide without taking focus from the tool.
    const current = sidebar.openTabs.getSnapshot().filter(tab => tab.sessionId === sessionId)
    const keepActive = activeId !== seededGuide?.tabId && (!activePane || activePane === chromePane)
    const selectedKind = activeId !== seededGuide?.tabId && maidKinds.includes(activeKind) ? activeKind : notebookKind
    const selected = (keepActive && current.find(tab => tab.tabId === activeId))
      || current.find(tab => tab.kind === selectedKind)
    if (selected && sidebar.active()?.id !== selected.tabId) sidebar.focus(selected.tabId)
  }

  function schedule() {
    if (queued || stopped) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (!stopped) syncTabs()
    })
  }

  const observer = new MutationObserver(schedule)
  const unsubscribe = [attention, sidebar.mounted, sidebar.openTabs].map(source => source.subscribe(schedule))
  schedule()
  return () => {
    stopped = true
    observer.disconnect()
    for (const dispose of unsubscribe) dispose()
    style.remove()
  }
}

export function registerMaidSidebar(ctx, register, useAttention, attention) {
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: notebookId, kind: notebookKind, title: () => '记事本' }), 'maid: notebook')
  register('sidebar.right.pane.tab', { key: notebookId }, ({ sessionId }) => (
    sessionId === useAttention().sessionId ? <Notebook /> : null
  ))
  // Existing layouts persist their original notebook title.
  register(titleSlot, { key: notebookId }, () => '记事本')
  register(titleSlot, { key: guideId, priority: -1 }, ({ sessionId, useTabInfo }) => {
    const isMaid = useAttention().sessionId === sessionId
    const info = useTabInfo()
    const title = isMaid ? '新建' : info.tab.title
    const NativeTitle = ctx.slots.entries(titleSlot).find(entry => entry.options.key === guideId
      && (entry.options.priority ?? 0) === 0)?.component
    return NativeTitle ? <NativeTitle useTabInfo={() => ({ ...info, tab: { ...info.tab, title } })} /> : title
  })
  ctx.effect(() => keepMaidTabsVisible(ctx.sidebarRight, attention), 'maid: right sidebar')
  return () => {
    const sidebar = ctx.sidebarRight
    const { sessionId } = attention.getSnapshot()
    if (!sessionId || sidebar.mounted.getSnapshot() !== sessionId) return
    if (!sidebar.isExpanded()) sidebar.toggleExpanded()
    const notebook = sidebar.openTabs.getSnapshot().find(tab => tab.sessionId === sessionId && tab.kind === notebookKind)
    if (notebook && sidebar.active()?.id !== notebook.tabId) sidebar.focus(notebook.tabId)
  }
}
