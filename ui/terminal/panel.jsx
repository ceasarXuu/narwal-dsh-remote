import React, { useRef, useState, useSyncExternalStore } from 'react'
import { terminalApi } from './api.js'
import { measureMaxDesktopDims, TerminalScreen } from './screen.jsx'

export const TERMINAL_PANEL_ID = 'narwal-remote-terminal'

function resolveProjectName(workspaces, workspaceId) {
  if (!workspaceId) return '未分组'
  try {
    const snap = workspaces?.list?.getSnapshot?.()
    const match = snap?.items?.find(item => item?.workspaceId === workspaceId || item?.id === workspaceId)
    if (match?.title) return match.title
    const dir = match?.cwd || match?.path || ''
    if (dir) return dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || workspaceId
  } catch { /* fallback */ }
  return workspaceId
}

function agentBadge(terminal) {
  if (!terminal) return { text: '', isAgent: false }
  if (terminal.state === 'dormant') return { text: '休眠记录', isAgent: false }
  if (terminal.state === 'exited' || terminal.state === 'failed') return { text: '已退出', isAgent: false }
  if (terminal.agentTool) {
    const label = terminal.lastAgentResume?.agentName || terminal.agentTool
    return {
      text: terminal.commandRunning || terminal.turnRunning ? `${label} 工作中` : label,
      isAgent: Boolean(terminal.commandRunning || terminal.turnRunning),
    }
  }
  return { text: terminal.statusSummary || 'Shell', isAgent: false }
}

export function RemoteTerminalPanel({ store, workspaces }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const stageRef = useRef(null)
  const [busy, setBusy] = useState(false)

  const terminal = snap.terminals.find(item => item.id === snap.selectedId) ?? snap.terminals[0] ?? null
  const fontSize = snap.fontSize || 14

  if (!terminal) {
    return <div className="nrt-panel">
      <div className="nrt-stage">
        <div className="nrt-empty">
          <h2>暂无远程终端</h2>
          <p>在左侧任意 Project 的 <strong>···</strong> 菜单中点击 <strong>新建远程终端</strong>，或从手机端新建后在此实时查看与协作。</p>
        </div>
      </div>
      {snap.toast && <div className="nrt-toast">{snap.toast}</div>}
    </div>
  }

  const projectName = resolveProjectName(workspaces, terminal.workspaceId)
  const badge = agentBadge(terminal)
  const cols = Number(terminal.cols) || 52
  const rows = Number(terminal.rows) || 28
  const remoteCols = Number(terminal.remoteCols) || cols
  const remoteRows = Number(terminal.remoteRows) || rows
  const isDesktopTemp = terminal.sizeSource === 'desktop'
  const viewers = Number(terminal.remoteViewerCount) || 0
  const lockedByRemote = viewers > 0
  const isDormant = terminal.state === 'dormant'

  const runAction = async fn => {
    setBusy(true)
    store.setError('')
    try {
      await fn()
    } catch (err) {
      store.setError(err?.message || '操作失败')
    } finally {
      setBusy(false)
    }
  }

  const handleToggleWidth = () => runAction(async () => {
    if (isDesktopTemp) {
      const res = await terminalApi.resize(terminal.id, { mode: 'remote' })
      if (res?.terminal) store.upsert(res.terminal)
      return
    }
    const dims = measureMaxDesktopDims(stageRef.current, fontSize)
    const res = await terminalApi.resize(terminal.id, { mode: 'desktop', cols: dims.cols, rows: dims.rows })
    if (res?.terminal) store.upsert(res.terminal)
    if (res?.lockedByRemote) {
      store.showToast('手机端正在查看中，已保持远程画布宽度')
    }
  })

  const handleRevive = () => runAction(async () => {
    const res = await terminalApi.revive(terminal.id)
    if (res?.terminal) store.upsert(res.terminal)
  })

  const handleResume = () => runAction(async () => {
    const res = await terminalApi.resume(terminal.id)
    if (res?.terminal) store.upsert(res.terminal)
    store.showToast('已发送 Agent 续接命令')
  })

  const handleClose = () => runAction(async () => {
    await terminalApi.close(terminal.id)
    store.remove(terminal.id)
  })

  const handleScreenMeta = payload => {
    if (!payload) return
    if (payload.kind === 'closed') {
      store.remove(payload.terminalId ?? payload.terminal?.id)
      return
    }
    if (payload.terminal) store.upsert(payload.terminal)
  }

  const fitLabel = lockedByRemote
    ? '已锁定远程宽度'
    : (isDesktopTemp ? '恢复远程宽度' : '适应桌面宽度')

  const priorityLabel = isDesktopTemp
    ? `桌面临时宽度 · ${cols}×${rows}`
    : `远程画布优先 · ${remoteCols}×${remoteRows}`

  const rulerRight = isDesktopTemp
    ? `COL ${cols}（桌面临时 · 远程基准 ${remoteCols}）`
    : `COL ${cols}（远程锁定）`

  const footerHint = lockedByRemote
    ? `手机在线查看中（${viewers}）· 桌面端不抢占宽度`
    : (isDesktopTemp ? '手机离线 · 手机重连后将自动切回远程宽度' : '手机离线 · 可临时适应桌面宽度')

  return <div className="nrt-panel">
    <header className="nrt-toolbar">
      <div className="nrt-breadcrumb">
        <span className="nrt-bc-project">{projectName}</span>
        <span className="nrt-bc-sep">/</span>
        <h1 className="nrt-title">{terminal.title || 'Terminal'}</h1>
        {terminal.cwd && <span className="nrt-cwd-pill" title={terminal.cwd}>{terminal.cwd}</span>}
        <span className={badge.isAgent ? 'nrt-agent-pill' : 'nrt-agent-pill shell'}>{badge.text}</span>
      </div>
      <div className="nrt-toolbar-right">
        <span className={isDesktopTemp ? 'nrt-priority-pill desktop-temp' : 'nrt-priority-pill'}>
          <span className="nrt-priority-dot" />
          <span>{priorityLabel}</span>
        </span>
        <div className="nrt-zoom-ctrl" title="仅调整桌面端显示字号，不改变终端 PTY 列数">
          <button
            type="button"
            aria-label="缩小字号"
            disabled={fontSize <= 12}
            onClick={() => store.setFontSize(fontSize - 1)}
          >−</button>
          <span className="nrt-zoom-val">{fontSize}px</span>
          <button
            type="button"
            aria-label="放大字号"
            disabled={fontSize >= 18}
            onClick={() => store.setFontSize(fontSize + 1)}
          >+</button>
        </div>
        <button
          type="button"
          className="nrt-btn"
          disabled={busy || lockedByRemote}
          onClick={handleToggleWidth}
        >{fitLabel}</button>
        {terminal.lastAgentResume && !isDormant && (
          <button type="button" className="nrt-btn" disabled={busy} onClick={handleResume}>续接 Agent</button>
        )}
        <button type="button" className="nrt-btn danger" disabled={busy} onClick={handleClose}>关闭</button>
      </div>
    </header>

    <section className="nrt-stage" ref={stageRef}>
      {snap.error && <div className="nrt-error" role="alert">{snap.error}</div>}
      <div className={isDesktopTemp ? 'nrt-canvas-frame desktop-temp' : 'nrt-canvas-frame'}>
        {isDormant && (
          <div className="nrt-dormant-banner">
            <span>该终端在 DSH 重启后处于休眠状态，以下为上次保存的历史输出。</span>
            <button type="button" className="nrt-btn" disabled={busy} onClick={handleRevive}>唤醒并继续</button>
          </div>
        )}
        <div className="nrt-ruler">
          <span>COL 1</span>
          <span className="nrt-ruler-track" />
          <span>{rulerRight}</span>
        </div>
        <TerminalScreen
          terminal={terminal}
          fontSize={fontSize}
          onMeta={handleScreenMeta}
          onError={msg => store.setError(msg)}
        />
        <div className="nrt-footer">
          <span>{`${cols} 列 × ${rows} 行 · ${isDesktopTemp ? '桌面临时' : '远程优先'} · 显示字号 ${fontSize}px`}</span>
          <span className="nrt-hint">{footerHint}</span>
        </div>
      </div>
    </section>

    {snap.toast && <div className="nrt-toast">{snap.toast}</div>}
  </div>
}
