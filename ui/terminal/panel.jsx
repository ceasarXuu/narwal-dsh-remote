import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'
import { terminalApi } from './api.js'
import { TerminalScreen } from './screen.jsx'

const { IconCloseOutlineRegular, IconTerminalOutlineRegular } = Primitives

export const TERMINAL_PANEL_ID = 'narwal-remote-terminal'

function TerminalIcon() {
  if (IconTerminalOutlineRegular) return <IconTerminalOutlineRegular size={15} />
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" />
    <path d="M4.75 6.25L6.75 8L4.75 9.75" />
    <path d="M8.25 9.75H11" />
  </svg>
}

function CloseIcon() {
  if (IconCloseOutlineRegular) return <IconCloseOutlineRegular size={14} />
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <path d="M4 4L12 12M12 4L4 12" />
  </svg>
}

export function RemoteTerminalPanel({ store }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const revivedIdsRef = useRef(new Set())
  const [closing, setClosing] = useState(false)

  const terminal = snap.terminals.find(item => item.id === snap.selectedId) ?? snap.terminals[0] ?? null
  const terminalId = terminal?.id
  const terminalState = terminal?.state

  // Silently start non-running persisted terminals when opened so desktop behaves like a real terminal.
  useEffect(() => {
    if (!terminalId || terminalState !== 'dormant') return
    if (revivedIdsRef.current.has(terminalId)) return
    revivedIdsRef.current.add(terminalId)
    void terminalApi.revive(terminalId).then(res => {
      if (res?.terminal) store.upsert(res.terminal)
    }).catch(err => {
      revivedIdsRef.current.delete(terminalId)
      store.setError(err?.message || '终端启动失败')
    })
  }, [terminalId, terminalState, store])

  if (!terminal) return <div className="nrt-panel" />

  const handleClose = async () => {
    setClosing(true)
    store.setError('')
    try {
      await terminalApi.close(terminal.id)
      store.remove(terminal.id)
    } catch (err) {
      store.setError(err?.message || '关闭失败')
    } finally {
      setClosing(false)
    }
  }

  const handleScreenMeta = payload => {
    if (!payload) return
    if (payload.kind === 'closed') {
      store.remove(payload.terminalId ?? payload.terminal?.id)
      return
    }
    if (payload.terminal) store.upsert(payload.terminal)
  }

  return <div className="nrt-panel">
    <header className="nrt-header">
      <div className="nrt-header-left">
        <span className="nrt-header-icon"><TerminalIcon /></span>
        <h1 className="nrt-title">{terminal.title || 'Terminal'}</h1>
      </div>
      <button
        type="button"
        className="nrt-close-btn"
        aria-label="关闭终端"
        title="关闭终端"
        disabled={closing}
        onClick={handleClose}
      ><CloseIcon /></button>
    </header>
    {snap.error && <div className="nrt-error-bar" role="alert">{snap.error}</div>}
    <TerminalScreen
      terminal={terminal}
      onMeta={handleScreenMeta}
      onError={msg => store.setError(msg)}
    />
  </div>
}
