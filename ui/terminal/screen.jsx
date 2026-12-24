import React, { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { terminalApi } from './api.js'

const TERM_FONT_FAMILY = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace'
const TERM_FONT_SIZE = 13

// Filter automatic xterm.js protocol/query replies (DA1/DA2, DSR/CPR, DECRQM, OSC 10/11/12, focus I/O)
// so the desktop viewer never echoes duplicate answers back into the host PTY.
const PROTOCOL_REPLY_RE = /^(?:\x1b\[\?[\d;]*c|\x1b\[>[\d;]*c|\x1b\[[\d;]*[Rn]|\x1b\[[?>=]?[\d;]*\$y|\x1b\](?:10|11|12);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[IO])+$/

export function isTerminalProtocolReply(data) {
  return typeof data === 'string' && data.length > 0 && PROTOCOL_REPLY_RE.test(data)
}

function readCssColor(name, fallback) {
  try {
    if (typeof window?.getComputedStyle !== 'function' || !document?.documentElement) return fallback
    const value = window.getComputedStyle(document.documentElement).getPropertyValue(name)?.trim()
    return value || fallback
  } catch {
    return fallback
  }
}

function isLightColor(cssColor) {
  const hex = cssColor.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const raw = hex[1].length === 3 ? hex[1].replace(/./g, c => c + c) : hex[1]
    const r = parseInt(raw.slice(0, 2), 16)
    const g = parseInt(raw.slice(2, 4), 16)
    const b = parseInt(raw.slice(4, 6), 16)
    return (0.299 * r + 0.587 * g + 0.114 * b) > 160
  }
  const rgb = cssColor.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
  if (rgb) {
    return (0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])) > 160
  }
  return false
}

function buildTheme() {
  const bg = readCssColor('--dsw-alias-bg-base', '#151517')
  const fg = readCssColor('--dsw-alias-label-primary', isLightColor(bg) ? '#1f2329' : '#e5e7eb')
  if (isLightColor(bg)) {
    return {
      background: bg,
      foreground: fg,
      cursor: '#1f2329',
      cursorAccent: bg,
      selectionBackground: 'rgba(37, 99, 235, 0.2)',
      black: '#1f2329',
      red: '#cf222e',
      green: '#1a7f37',
      yellow: '#9a6700',
      blue: '#0969da',
      magenta: '#8250df',
      cyan: '#1b7c83',
      white: '#6e7781',
      brightBlack: '#57606a',
      brightRed: '#a40e26',
      brightGreen: '#116329',
      brightYellow: '#633c01',
      brightBlue: '#0550ae',
      brightMagenta: '#6639ba',
      brightCyan: '#0a3069',
      brightWhite: '#1f2329',
    }
  }
  return {
    background: bg,
    foreground: fg,
    cursor: '#9ca3af',
    cursorAccent: bg,
    selectionBackground: 'rgba(255, 255, 255, 0.16)',
    black: '#24272e',
    red: '#ff6b6b',
    green: '#4ade80',
    yellow: '#f0b84c',
    blue: '#75aaff',
    magenta: '#c490ff',
    cyan: '#5cd6df',
    white: '#d7dce5',
    brightBlack: '#767d8a',
    brightRed: '#ff9494',
    brightGreen: '#74e8a4',
    brightYellow: '#ffd77a',
    brightBlue: '#9bc4ff',
    brightMagenta: '#dab8ff',
    brightCyan: '#85e8f0',
    brightWhite: '#f5f6f8',
  }
}

/**
 * Pure full-bleed xterm.js viewer synced strictly at the host's authoritative `cols × rows`
 * (remote canvas width priority, zero FitAddon fighting the phone, zero extra chrome).
 */
export function TerminalScreen({ terminal, onMeta, onError }) {
  const hostRef = useRef(null)
  const termRef = useRef(null)
  const interactiveRef = useRef(false)
  const suppressRepliesRef = useRef(true)

  const terminalId = terminal?.id
  const createdAt = terminal?.createdAt
  const cols = Number(terminal?.cols) || 52
  const rows = Number(terminal?.rows) || 28
  const state = terminal?.state || 'running'
  interactiveRef.current = state === 'running'

  useEffect(() => {
    const el = hostRef.current
    if (!el || !terminalId) return
    suppressRepliesRef.current = true
    const term = new Terminal({
      cols,
      rows,
      fontSize: TERM_FONT_SIZE,
      fontFamily: TERM_FONT_FAMILY,
      lineHeight: 1.35,
      cursorBlink: state === 'running',
      scrollback: 5000,
      convertEol: false,
      theme: buildTheme(),
      allowProposedApi: false,
    })
    termRef.current = term
    // Consume OSC 10/11 color queries locally — host TerminalSignals already replies to the PTY.
    const osc10 = term.parser?.registerOscHandler?.(10, () => true)
    const osc11 = term.parser?.registerOscHandler?.(11, () => true)
    term.open(el)
    if (state === 'running') term.focus()

    const inputSub = term.onData(data => {
      if (suppressRepliesRef.current || !interactiveRef.current) return
      if (isTerminalProtocolReply(data)) return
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
      es.addEventListener('replay-end', () => {
        term.write('', () => {
          suppressRepliesRef.current = false
        })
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
            }
          }
        } catch { /* ignore */ }
      })
    } else {
      suppressRepliesRef.current = false
    }

    return () => {
      osc10?.dispose?.()
      osc11?.dispose?.()
      inputSub?.dispose?.()
      try { es?.close?.() } catch { /* ignore */ }
      term.dispose()
      termRef.current = null
    }
  }, [terminalId, createdAt])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    if (term.cols !== cols || term.rows !== rows) {
      term.resize(cols, rows)
    }
  }, [cols, rows])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.cursorBlink = state === 'running'
    if (state === 'running') term.focus()
  }, [state])

  return <div className="nrt-body" onClick={() => termRef.current?.focus()}>
    <div ref={hostRef} />
  </div>
}
