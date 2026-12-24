import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { terminalApi } from './api.js'

const TERM_FONT_FAMILY = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace'
const DEFAULT_FONT_SIZE = 13
const MIN_FONT_SIZE = 10
const MAX_FONT_SIZE = 24
const FONT_SIZE_STORAGE_KEY = 'narwal.remoteTerminal.fontSize'
const TERM_LINE_HEIGHT = 1.35
const FIT_DEBOUNCE_MS = 80

// Filter automatic xterm.js protocol/query replies (DA1/DA2, DSR/CPR, DECRQM, OSC 10/11/12, focus I/O)
// so the desktop viewer never echoes duplicate answers back into the host PTY.
const PROTOCOL_REPLY_RE = /^(?:\x1b\[\?[\d;]*c|\x1b\[>[\d;]*c|\x1b\[[\d;]*[Rn]|\x1b\[[?>=]?[\d;]*\$y|\x1b\](?:10|11|12);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[IO])+$/

export function isTerminalProtocolReply(data) {
  return typeof data === 'string' && data.length > 0 && PROTOCOL_REPLY_RE.test(data)
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function loadFontSize() {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_FONT_SIZE
    const saved = Number(localStorage.getItem(FONT_SIZE_STORAGE_KEY))
    if (!Number.isFinite(saved) || saved <= 0) return DEFAULT_FONT_SIZE
    return clamp(Math.round(saved), MIN_FONT_SIZE, MAX_FONT_SIZE)
  } catch {
    return DEFAULT_FONT_SIZE
  }
}

function saveFontSize(size) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(clamp(Math.round(size), MIN_FONT_SIZE, MAX_FONT_SIZE)))
    }
  } catch { /* ignore */ }
}

export function resolveFontZoomAction(event) {
  if (!event || !(event.metaKey || event.ctrlKey) || event.altKey) return null
  const key = event.key
  const code = event.code
  if (key === '+' || key === '=' || code === 'Equal' || code === 'NumpadAdd') return 1
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') return -1
  if (key === '0' || code === 'Digit0' || code === 'Numpad0') return 0
  return null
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
      scrollbarSliderBackground: 'rgba(0, 0, 0, 0.14)',
      scrollbarSliderHoverBackground: 'rgba(0, 0, 0, 0.28)',
      scrollbarSliderActiveBackground: 'rgba(0, 0, 0, 0.4)',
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
    scrollbarSliderBackground: 'rgba(255, 255, 255, 0.14)',
    scrollbarSliderHoverBackground: 'rgba(255, 255, 255, 0.28)',
    scrollbarSliderActiveBackground: 'rgba(255, 255, 255, 0.4)',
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

function measureCell(term, fontSize) {
  const cell = term?._core?._renderService?.dimensions?.css?.cell
  if (cell && cell.width > 0 && cell.height > 0) {
    return { width: cell.width, height: cell.height }
  }
  return { width: fontSize * 0.602, height: Math.ceil(fontSize * TERM_LINE_HEIGHT) }
}

/**
 * Pure full-bleed xterm.js viewer with automatic dual-canvas sizing and Cmd/Ctrl +/-/0 zoom:
 * - Phone offline (`remoteViewerCount === 0`): auto-fits the full desktop pane via ResizeObserver.
 * - Phone online (`remoteViewerCount > 0`): stops desktop resize and mirrors remote `(cols × rows)`.
 */
export function TerminalScreen({ terminal, onMeta, onError }) {
  const bodyRef = useRef(null)
  const hostRef = useRef(null)
  const termRef = useRef(null)
  const interactiveRef = useRef(false)
  const suppressRepliesRef = useRef(true)
  const remoteViewersRef = useRef(0)
  const lastRequestedRef = useRef('')
  const fitTimerRef = useRef(undefined)
  const [fontSize, setFontSize] = useState(loadFontSize)
  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize
  const onMetaRef = useRef(onMeta)
  onMetaRef.current = onMeta

  const terminalId = terminal?.id
  const createdAt = terminal?.createdAt
  const cols = Number(terminal?.cols) || 52
  const rows = Number(terminal?.rows) || 28
  const state = terminal?.state || 'running'
  const remoteViewerCount = Number(terminal?.remoteViewerCount) || 0

  interactiveRef.current = state === 'running'
  remoteViewersRef.current = remoteViewerCount

  const fitToDesktop = useCallback(() => {
    const term = termRef.current
    const el = bodyRef.current
    if (!terminalId || !term || !el) return
    if (!interactiveRef.current || remoteViewersRef.current > 0) return
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
    if (!rect || rect.width < 120 || rect.height < 80) return
    const cell = measureCell(term, fontSizeRef.current)
    const availW = Math.max(160, rect.width - 24)
    const availH = Math.max(100, rect.height - 20)
    const nextCols = clamp(Math.floor(availW / cell.width), 20, 400)
    const nextRows = clamp(Math.floor(availH / cell.height), 5, 200)
    const key = `${nextCols}x${nextRows}`
    if ((nextCols === term.cols && nextRows === term.rows) || lastRequestedRef.current === key) return
    lastRequestedRef.current = key
    void terminalApi.resize(terminalId, { mode: 'desktop', cols: nextCols, rows: nextRows })
      .then(res => {
        if (res?.terminal) onMetaRef.current?.({ kind: 'updated', terminal: res.terminal })
      })
      .catch(() => {
        if (lastRequestedRef.current === key) lastRequestedRef.current = ''
      })
  }, [terminalId])

  const scheduleFit = useCallback(() => {
    clearTimeout(fitTimerRef.current)
    fitTimerRef.current = setTimeout(() => {
      fitTimerRef.current = undefined
      fitToDesktop()
    }, FIT_DEBOUNCE_MS)
  }, [fitToDesktop])

  useEffect(() => {
    const el = hostRef.current
    if (!el || !terminalId) return
    suppressRepliesRef.current = true
    lastRequestedRef.current = ''
    const term = new Terminal({
      cols,
      rows,
      fontSize: fontSizeRef.current,
      fontFamily: TERM_FONT_FAMILY,
      lineHeight: TERM_LINE_HEIGHT,
      cursorBlink: state === 'running',
      scrollback: 5000,
      convertEol: false,
      theme: buildTheme(),
      allowProposedApi: false,
    })
    termRef.current = term
    term.attachCustomKeyEventHandler(event => !(event.type === 'keydown' && resolveFontZoomAction(event) !== null))
    const osc10 = term.parser?.registerOscHandler?.(10, () => true)
    const osc11 = term.parser?.registerOscHandler?.(11, () => true)
    term.open(el)
    if (state === 'running') term.focus()

    const onKeyDown = event => {
      const action = resolveFontZoomAction(event)
      if (action === null) return
      event.preventDefault()
      event.stopPropagation()
      setFontSize(prev => {
        const next = action === 0 ? DEFAULT_FONT_SIZE : clamp(prev + action, MIN_FONT_SIZE, MAX_FONT_SIZE)
        if (next !== prev) saveFontSize(next)
        return next
      })
    }
    if (typeof window?.addEventListener === 'function') {
      window.addEventListener('keydown', onKeyDown, true)
    }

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
            onMetaRef.current?.({ kind: 'updated', terminal: data.terminal })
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
          if (data?.terminal) onMetaRef.current?.({ kind: 'updated', terminal: data.terminal })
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
          onMetaRef.current?.(payload)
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

    const bodyEl = bodyRef.current
    const ro = typeof ResizeObserver !== 'undefined' && bodyEl
      ? new ResizeObserver(() => scheduleFit())
      : null
    ro?.observe?.(bodyEl)

    return () => {
      if (typeof window?.removeEventListener === 'function') {
        window.removeEventListener('keydown', onKeyDown, true)
      }
      clearTimeout(fitTimerRef.current)
      fitTimerRef.current = undefined
      ro?.disconnect?.()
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
    term.options.fontSize = fontSize
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => {
          lastRequestedRef.current = ''
          scheduleFit()
        })
      : null
    if (raf === null) {
      lastRequestedRef.current = ''
      scheduleFit()
    }
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [fontSize, scheduleFit])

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

  useEffect(() => {
    if (state === 'running' && remoteViewerCount === 0) {
      lastRequestedRef.current = ''
      scheduleFit()
    }
  }, [terminalId, createdAt, state, remoteViewerCount, scheduleFit])

  return <div className="nrt-body" ref={bodyRef} onClick={() => termRef.current?.focus()}>
    <div ref={hostRef} />
  </div>
}
