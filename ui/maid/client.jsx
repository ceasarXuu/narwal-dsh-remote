import React, { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'

const { Button, IconChecklistOutlineRegular, Tag, TextShimmer } = Primitives
import { api } from './api.js'
import { MaidAvatar, observeMaidProfile } from './avatar.jsx'
import { ConversationAvatars } from './conversation-avatar.jsx'
import { registerMaidConversationHeader } from './conversation-header.jsx'
import { MaidDock } from './notebook.jsx'
import { registerMaidSidebar } from './sidebar-notebook.jsx'
import css from './style.css'
import memoryCss from './memory.css'

export const inject = ['slots', 'sessions', 'workspaces', 'uiConversation', 'uiWorkspace', 'sidebarRight', 'sidebarRightTabs']

const activityView = '@ceasarxuu/dsh-maid/activity'
const emptyAttention = { count: 0, sessionId: undefined }

function observeAttention(ctx) {
  let current = emptyAttention
  const listeners = new Set()
  function publish(next) {
    if (next.sessionId === current.sessionId && next.count === current.count) return
    current = next
    for (const listener of listeners) listener()
  }
  ctx.effect(() => {
    const controller = new AbortController()
    let timer
    async function poll() {
      try {
        const next = await api('attention', { signal: controller.signal })
        if (!controller.signal.aborted) publish(next)
      } catch {
        // Retain the known session scope while the Host reconnects.
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 4000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, 'maid: identity')
  const subscribe = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  return { subscribe, getSnapshot: () => current, setSessionId: sessionId => publish({ ...current, sessionId }) }
}

function OpenConversation({ open, useProfile }) {
  const { name } = useProfile()
  const displayName = name || 'Narwal'
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    void open(controller.signal).catch(error => {
      if (!controller.signal.aborted) setError(error.message)
    })
    return () => controller.abort()
  }, [open, attempt])
  return <div className="maid-native-opening">
    {error ? <><p role="alert">{error}</p><Button onClick={() => setAttempt(value => value + 1)}>重试</Button></>
      : (TextShimmer ? <TextShimmer active>{`正在打开 ${displayName}…`}</TextShimmer> : <span>{`正在打开 ${displayName}…`}</span>)}
  </div>
}

export function apply(ctx) {
  const attention = observeAttention(ctx)
  const profile = observeMaidProfile(ctx)
  const useAttention = () => useSyncExternalStore(attention.subscribe, attention.getSnapshot)
  const register = (name, options, component) =>
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, ...options }, component)), 'maid: ' + name)
  registerMaidConversationHeader(ctx, useAttention, profile, register)
  const openNotebook = registerMaidSidebar(ctx, register, useAttention, attention)
  const open = async signal => {
    const { sessionId } = await api('conversation', { body: {}, signal })
    signal.throwIfAborted()
    attention.setSessionId(sessionId)
    const isKnown = () => Object.hasOwn(ctx.sessions.list.getSnapshot().byId, sessionId)
    // The first refresh can join a read that began before the Host created Maid.
    for (let attempt = 0; attempt < 2 && !isKnown(); attempt++) {
      signal.throwIfAborted()
      await ctx.sessions.refresh()
    }
    signal.throwIfAborted()
    if (!isKnown()) throw new Error(`DSH 尚未载入 ${profile.getSnapshot().name || 'Narwal'} 会话，请重试。`)
    const workspaceState = ctx.workspaces.list.getSnapshot()
    // The Host can finish restoring Maid before the archive update reaches this window.
    if (workspaceState.phase !== 'ready' || workspaceState.archivedSessionIds.includes(sessionId)) {
      await ctx.uiWorkspace.unarchiveSession(sessionId)
      signal.throwIfAborted()
    }
    const removed = ctx.sessions.binding(sessionId)?.session.getSnapshot().removed
    ctx.uiWorkspace.openSession(sessionId)
    // DSH keeps a removed flag for the whole Client binding, even after the Host resumes it.
    // Navigation saves the restored session before a renderer reload releases the stale binding.
    if (removed) window.location.reload()
  }
  ctx.effect(() => {
    const tag = document.createElement('style')
    const baseCss = css + memoryCss
    tag.textContent = baseCss
    document.head.append(tag)
    let hiddenSessionId
    function update() {
      const { sessionId } = attention.getSnapshot()
      if (sessionId === hiddenSessionId) return
      hiddenSessionId = sessionId
      tag.textContent = baseCss + (sessionId
        ? `\n[data-sidebar-list-area] [data-row-key="${CSS.escape('session:' + sessionId)}"] { display: none !important; }`
        : '')
    }
    const unsubscribe = attention.subscribe(update)
    update()
    return () => { unsubscribe(); tag.remove() }
  }, 'maid: layout')
  // An active view keeps the native composer out of the workspace picker, even before Maid's first message.
  ctx.effect(() => ctx.uiConversation.views.register({
    target: activityView,
    create: () => ({ empty: true, replace: () => true, apply: () => true }),
    isActive: ready => ready === true,
  }), 'maid: conversation activity')
  register('main', { key: 'maid' }, () => <OpenConversation open={open} useProfile={profile.useProfile} />)
  ctx.effect(() => {
    let currentName = profile.getSnapshot().name || 'Narwal'
    let disposeSlot
    const mountEntry = () => {
      disposeSlot?.()
      disposeSlot = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'maid',
        order: -10,
        label: () => currentName,
      }, () => {
        const { count } = useAttention()
        const { name, version } = profile.useProfile()
        return <span className="maid-native-entry">
          <MaidAvatar name={name || 'Narwal'} version={version} size={18} />
          {count > 0 && <Tag tone="warning" className="maid-native-count"><span aria-label={count + ' 件事待你处理'}>{count > 9 ? '9+' : count}</span></Tag>}
        </span>
      }))
    }
    mountEntry()
    const unsubscribe = profile.subscribe(() => {
      const nextName = profile.getSnapshot().name || 'Narwal'
      if (nextName === currentName) return
      currentName = nextName
      mountEntry()
    })
    return () => {
      unsubscribe()
      disposeSlot?.()
    }
  }, 'maid: sidebar.panellist')
  register('conversation.input.right', { id: 'maid-notebook', order: 5 }, ({ sessionId }) => {
    const attention = useAttention()
    if (sessionId !== attention.sessionId) return null
    return <Button size="sm" variant="toolbar" icon={<IconChecklistOutlineRegular size={16} />} onClick={openNotebook}>记事本</Button>
  })
  register('conversation.input.dock', { id: 'maid-activity', order: 5 }, ({ sessionId }) => {
    const isMaid = useAttention().sessionId === sessionId
    useLayoutEffect(() => {
      if (isMaid) ctx.uiConversation.binding(sessionId).activate(activityView)
    }, [isMaid, sessionId])
    return isMaid ? <>
      <ConversationAvatars useProfile={profile.useProfile} />
      <MaidDock openNotebook={openNotebook} />
    </> : null
  })
}
