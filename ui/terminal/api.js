const BASE = '/plugin/narwal-terminal'
const FONT_SIZE_KEY = 'narwal.remoteTerminal.fontSize'

export function clampFontSize(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 14
  return Math.max(12, Math.min(18, Math.round(n)))
}

export function loadFontSize() {
  try {
    if (typeof localStorage === 'undefined') return 14
    const saved = localStorage.getItem(FONT_SIZE_KEY)
    return saved ? clampFontSize(saved) : 14
  } catch {
    return 14
  }
}

export function saveFontSize(size) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(FONT_SIZE_KEY, String(clampFontSize(size)))
  } catch { /* ignore */ }
}

async function request(path, { method = 'GET', body, signal } = {}) {
  const init = { method, signal, credentials: 'same-origin', headers: {} }
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fetch(`${BASE}/${path}`, init)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || `请求失败（${response.status}）`)
  return payload
}

export const terminalApi = {
  list: signal => request('sessions', { signal }),
  open: (workspaceId, cwd) => request('sessions', {
    method: 'POST',
    body: { workspaceId: workspaceId || null, ...(cwd ? { cwd } : {}) },
  }),
  revive: id => request(`sessions/${encodeURIComponent(id)}/revive`, { method: 'POST', body: {} }),
  input: (id, data) => request(`sessions/${encodeURIComponent(id)}/input`, { method: 'POST', body: { data } }),
  resize: (id, body) => request(`sessions/${encodeURIComponent(id)}/size`, { method: 'POST', body }),
  resume: id => request(`sessions/${encodeURIComponent(id)}/resume`, { method: 'POST', body: {} }),
  close: id => request(`sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sessionEventsUrl: id => `${BASE}/sessions/${encodeURIComponent(id)}/events`,
}

function sortTerminals(list) {
  return [...list].sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
}

export function createTerminalStore() {
  let state = {
    terminals: [],
    selectedId: null,
    panelActive: false,
    toast: null,
    fontSize: loadFontSize(),
    error: '',
  }
  const listeners = new Set()
  let toastTimer
  let es
  let disposed = false
  let controller

  const emit = () => { for (const fn of listeners) fn() }
  const setState = patch => {
    state = { ...state, ...patch }
    emit()
  }

  function showToast(message) {
    if (disposed || !message) return
    clearTimeout(toastTimer)
    setState({ toast: message })
    toastTimer = setTimeout(() => {
      toastTimer = undefined
      if (!disposed) setState({ toast: null })
    }, 3200)
  }

  function upsert(term) {
    if (!term?.id) return
    const next = state.terminals.filter(item => item.id !== term.id)
    next.push(term)
    setState({ terminals: sortTerminals(next) })
  }

  function remove(id) {
    if (!id) return
    const next = state.terminals.filter(item => item.id !== id)
    const selectedId = state.selectedId === id ? (next[0]?.id ?? null) : state.selectedId
    setState({ terminals: next, selectedId })
  }

  function handleMeta(payload) {
    if (!payload) return
    if (payload.kind === 'closed') {
      remove(payload.terminalId ?? payload.terminal?.id)
      return
    }
    if (payload.terminal) {
      upsert(payload.terminal)
      if (payload.reason === 'remote-reclaimed') {
        const t = payload.terminal
        showToast(`手机端已重连，已自动切回远程画布 ${t.remoteCols ?? t.cols}×${t.remoteRows ?? t.rows}`)
      } else if (payload.reason === 'restored-remote') {
        const t = payload.terminal
        showToast(`已恢复远程画布 ${t.remoteCols ?? t.cols}×${t.remoteRows ?? t.rows}`)
      }
    }
  }

  function start() {
    if (disposed) return
    controller = new AbortController()
    void terminalApi.list(controller.signal).then(data => {
      if (disposed || !Array.isArray(data?.terminals)) return
      const sorted = sortTerminals(data.terminals)
      const selectedId = state.selectedId && sorted.some(t => t.id === state.selectedId)
        ? state.selectedId
        : (sorted[0]?.id ?? null)
      setState({ terminals: sorted, selectedId, error: '' })
    }).catch(() => { /* keep empty until SSE connects */ })

    if (typeof EventSource !== 'undefined') {
      try {
        es = new EventSource(`${BASE}/events`)
        es.addEventListener('snapshot', event => {
          try {
            const data = JSON.parse(event.data)
            if (Array.isArray(data?.terminals)) {
              const sorted = sortTerminals(data.terminals)
              const selectedId = state.selectedId && sorted.some(t => t.id === state.selectedId)
                ? state.selectedId
                : (sorted[0]?.id ?? null)
              setState({ terminals: sorted, selectedId, error: '' })
            }
          } catch { /* ignore malformed frame */ }
        })
        es.addEventListener('meta', event => {
          try { handleMeta(JSON.parse(event.data)) } catch { /* ignore malformed frame */ }
        })
      } catch { /* EventSource unavailable in non-browser VM */ }
    }
  }

  function dispose() {
    disposed = true
    clearTimeout(toastTimer)
    toastTimer = undefined
    controller?.abort()
    controller = undefined
    try { es?.close?.() } catch { /* ignore */ }
    es = undefined
    listeners.clear()
  }

  return {
    start,
    dispose,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    getSnapshot: () => state,
    select: id => setState({ selectedId: id }),
    setPanelActive: active => {
      const next = active === true
      if (state.panelActive !== next) setState({ panelActive: next })
    },
    setFontSize: size => {
      const next = clampFontSize(size)
      saveFontSize(next)
      setState({ fontSize: next })
    },
    upsert,
    remove,
    showToast,
    setError: error => setState({ error: error || '' }),
  }
}
