import React from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'
import xtermCss from '@xterm/xterm/css/xterm.css'
import { createTerminalStore } from './api.js'
import { RemoteTerminalPanel, TERMINAL_PANEL_ID } from './panel.jsx'
import { registerSidebarProjects } from './sidebar-projects.jsx'
import css from './style.css'

const { IconTerminalOutlineRegular } = Primitives

export const inject = ['slots', 'layout', 'workspaces']

function MenuTerminalIcon() {
  if (IconTerminalOutlineRegular) return <IconTerminalOutlineRegular size={16} />
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" />
    <path d="M4.75 6.25L6.75 8L4.75 9.75" />
    <path d="M8.25 9.75H11" />
  </svg>
}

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
    () => <span className="nrt-menu-icon"><MenuTerminalIcon /></span>,
  )), 'narwal-terminal: contextMenu.icon')

  ctx.effect(() => registerSidebarProjects(ctx, store), 'narwal-terminal: sidebar-projects')
}
