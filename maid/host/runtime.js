import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { createSessionMessages, openPreferences } from './preferences.js'
import { InputError, required } from './store.js'

function expandHomePath(rawPath) {
  const trimmed = rawPath.trim()
  if (!trimmed) throw new InputError('工作区路径不能为空。')
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return homedir() + trimmed.slice(1)
  }
  return trimmed
}

function parseOptionalModelSelection(input) {
  const hasProvider = input?.provider !== undefined && input?.provider !== ''
  const hasModel = input?.model !== undefined && input?.model !== ''
  const hasEffort = input?.reasoningEffort !== undefined && input?.reasoningEffort !== ''
  if (!hasProvider && !hasModel && !hasEffort) return undefined
  if (!hasProvider || !hasModel) {
    throw new InputError('指定模型时必须同时提供 provider 和 model。')
  }
  const provider = required(input.provider, 'provider', 120)
  const model = required(input.model, 'model', 200)
  const reasoningEffort = hasEffort ? required(input.reasoningEffort, 'reasoningEffort', 60) : undefined
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

const CONCURRENCY = 3
const DELIVERY_RETRIES = 2
const STANDARD_PRESET = 'standard'
const FALLBACK_PRESET = 'ptc'
const now = () => Date.now()
const sessionId = () => 'session-' + randomUUID()
const textContent = content => content.filter(block => block.type === 'text').map(block => block.text).join('\n')
const job = (target, text, mode = 'queue', id = randomUUID()) =>
  ({ id, target, text, mode, at: now(), delivered: false, error: '' })
const addEvent = (task, text) => task.history.push({ id: randomUUID(), at: now(), text })
const addNotice = (task, kind, text) => {
  task.notices ??= []
  task.notices.push({ id: randomUUID(), at: now(), text, taskId: task.id, kind })
}

function resolveWorkspaceDirectory(registry, workspace) {
  if (!workspace || typeof workspace !== 'object') return ''
  if (typeof workspace.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId) {
    try {
      const dir = registry?.environments?.mainDirectory?.(workspace.defaultEnvironmentId)
      if (typeof dir === 'string' && dir) return dir
    } catch { /* fall back to legacy workspace.path */ }
  }
  return typeof workspace.path === 'string' ? workspace.path : ''
}

function logWarn(ctx, message) {
  if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
  else if (typeof ctx?.logger === 'function') ctx.logger('narwal-server')?.warn?.(message)
}

export function createRuntime(ctx, { store, persona, memory, profile }) {
  const main = store.read().sessionId
  const closing = new AbortController()
  const active = new Map()
  const callbacks = new Set()
  const opening = new Map()
  let driving = false
  let timer
  let schedules
  const preferences = openPreferences(store)
  const sendSessionMessage = createSessionMessages({ ctx, store, settings: preferences.settings, signal: closing.signal })

  function background(operation, label) {
    if (closing.signal.aborted) return
    const pending = Promise.resolve().then(operation).catch(error => logWarn(ctx, 'Narwal ' + label + ': ' + error.message))
    callbacks.add(pending)
    void pending.finally(() => callbacks.delete(pending))
  }

  function workspaces() {
    return ctx.workspaceRegistry.list().map(item => ({
      id: item.id,
      title: item.title || resolveWorkspaceDirectory(ctx.workspaceRegistry, item) || item.id,
    }))
  }

  function belongs(id) {
    return id === main || store.read().tasks.some(task => task.sessionId === id)
  }

  async function workspaceSessions(id, signal) {
    const { items } = await ctx.sessionController.list({}, signal)
    if (typeof id === 'string' && id.trim()) {
      const workspaceId = id.trim()
      const workspace = ctx.workspaceRegistry.get(workspaceId)
      if (!workspace) throw new InputError('找不到所选项目。')
      const members = new Set(workspace.sessionIds)
      return items.filter(item => members.has(item.sessionId) && !item.blank).slice(0, 50).map(item => ({
        id: item.sessionId,
        title: item.projections?.values.title ?? item.sessionId,
        workspaceId,
        status: item.running ? 'running' : item.agentAvailable ? 'idle' : 'inactive',
      }))
    }
    const ownerMap = new Map()
    for (const workspace of ctx.workspaceRegistry.list()) {
      for (const sessionId of workspace.sessionIds ?? []) {
        if (!ownerMap.has(sessionId)) ownerMap.set(sessionId, workspace.id)
      }
    }
    return items.filter(item => item.sessionId !== main && !item.blank).slice(0, 50).map(item => ({
      id: item.sessionId,
      title: item.projections?.values.title ?? item.sessionId,
      workspaceId: ownerMap.get(item.sessionId) ?? null,
      status: item.running ? 'running' : item.agentAvailable ? 'idle' : 'inactive',
    }))
  }

  function readTask(id, state = store.read()) {
    const task = state.tasks.find(item => item.id === id)
    if (!task) throw new InputError('找不到这项任务。')
    return task
  }

  async function events(id, signal) {
    const live = ctx.sessions.get(id)
    if (live) return live.snapshotEvents()
    if (!await ctx.sessionPersistence.stat(id)) return []
    const combinedSignal = signal ? AbortSignal.any([closing.signal, signal]) : closing.signal
    if (typeof ctx.sessionQuery?.observeSession === 'function') {
      const view = await ctx.sessionQuery.observeSession(id, { signal: combinedSignal, projectionMode: 'none' })
      try { return [...view.events] } finally { view[Symbol.dispose]() }
    }
    if (typeof ctx.sessionPersistence?.open === 'function') {
      const handle = await ctx.sessionPersistence.open(id, 'read', { signal: combinedSignal })
      try {
        const result = []
        let cursor = handle.inheritedEventCount ?? 0
        while (true) {
          const slice = await handle.read(cursor, 256, { signal: combinedSignal })
          const batch = slice?.events ?? []
          if (!batch.length) break
          result.push(...batch)
          cursor = (batch.at(-1)?.seq ?? cursor) + 1
          if (batch.length < 256) break
        }
        return result
      } finally { await handle.close() }
    }
    return []
  }

  function extractReadableMessageText(content, { isAssistant = false } = {}) {
    if (!Array.isArray(content)) return ''
    const textParts = []
    let hasImage = false
    let hasFile = false
    const toolNames = []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        textParts.push(block.text.trim())
      } else if (block.type === 'image') {
        hasImage = true
      } else if (block.type === 'file') {
        hasFile = true
      } else if (isAssistant && (block.type === 'tool-call' || block.type === 'tool_use')) {
        if (typeof block.name === 'string' && block.name.trim()) toolNames.push(block.name.trim())
      }
    }
    const labels = []
    if (hasImage) labels.push('[图片]')
    if (hasFile) labels.push('[文件]')
    if (textParts.length) {
      return labels.length ? textParts.join('\n') + ' ' + labels.join(' ') : textParts.join('\n')
    }
    if (labels.length) return labels.join(' ')
    if (isAssistant && toolNames.length) return '[调用工具: ' + [...new Set(toolNames)].join(', ') + ']'
    return ''
  }

  function truncateMessageText(text, maxChars = 1500) {
    return text.length > maxChars ? text.slice(0, maxChars) + '…' : text
  }

  function resolveSessionTitle(id, log, fallback) {
    const fromLog = Array.isArray(log)
      ? log.findLast(event => event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim())?.data?.title?.trim()
      : ''
    if (fromLog) return fromLog
    try {
      const live = ctx.sessions.get(id)
      const projections = ctx.get?.('sessionProjections')
      if (live && typeof projections?.snapshot === 'function') {
        const title = projections.snapshot(live, ['title'])?.values?.title
        if (typeof title === 'string' && title.trim()) return title.trim()
      }
      if (live?.header && typeof projections?.getProjectionsFromCache === 'function') {
        const title = projections.getProjectionsFromCache(live.header, ['title'])?.values?.title
        if (typeof title === 'string' && title.trim()) return title.trim()
      }
    } catch { /* fall back */ }
    if (typeof fallback === 'string' && fallback.trim()) return fallback.trim()
    return id
  }

  function formatDispatchCompletionNotice({ sessionId: targetId, title, status, replyPreview, errorMessage }) {
    const statusLabel = status === 'completed' ? '已完成'
      : status === 'error' ? '执行失败'
        : status === 'aborted' ? '已中断'
          : status
    const summaryText = status === 'error' && errorMessage
      ? errorMessage + (replyPreview ? '\n' + replyPreview : '')
      : (replyPreview || '（无正文回复）')
    return [
      '[会话完成通知]',
      `你发往会话「${title}」（sessionId: ${targetId}）的对话已结束。`,
      `- 状态：${statusLabel}（${status}）`,
      `- 回复摘要：${summaryText}`,
      '（如需查看完整对话内容，可调用 maid_read_session。请简要向用户同步结果或按原计划继续推进；不要对同一条完成通知重复发回原会话。）',
    ].join('\n')
  }

  async function trackDispatch({ sessionId: targetId, requestId, title, promptPreview, afterSeq }) {
    await store.mutate(state => {
      state.dispatches = Array.isArray(state.dispatches) ? state.dispatches : []
      state.dispatches.push({
        id: randomUUID(),
        sessionId: targetId,
        requestId,
        title: title || targetId,
        promptPreview: promptPreview || '',
        afterSeq: Number.isFinite(afterSeq) ? afterSeq : -1,
        createdAt: now(),
        notified: false,
      })
      const pending = state.dispatches.filter(item => !item.notified)
      const done = state.dispatches.filter(item => item.notified).slice(-20)
      state.dispatches = [...pending, ...done]
    })
  }

  async function confirmDispatches(target, log) {
    const waiting = (store.read().dispatches ?? []).filter(item => item.sessionId === target && !item.notified)
    if (!waiting.length || !Array.isArray(log) || !log.length) return
    const matches = []
    for (const item of waiting) {
      const matchedUser = log.find(event =>
        event.seq > item.afterSeq
        && event.type === 'user/message'
        && (event.data?.source?.rpcId === item.requestId || event.data?.id === item.requestId))
      let anchorSeq = item.afterSeq
      if (matchedUser) {
        anchorSeq = matchedUser.seq
      } else {
        const earlierOtherUser = log.some(event =>
          event.seq > item.afterSeq
          && event.type === 'user/message'
          && typeof event.data?.source?.rpcId === 'string'
          && event.data.source.rpcId.length > 0
          && event.data.source.rpcId !== item.requestId)
        if (earlierOtherUser) continue
      }
      const turnEnd = log.find(event => event.seq > anchorSeq && event.type === 'turn/end')
      if (!turnEnd) continue
      const reasonKind = turnEnd.data?.reason?.kind
      const status = reasonKind === 'error' ? 'error'
        : (reasonKind === 'cancelled' || reasonKind === 'aborted' || reasonKind === 'interrupted') ? 'aborted'
          : 'completed'
      const errorMessage = typeof turnEnd.data?.reason?.error?.message === 'string'
        ? turnEnd.data.reason.error.message.trim().slice(0, 500)
        : ''
      let replyPreview = ''
      for (let i = log.length - 1; i >= 0; i--) {
        const ev = log[i]
        if (ev.seq <= anchorSeq || ev.seq > turnEnd.seq) continue
        if (ev.type !== 'assistant/message' || ev.surfaceOp === 'delta' || ev.data?.interrupted === true) continue
        const text = extractReadableMessageText(ev.data?.message?.content, { isAssistant: true })
        if (text) {
          replyPreview = truncateMessageText(text, 500)
          break
        }
      }
      const title = resolveSessionTitle(target, log, item.title)
      matches.push({
        id: item.id,
        status,
        noticeText: formatDispatchCompletionNotice({
          sessionId: target,
          title,
          status,
          replyPreview,
          errorMessage,
        }),
      })
    }
    if (!matches.length) return
    let enqueued = 0
    await store.mutate(state => {
      state.dispatches = Array.isArray(state.dispatches) ? state.dispatches : []
      for (const match of matches) {
        const saved = state.dispatches.find(item => item.id === match.id)
        if (!saved || saved.notified) continue
        saved.notified = true
        saved.completedAt = now()
        saved.status = match.status
        state.inputs.push(job(main, match.noticeText, 'queue'))
        enqueued += 1
      }
      const pending = state.dispatches.filter(item => !item.notified)
      const done = state.dispatches.filter(item => item.notified).slice(-20)
      state.dispatches = [...pending, ...done]
    })
    if (enqueued > 0) wake()
  }

  async function messageSession(target, text, callerId) {
    const afterSeq = typeof target === 'string' && target.trim()
      ? ((await events(target.trim()).catch(() => [])).at(-1)?.seq ?? -1)
      : -1
    const res = await sendSessionMessage(target, text, callerId)
    await trackDispatch({
      sessionId: res.sessionId,
      requestId: res.requestId,
      title: resolveSessionTitle(res.sessionId, []),
      promptPreview: String(text ?? '').trim().slice(0, 160),
      afterSeq,
    })
    const live = ctx.sessions.get(res.sessionId)
    if (!live || await ctx.sessions.flush(live)) {
      await confirmDispatches(res.sessionId, await events(res.sessionId).catch(() => []))
    }
    return { sessionId: res.sessionId, accepted: res.accepted }
  }

  async function readSession(input, signal) {
    const id = required(input?.sessionId, '会话 ID', 120)
    if (id === main) throw new InputError('当前会话就是助理 Bot 对话，无需重复读取。')
    const rawLimit = Number(input?.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(60, Math.max(1, Math.floor(rawLimit))) : 20
    const live = ctx.sessions.get(id)
    const stat = live ? null : await ctx.sessionPersistence.stat(id)
    if (!live && !stat) throw new InputError('找不到这个会话。')
    const log = await events(id, signal)
    const workspaceId = ctx.workspaceRegistry.list().find(w => w.sessionIds?.includes(id))?.id ?? null
    const archived = Boolean(ctx.workspaceRegistry.archivedSessionIds?.includes(id))
    const running = ctx.agents.get(id)?.status === 'running'
    let title = resolveSessionTitle(id, log, '')
    if (!title || title === id) {
      try {
        const projections = ctx.get?.('sessionProjections')
        const header = live?.header ?? stat?.header
        if (header && typeof projections?.getProjectionsFromCache === 'function') {
          title = projections.getProjectionsFromCache(header, ['title'])?.values?.title || id
        }
      } catch { /* fall back to session id */ }
    }
    if (!title || typeof title !== 'string') title = id

    const ordered = []
    const byKey = new Map()
    for (const event of log) {
      if (event.type === 'user/message') {
        const kind = event.data?.source?.kind
        if (kind && kind !== 'user' && kind !== 'schedule') continue
        const text = extractReadableMessageText(event.data?.content)
        if (!text) continue
        const key = 'user:' + (event.data?.source?.rpcId || event.data?.id || event.seq)
        if (byKey.has(key)) continue
        const entry = { role: 'user', text: truncateMessageText(text), at: event.time ?? null }
        byKey.set(key, entry)
        ordered.push(entry)
      } else if (event.type === 'assistant/message') {
        if (event.surfaceOp === 'delta' || event.data?.interrupted === true) continue
        const text = extractReadableMessageText(event.data?.message?.content, { isAssistant: true })
        if (!text) continue
        const msgId = event.data?.message?.id
        const entry = { role: 'assistant', text: truncateMessageText(text), at: event.time ?? null }
        if (msgId) {
          const key = 'assistant:' + msgId
          const existingIndex = byKey.get(key)
          if (typeof existingIndex === 'number') {
            ordered[existingIndex] = entry
            continue
          }
          byKey.set(key, ordered.length)
        }
        ordered.push(entry)
      }
    }

    const totalMessages = ordered.length
    const sliced = ordered.slice(Math.max(0, totalMessages - limit))
    const selectedReversed = []
    let budget = 16000
    for (let i = sliced.length - 1; i >= 0; i--) {
      const msg = sliced[i]
      if (selectedReversed.length > 0 && msg.text.length > budget) break
      selectedReversed.push(msg)
      budget -= msg.text.length
    }
    const messages = selectedReversed.reverse()
    return {
      sessionId: id,
      title,
      workspaceId,
      running,
      archived,
      totalMessages,
      returnedMessages: messages.length,
      truncated: messages.length < totalMessages,
      messages,
    }
  }

  function ensureSession(id) {
    if (opening.has(id)) return opening.get(id)
    const operation = openSession(id).finally(() => opening.delete(id))
    opening.set(id, operation)
    return operation
  }

  function desiredMainTitle() {
    const raw = profile?.read?.()?.name
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'Narwal'
  }

  async function syncMainSessionTitle(sessionArg) {
    const session = sessionArg ?? ctx.sessions.get(main)
    if (!session) return false
    const botName = desiredMainTitle()
    const sessionTitle = ctx.get?.('sessionTitle')
    if (typeof sessionTitle?.rename !== 'function') return false
    let currentTitle
    try {
      currentTitle = ctx.get?.('sessionProjections')?.snapshot?.(session, ['title'])?.values?.title
    } catch { /* Proceed to rename if projection snapshot is unavailable. */ }
    if (currentTitle === botName) return false
    sessionTitle.rename(session, botName)
    await ctx.sessions.flush(session).catch(() => {})
    return true
  }

  async function openSession(id) {
    closing.signal.throwIfAborted()
    if (ctx.sessions.get(id) || await ctx.sessionPersistence.stat(id)) return
    const task = store.read().tasks.find(item => item.sessionId === id)
    if (task?.workspaceId && !workspaces().some(item => item.id === task.workspaceId)) {
      throw new InputError('任务绑定的工作区已不可用。')
    }
    const location = task?.workspaceId ? { workspaceId: task.workspaceId } : { cwd: store.root }
    const result = await ctx.sessionController.create({
      sessionId: id, ...location,
      ...(id === main && ctx.get?.('agentPresets') ? { agentPreset: STANDARD_PRESET } : {}),
    })
    if (result.sessionId !== id) throw new Error('DSH 返回了不同的会话 ID。')
    if (task?.modelSelection) {
      await setSessionModel({ sessionId: id, ...task.modelSelection })
    }
    const session = ctx.sessions.get(id)
    if (session && id === main) await syncMainSessionTitle(session)
    if (session && !await ctx.sessions.flush(session)) throw new Error('DSH 会话尚未写入磁盘。')
  }

  async function modelCatalog() {
    const controller = (() => {
      try { return ctx.get?.('modelController') ?? null } catch { return null }
    })()
    let catalog
    if (typeof controller?.catalog === 'function') {
      catalog = await controller.catalog()
    } else if (typeof ctx.sessionController?.modelCatalog === 'function') {
      catalog = await ctx.sessionController.modelCatalog()
    } else {
      throw new InputError('当前 DSH 版本不支持查询模型目录。')
    }
    return {
      default: catalog?.default ?? null,
      groups: (Array.isArray(catalog?.groups) ? catalog.groups : []).map(group => ({
        id: group.id,
        name: group.name,
        models: (Array.isArray(group.models) ? group.models : []).map(model => ({
          id: model.id,
          name: model.name,
          ...(Array.isArray(model.reasoning?.efforts) && model.reasoning.efforts.length > 0
            ? {
                reasoningEfforts: model.reasoning.efforts.map(e => e.id),
                ...(model.reasoning.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}),
              }
            : {}),
        })),
      })),
    }
  }

  async function createWorkspace(input) {
    const path = expandHomePath(required(input?.path, '工作区路径', 500))
    const title = typeof input?.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : undefined
    const wc = (() => {
      try { return ctx.get?.('workspaceController') ?? null } catch { return null }
    })()
    let id
    let wsTitle
    let created = false
    if (typeof wc?.create === 'function') {
      const res = await wc.create({ path })
      const ws = res?.workspace ?? res
      id = ws?.workspaceId ?? ws?.id
      wsTitle = ws?.title
      created = Boolean(res?.created)
    } else {
      const existing = await ctx.workspaceRegistry.resolveByPath?.(path)
      if (existing) {
        id = existing.id ?? existing.workspaceId
        wsTitle = existing.title
        created = false
      } else {
        const ws = await ctx.workspaceRegistry.create(path)
        id = ws?.id ?? ws?.workspaceId
        wsTitle = ws?.title
        created = true
      }
    }
    if (!id) throw new Error('DSH 未返回有效的工作区 ID。')
    if (title && title !== wsTitle) {
      if (typeof wc?.rename === 'function') {
        await wc.rename({ workspaceId: id, title })
      } else {
        const regWs = ctx.workspaceRegistry.get?.(id)
        if (typeof regWs?.setTitle === 'function') await regWs.setTitle(title)
      }
      wsTitle = title
    }
    return { id, title: wsTitle || path, path, created }
  }

  async function setSessionModel(input) {
    const id = required(input?.sessionId, '会话 ID', 120)
    const selection = parseOptionalModelSelection(input)
    if (!selection) throw new InputError('必须同时提供 provider 和 model。')
    if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) {
      throw new InputError('目标会话已归档，请先取消归档。')
    }
    if (typeof ctx.sessionController?.selectModel !== 'function') {
      throw new InputError('当前 DSH 版本不支持切换会话模型。')
    }
    let result
    try {
      result = await ctx.sessionController.selectModel({ sessionId: id, ...selection })
    } catch (error) {
      if (error?.code === 'session/not-found') throw new InputError('找不到这个会话。')
      throw error
    }
    const live = ctx.sessions.get(id)
    if (live) await ctx.sessions.flush(live).catch(() => {})
    return { sessionId: id, selected: result?.selected ?? selection }
  }

  async function createSession(input) {
    const workspaceId = typeof input?.workspaceId === 'string' && input.workspaceId.trim()
      ? input.workspaceId.trim()
      : undefined
    if (workspaceId && !ctx.workspaceRegistry.get(workspaceId)) {
      throw new InputError('找不到所选工作区。')
    }
    const title = typeof input?.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : undefined
    const prompt = typeof input?.prompt === 'string' && input.prompt.trim() ? input.prompt.trim().slice(0, 16000) : undefined
    const modelSelection = parseOptionalModelSelection(input)
    const created = await ctx.sessionController.create({ ...(workspaceId ? { workspaceId } : {}) })
    const id = created?.sessionId
    if (!id) throw new Error('DSH 未返回有效的会话 ID。')
    if (title) {
      if (typeof ctx.sessionController?.rename === 'function') {
        await ctx.sessionController.rename({ sessionId: id, title })
      } else {
        const sessionTitle = (() => {
          try { return ctx.get?.('sessionTitle') ?? null } catch { return null }
        })()
        const live = ctx.sessions.get(id)
        if (live && typeof sessionTitle?.rename === 'function') sessionTitle.rename(live, title)
      }
    }
    let selectedModel = null
    if (modelSelection) {
      selectedModel = (await setSessionModel({ sessionId: id, ...modelSelection })).selected
    }
    const liveAfter = ctx.sessions.get(id)
    if (liveAfter) await ctx.sessions.flush(liveAfter).catch(() => {})
    if (prompt) {
      const requestId = randomUUID()
      await ctx.sessionController.prompt({
        sessionId: id,
        requestId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, closing.signal)
      const livePrompted = ctx.sessions.get(id)
      if (livePrompted) await ctx.sessions.flush(livePrompted).catch(() => {})
      await trackDispatch({
        sessionId: id,
        requestId,
        title: title ?? id,
        promptPreview: prompt.slice(0, 160),
        afterSeq: -1,
      })
      await confirmDispatches(id, await events(id).catch(() => []))
    }
    return {
      sessionId: id,
      workspaceId: workspaceId ?? null,
      title: title ?? null,
      modelSelection: selectedModel,
      prompted: Boolean(prompt),
    }
  }

  async function resolveMainConversation() {
    await ensureSession(main)
    const result = await ctx.sessionController.resolveAgent(main)
    if (result.error) throw result.error
    const presets = ctx.get?.('agentPresets')
    if (presets && presets.presetForSession(result.agent.session) !== STANDARD_PRESET) {
      let selected = false
      try {
        await presets.select(result.agent, STANDARD_PRESET)
        selected = true
      } catch (error) {
        if (error?.code === 'agent-preset/locked') {
          // DSH locks the preset after the first turn. Keep the existing session and its history.
          await syncMainSessionTitle(result.agent.session).catch(() => {})
          return { sessionId: main }
        }
        if (error?.code !== 'agent-preset/not-found') throw error
        // DSH 0.4.1+ may omit the 'standard' preset; fall back to 'ptc' or keep the session default.
        if (presets.presetForSession(result.agent.session) !== FALLBACK_PRESET) {
          try {
            await presets.select(result.agent, FALLBACK_PRESET)
            selected = true
          } catch (fallbackError) {
            if (fallbackError?.code === 'agent-preset/locked') {
              await syncMainSessionTitle(result.agent.session).catch(() => {})
              return { sessionId: main }
            }
            if (fallbackError?.code !== 'agent-preset/not-found') throw fallbackError
            logWarn(ctx, 'Narwal agent presets standard/ptc unavailable; keeping session default preset')
          }
        }
      }
      if (selected && !await ctx.sessions.flush(result.agent.session)) throw new Error('Narwal 模式尚未写入磁盘。')
    }
    await syncMainSessionTitle(result.agent.session).catch(() => {})
    return { sessionId: main }
  }

  async function deliver(input) {
    try {
      if (input.target === main) await resolveMainConversation()
      else await ensureSession(input.target)
      closing.signal.throwIfAborted()
      if (input.target !== main && !store.read().tasks.some(task => task.sessionId === input.target && task.status === 'running')) return
      const result = await ctx.sessionController.prompt({
        sessionId: input.target, requestId: input.id, mode: input.mode,
        content: [{ type: 'text', text: input.text }],
      }, closing.signal)
      if (!result.accepted) throw new Error('DSH 尚未接收该消息。')
      if (store.read().tasks.some(task => task.sessionId === input.target && task.status === 'cancelled')) stopSession(input.target)
      const session = ctx.sessions.get(input.target)
      if (!session || !await ctx.sessions.flush(session)) throw new Error('DSH 尚未保存该消息。')
      await store.mutate(state => {
        const saved = state.inputs.find(item => item.id === input.id)
        if (saved) Object.assign(saved, { delivered: true, error: '' })
        if (input.target !== main) state.inputs = state.inputs.filter(item => item.id !== input.id)
      })
    } catch (error) {
      if (closing.signal.aborted) return
      await store.mutate(state => {
        const saved = state.inputs.find(item => item.id === input.id)
        if (!saved) return
        saved.attempts = (saved.attempts ?? 0) + 1
        const retry = !(error instanceof InputError) && saved.attempts <= DELIVERY_RETRIES
        if (retry) saved.retryAt = now() + 1200 * 2 ** (saved.attempts - 1)
        else saved.error = error.message
        const task = state.tasks.find(item => item.sessionId === input.target)
        if (task && task.status === 'running') {
          task.status = retry ? 'queued' : 'blocked'
          if (retry) return
          addEvent(task, '消息待重新投递。' + error.message)
        }
      })
    }
  }

  function wake() {
    if (driving || closing.signal.aborted) return
    driving = true
    background(async () => {
      try {
        const state = store.read()
        const seen = new Set()
        const workers = new Set([...active.keys()].filter(id => id !== main))
        for (const task of state.tasks) {
          if (task.status === 'running') workers.add(task.sessionId)
        }
        for (const input of state.inputs) {
          if (input.delivered || input.error || seen.has(input.target)) continue
          seen.add(input.target)
          if (input.retryAt > now() || active.has(input.target)) continue
          if (input.target !== main) {
            if (workers.size >= CONCURRENCY || ctx.agents.get(input.target)?.status === 'running'
              || !state.tasks.some(task => task.sessionId === input.target && task.status === 'queued')) continue
            workers.add(input.target)
          }
          const run = Promise.resolve().then(async () => {
            if (input.target !== main) {
              const status = await store.mutate(state => {
                const task = state.tasks.find(item => item.sessionId === input.target)
                if (task?.status !== 'queued') return false
                task.status = 'running'
                return true
              })
              if (!status) return
            }
            await deliver(input)
          }).catch(error => logWarn(ctx, 'Narwal 投递失败：' + error.message)).finally(() => {
            active.delete(input.target)
            wake()
          })
          active.set(input.target, run)
        }
      } finally {
        driving = false
      }
    }, '投递')
  }

  async function submit({ id, text, mode }) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new InputError('消息 ID 无效。')
    text = required(text, '消息', 32000)
    if (!['queue', 'steer'].includes(mode)) throw new InputError('消息发送方式无效。')
    await store.mutate(state => {
      const previous = state.inputs.find(item => item.id === id)
      if (previous) {
        if (previous.target !== main || previous.text !== text || previous.mode !== mode) throw new InputError('消息 ID 已使用。')
        if (previous.error) Object.assign(previous, { error: '', attempts: 0, retryAt: 0 })
      } else state.inputs.push(job(main, text, mode, id))
    })
    wake()
  }

  async function taskCreate(input, origin) {
    const title = required(input.title, '任务名称', 120)
    const goal = required(input.goal, '任务目标', 12000)
    const workspaceId = input.workspaceId || null
    if (workspaceId && !workspaces().some(item => item.id === workspaceId)) throw new InputError('找不到所选项目。')
    const modelSelection = parseOptionalModelSelection(input)
    const result = await store.mutate(state => {
      const duplicate = origin && state.tasks.find(item => item.origin === origin && item.title === title && item.goal === goal)
      if (duplicate) return duplicate
      const task = {
        id: randomUUID(), sessionId: sessionId(), title, goal, workspaceId, origin,
        ...(modelSelection ? { modelSelection } : {}),
        kind: 'task', status: 'queued', createdAt: now(), history: [], result: '', recoveries: 0,
      }
      addEvent(task, '已接手')
      state.tasks.push(task)
      state.inputs.push(job(task.sessionId, goal))
      return task
    })
    wake()
    return result
  }

  async function watchSession(input, origin) {
    const workspaceId = required(input.workspaceId, '工作区 ID', 120)
    const watched = required(input.sessionId, '会话 ID', 120)
    const workspace = ctx.workspaceRegistry.get(workspaceId)
    if (!workspace?.sessionIds.includes(watched) || belongs(watched)) {
      throw new InputError('只能跟进所选工作区里的普通 DSH 会话。')
    }
    const title = required(input.title, '跟进名称', 120)
    const afterSeq = (await events(watched)).at(-1)?.seq ?? -1
    const task = await store.mutate(state => {
      const previous = origin && state.tasks.find(item => item.origin === origin && item.watched === watched)
      if (previous) return previous
      const row = { id: randomUUID(), kind: 'watch', title, watched, workspaceId, afterSeq, origin,
        goal: '等待这个 DSH 会话在登记之后的下一轮成功结束，届时通知你。',
        status: 'waiting', createdAt: now(), history: [], result: '' }
      addEvent(row, '已开始跟进该会话')
      state.tasks.push(row)
      return row
    })
    const live = ctx.sessions.get(watched)
    if (!live || await ctx.sessions.flush(live)) await confirmWatch(watched, await events(watched))
    return task
  }

  async function confirmWatch(watched, log) {
    const matching = store.read().tasks.some(task => task.watched === watched && task.status === 'waiting')
    if (!matching || !log.some(event => event.type === 'turn/end' && event.data.reason.kind === 'completed')) return
    await store.mutate(state => {
      for (const task of state.tasks.filter(item => item.watched === watched && item.status === 'waiting')) {
        const event = log.find(entry => entry.seq > task.afterSeq && entry.type === 'turn/end'
          && entry.data.reason.kind === 'completed')
        if (!event) continue
        task.status = 'completed'
        task.result = '跟进的 DSH 会话已成功结束一轮。'
        addEvent(task, task.result)
        addNotice(task, 'completed', task.title + '：' + task.result)
      }
    })
  }

  async function taskReply(id, text) {
    text = required(text, '补充内容', 12000)
    await store.mutate(state => {
      const task = readTask(id, state)
      if (!['blocked', 'waiting'].includes(task.status) || task.kind !== 'task') throw new InputError('当前任务无需接续。')
      state.inputs = state.inputs.filter(item => item.target !== task.sessionId)
      state.inputs.push(job(task.sessionId, '原任务目标：' + task.goal + '\n\n补充：' + text))
      task.status = 'queued'
      task.recoveries = 0
      addEvent(task, '你补充了：' + text)
    })
    wake()
  }

  function stopSession(id) {
    if (ctx.agents.get(id)?.status === 'running') ctx.sessionController.cancel({ sessionId: id })
  }

  async function taskCancel(id) {
    const target = await store.mutate(state => {
      const task = readTask(id, state)
      if (task.kind === 'schedule') throw new InputError('请从定时安排暂停此任务。')
      if (['completed', 'cancelled'].includes(task.status)) return undefined
      task.status = 'cancelled'
      addEvent(task, '你停止了跟进')
      state.inputs = state.inputs.filter(item => item.target !== task.sessionId)
      return task.sessionId
    })
    if (target) stopSession(target)
    wake()
  }

  async function taskReport(target, kind, text) {
    text = required(text, '进展', 16000)
    if (!['progress', 'waiting', 'completed'].includes(kind)) throw new InputError('进展类型无效。')
    return store.mutate(state => {
      const task = state.tasks.find(item => item.sessionId === target)
      if (!task || task.status !== 'running') throw new InputError('这项任务当前没有执行中的轮次。')
      if (task.history.at(-1)?.text === text && kind === 'progress') return task
      addEvent(task, text)
      if (kind === 'waiting') {
        task.status = 'waiting'
        state.inputs = state.inputs.filter(item => item.target !== target)
        addNotice(task, kind, text)
      }
      if (kind === 'completed') {
        task.status = task.kind === 'schedule' ? 'waiting' : 'completed'
        task.result = text
        state.inputs = state.inputs.filter(item => item.target !== target)
        addNotice(task, kind, text)
      }
      return task
    })
  }

  async function onEvent(session, event) {
    const target = session.id
    if (event.type === 'turn/end'
      && store.read().dispatches?.some(item => item.sessionId === target && !item.notified)) {
      if (await ctx.sessions.flush(session)) await confirmDispatches(target, await events(target))
    }
    if (event.type === 'turn/end' && event.data.reason.kind === 'completed'
      && store.read().tasks.some(task => task.watched === target && task.status === 'waiting')) {
      if (await ctx.sessions.flush(session)) await confirmWatch(target, [event])
    }
    if (target === main || !belongs(target)) return
    if (event.type === 'user/message' && event.data.source.kind === 'schedule') {
      await store.mutate(state => {
        const task = state.tasks.find(item => item.sessionId === target)
        if (task.kind !== 'schedule' || task.occurrence === event.data.id) return
        task.occurrence = event.data.id
        task.status = 'running'
        addEvent(task, '定时任务已开始')
      })
    }
    if (event.type === 'turn/end') {
      await store.mutate(state => {
        const task = state.tasks.find(item => item.sessionId === target)
        if (task.status !== 'running') return
        task.status = 'blocked'
        const text = event.data.reason.kind === 'completed'
          ? '执行会话已结束，等待确认任务结果。'
          : '执行会话已中断，可以接着处理。'
        addEvent(task, text)
        addNotice(task, 'waiting', text)
      })
      wake()
    }
  }

  async function memorySource(id) {
    const entry = await memory.read(id)
    if (!entry || !entry.source.startsWith(main + '#')) throw new InputError('这条事实没有可打开的对话原文。')
    const index = Number(entry.source.slice(main.length + 1))
    const original = (await events(main)).find(event => event.seq === index && event.type === 'user/message'
      && event.data.source.kind === 'user')
    if (!original) throw new InputError('原始对话已不可用。')
    return { text: textContent(original.data.content) }
  }

  async function notebook(state = store.read()) {
    const notices = state.tasks.flatMap(task => task.notices ?? []).sort((a, b) => b.at - a.at)
    return {
      sessionId: main, tasks: state.tasks.map(({ history, notices, ...task }) => ({
        ...task, latest: history.at(-1)?.text || '',
      })).reverse(),
      notices: notices.slice(0, 30),
      interruptedInputs: state.inputs.filter(input => input.target === main && input.error),
      notes: [...state.notes].reverse(), workspaces: workspaces(),
      schedules: await schedules?.list(state) ?? [], scheduleAvailable: Boolean(schedules?.available()),
    }
  }

  async function snapshot(before) {
    const state = store.read()
    const delivered = await events(main)
    const messages = new Map()
    for (const input of state.inputs.filter(item => item.target === main)) {
      messages.set(input.id, { id: input.id, role: 'user', text: input.text, at: input.at, error: input.error, mode: input.mode })
    }
    for (const event of delivered) {
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        const id = event.data.source.rpcId || event.data.id
        if (!messages.has(id)) messages.set(id, { id, role: 'user', text: textContent(event.data.content), at: event.time })
      }
      if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
        const text = textContent(event.data.message.content)
        if (text) messages.set(event.data.message.id, { id: event.data.message.id, role: 'maid', text, at: event.time })
      }
    }
    for (const task of state.tasks) {
      for (const entry of task.notices ?? []) {
        messages.set(entry.id, { ...entry, role: 'maid' })
      }
    }
    const sorted = [...messages.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    const end = before ? sorted.findIndex(row => row.id === before) : sorted.length
    const index = end < 0 ? sorted.length : end
    const live = ctx.agents.get(main)
    const latestTurn = delivered.findLast(event => event.type === 'turn/end' || event.type === 'turn/start')
    return {
      ...await notebook(state), messages: sorted.slice(Math.max(0, index - 60), index), earlier: index > 60,
      running: live?.status === 'running', chatError: latestTurn?.data.reason?.kind === 'error'
        ? 'Narwal 的会话执行失败：' + (latestTurn.data.reason.error?.message || '') : '',
      pending: state.inputs.filter(item => item.target === main && !item.delivered && !item.error).length,
    }
  }

  async function recover() {
    const interrupted = store.read().tasks.filter(task => task.kind === 'task' && task.status === 'running'
      && ctx.agents.get(task.sessionId)?.status !== 'running')
    if (interrupted.length) await store.mutate(state => {
      for (const { id } of interrupted) {
        const task = readTask(id, state)
        if (task.status !== 'running') continue
        const pending = state.inputs.find(item => item.target === task.sessionId)
        if (!pending && task.recoveries > 0) {
          task.status = 'blocked'
          addEvent(task, '已恢复过一次，请确认下一步。')
          continue
        }
        if (!pending) {
          task.recoveries++
          state.inputs.push(job(task.sessionId, '从上一执行记录继续。先检查已经得到的结果，再完成剩余工作。'))
        }
        task.status = 'queued'
      }
    })
    wake()
    const watched = new Set(store.read().tasks.filter(task => task.kind === 'watch' && task.status === 'waiting').map(task => task.watched))
    for (const id of watched) {
      try { await confirmWatch(id, await events(id)) }
      catch (error) { logWarn(ctx, 'Narwal 关注事项待恢复：' + error.message) }
    }
    const dispatched = new Set((store.read().dispatches ?? []).filter(item => !item.notified).map(item => item.sessionId))
    for (const id of dispatched) {
      try { await confirmDispatches(id, await events(id)) }
      catch (error) { logWarn(ctx, 'Narwal 会话完成通知待恢复：' + error.message) }
    }
    try {
      const liveMain = ctx.sessions.get(main)
      if (liveMain) await syncMainSessionTitle(liveMain)
      else if (typeof ctx.sessionPersistence?.stat === 'function' && await ctx.sessionPersistence.stat(main)
        && typeof ctx.sessionController?.resolveAgent === 'function') {
        const resolved = await ctx.sessionController.resolveAgent(main)
        if (!resolved?.error && resolved?.agent?.session) await syncMainSessionTitle(resolved.agent.session)
      }
    } catch (error) {
      logWarn(ctx, 'Narwal 同步助手会话名：' + error.message)
    }
  }

  return {
    main, store, persona, memory, memorySource, belongs, workspaces, workspaceSessions, readSession, watchSession,
    modelCatalog, createWorkspace, createSession, setSessionModel,
    settings: preferences.settings, saveSettings: preferences.saveSettings,
    messageSession,
    readTask, taskCreate, taskReply, taskCancel, taskReport, ensureSession,
    syncMainTitle: () => syncMainSessionTitle(),
    setSchedules: service => { schedules = service },
    get schedules() { return schedules },
    runEvent(session, event) {
      if (session.id === main && event.type === 'agent/inbox/spliced' &&
        event.data.inserted.some(message => message.source.kind === 'user')) {
        background(async () => {
          if (!await ctx.sessions.flush(session)) throw new Error('原生收件箱尚未落盘。')
        }, '保存收件箱')
      }
      if (session.id === main && (event.type === 'turn/end' || event.type === 'session/title' || event.type === 'assistant/message')) {
        background(() => syncMainSessionTitle(session), '同步助手会话名')
      }
      if (event.type === 'turn/end' || (event.type === 'user/message' && event.data.source.kind === 'schedule')) {
        background(() => onEvent(session, event), '会话事件')
      }
    },
    recover,
    snapshot,
    notebook,
    async prepareConversation() {
      if (ctx.workspaceRegistry.archivedSessionIds.includes(main)) {
        await ctx.workspaceRegistry.unarchiveSession(main)
      }
      return resolveMainConversation()
    },
    attention() {
      return { sessionId: main, count: store.read().tasks.filter(task => task.kind === 'task'
        && ['waiting', 'blocked'].includes(task.status)).length }
    },
    submit,
    note(text, origin) {
      text = required(text, '笔记', 12000)
      return store.mutate(state => {
        const saved = origin && state.notes.find(item => item.origin === origin && item.text === text)
        if (saved) return saved
        const note = { id: randomUUID(), text, origin, at: now() }
        state.notes.push(note)
        return note
      })
    },
    interrupt() { stopSession(main) },
    start() {
      background(recover, '恢复')
      timer = setInterval(wake, 2000)
      timer.unref()
    },
    async close() {
      closing.abort()
      clearInterval(timer)
      await Promise.allSettled([...active.values(), ...callbacks])
      await Promise.allSettled(opening.values())
      await store.settle()
    },
  }
}
