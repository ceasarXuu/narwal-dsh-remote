import React from 'react'
import xtermCss from '@xterm/xterm/css/xterm.css'
import { createTerminalStore } from './api.js'
import { RemoteTerminalPanel, TERMINAL_PANEL_ID } from './panel.jsx'
import { registerSidebarProjects } from './sidebar-projects.jsx'
import css from './style.css'

export const inject = ['slots', 'layout', 'workspaces']

export function apply(ctx) {
  const store = createTerminalStore()
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.textContent = `${xtermCss}\n${css}`
    document.head.append(tag)
    return () => tag.remove()
  }, 'narwal-terminal: style')

  ctx.effect(() => {
    store.start()
    return () => store.dispose()
  }, 'narwal-terminal: store')

  ctx.effect(() => {
    const panelInfo = ctx.layout?.panelInfo
    if (!panelInfo || typeof panelInfo.getSnapshot !== 'function') return
    const syncActive = () => {
      store.setPanelActive(panelInfo.getSnapshot()?.activePanelId === TERMINAL_PANEL_ID)
    }
    syncActive()
    const unsub = typeof panelInfo.subscribe === 'function' ? panelInfo.subscribe(syncActive) : undefined
    return () => { try { unsub?.() } catch { /* ignore */ } }
  }, 'narwal-terminal: panel-active')

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register(
    { name: 'main', key: TERMINAL_PANEL_ID },
    () => <RemoteTerminalPanel store={store} workspaces={ctx.workspaces} />,
  )), 'narwal-terminal: main')

  ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register(
    { name: 'contextMenu.icon', key: 'narwal.terminal' },
    () => <span className="nrt-menu-glyph">&gt;_</span>,
  )), 'narwal-terminal: contextMenu.icon')

  ctx.effect(() => registerSidebarProjects(ctx, store), 'narwal-terminal: sidebar-projects')
}
