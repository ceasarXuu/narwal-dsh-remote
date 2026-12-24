import React, { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { terminalApi } from './api.js'

const TERM_FONT_FAMILY = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace'
const TERM_THEME = {
  background: '#0d0f12',
  foreground: '#d7dce5',
  cursor: '#7ab0ff',
  cursorAccent: '#0d0f12',
  selectionBackground: 'rgba(79, 140, 255, 0.32)',
  black: '#1f2329',
  red: '#ff6b6b',
  green: '#4ade80',
  yellow: '#f6c453',
  blue: '#6aa6ff',
  magenta: '#c084fc',
  cyan: '#56d4dd',
  white: '#d7dce5',
  brightBlack: '#6c7382',
  brightRed: '#ff8e8e',
  brightGreen: '#6ee7a0',
  brightYellow: '#ffd77a',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#7ee6ee',
  brightWhite: '#f3f5f8',
}

export function estimateCellMetrics(fontSize) {
  return { width: fontSize * 0.602, height: Math.max(14, Math.ceil(fontSize * 1.24)) }
}

function measureTermCell(term, fontSize) {
  const cell = term?._core?._renderService?.dimensions?.css?.cell
  if (cell && cell.width > 0 && cell.height > 0) {
    return { width: cell.width, height: cell.height }
  }
  return estimateCellMetrics(fontSize)
}

export function measureMaxDesktopDims(stageEl, fontSize) {
  const fallback = { cols: 112, rows: 32 }
  if (!stageEl || typeof stageEl.getBoundingClientRect !== 'function') return fallback
  const rect = stageEl.getBoundingClientRect()
  const availW = Math.max(200, rect.width - 76)
  const availH = Math.max(140, rect.height - 140)
  const cell = estimateCellMetrics(fontSize)
  const cols = Math.max(20, Math.min(240, Math.floor(availW / cell.width)))
  const rows = Math.max(5, Math.min(100, Math.floor(availH / cell.height)))
  return { cols, rows }
}

/**
 * Authoritative-size xterm.js viewer:
 * - Strictly renders at host `cols × rows` (NO FitAddon auto-resize).
 * - Font size scaling (`12px..18px`) only changes visual pixel width, never PTY dims.
 */
export function TerminalScreen({ terminal, fontSize, onMeta, onError }) {
  const hostRef = useRef(null)
  const termRef = useRef(null)
  const interactiveRef = useRef(false)
  const [frameWidth, setFrameWidth] = useState(null)

  const terminalId = terminal?.id
  const createdAt = terminal?.createdAt
  const cols = Number(terminal?.cols) || 52
  const rows = Number(terminal?.rows) || 28
  const state = terminal?.state || 'running'
  interactiveRef.current = state === 'running'

  useEffect(() => {
    const el = hostRef.current
    if (!el || !terminalId) return
    const term = new Terminal({
      cols,
      rows,
      fontSize,
      fontFamily: TERM_FONT_FAMILY,
      lineHeight: 1.24,
      cursorBlink: state === 'running',
      scrollback: 5000,
      convertEol: false,
      theme: TERM_THEME,
      allowProposedApi: false,
    })
    termRef.current = term
    term.open(el)
    const syncWidth = () => {
      const cell = measureTermCell(term, term.options.fontSize || fontSize)
      setFrameWidth(Math.ceil(cell.width * term.cols + 20))
    }
    syncWidth()
    const inputSub = term.onData(data => {
      if (!interactiveRef.current) return
      void terminalApi.input(terminalId, data).catch(err => onError?.(err.message))
    })

    let es
    let lastSeq = 0
    if (typeof EventSource !== 'undefined') {
      es = new EventSource(terminalApi.sessionEventsUrl(terminalId))
      es.addEventListener('snapshot', event => {
        try {
          const data = JSON.parse(event.data)
          if (data?.terminal) {
            onMeta?.({ kind: 'updated', terminal: data.terminal })
            const nextCols = Number(data.terminal.cols)
            const nextRows = Number(data.terminal.rows)
            if (nextCols >= 20 && nextRows >= 5 && (term.cols !== nextCols || term.rows !== nextRows)) {
              term.resize(nextCols, nextRows)
              syncWidth()
            }
          }
        } catch { /* ignore */ }
      })
      es.addEventListener('output', event => {
        try {
          const data = JSON.parse(event.data)
          const seq = Number(data?.seq) || 0
          if (seq > 0 && seq <= lastSeq) return
          if (seq > 0) lastSeq = seq
          if (typeof data?.data === 'string' && data.data.length > 0) {
            term.write(data.data)
          }
          if (data?.terminal) onMeta?.({ kind: 'updated', terminal: data.terminal })
        } catch { /* ignore */ }
      })
      es.addEventListener('meta', event => {
        try {
          const payload = JSON.parse(event.data)
          onMeta?.(payload)
          const next = payload?.terminal
          if (next) {
            const nextCols = Number(next.cols)
            const nextRows = Number(next.rows)
            if (nextCols >= 20 && nextRows >= 5 && (term.cols !== nextCols || term.rows !== nextRows)) {
              term.resize(nextCols, nextRows)
              syncWidth()
            }
          }
        } catch { /* ignore */ }
      })
    }

    return () => {
      inputSub?.dispose?.()
      try { es?.close?.() } catch { /* ignore */ }
      term.dispose()
      termRef.current = null
    }
    // Re-create xterm + SSE cleanly only when switching terminal or reviving a new instance.
  }, [terminalId, createdAt])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    if (term.cols !== cols || term.rows !== rows) {
      term.resize(cols, rows)
    }
    const cell = measureTermCell(term, fontSize)
    setFrameWidth(Math.ceil(cell.width * cols + 20))
  }, [cols, rows, fontSize])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontSize = fontSize
    term.options.cursorBlink = state === 'running'
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => {
          const cell = measureTermCell(term, fontSize)
          setFrameWidth(Math.ceil(cell.width * term.cols + 20))
        })
      : null
    return () => { if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf) }
  }, [fontSize, state])

  const fallbackW = Math.ceil(estimateCellMetrics(fontSize).width * cols + 20)
  return <div className="nrt-xterm-wrap" style={{ width: `${frameWidth ?? fallbackW}px`, maxWidth: '100%' }}>
    <div ref={hostRef} />
  </div>
}
