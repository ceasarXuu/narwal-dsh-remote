import { randomUUID } from 'node:crypto'
import { InputError, required } from './store.js'

/** Read and write the user-facing switches stored beside the work record. */
export function openPreferences(store) {
  function settings() {
    return { ...store.read().settings }
  }

  async function saveSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new InputError('设置内容无效。')
    const next = {}
    if (patch.sessionMessages !== undefined) {
      if (typeof patch.sessionMessages !== 'boolean') throw new InputError('跨会话消息开关只能是开或关。')
      next.sessionMessages = patch.sessionMessages
    }
    if (!Object.keys(next).length) throw new InputError('没有要更新的设置。')
    await store.mutate(state => { state.settings = { ...state.settings, ...next } })
    return settings()
  }

  return { settings, saveSettings }
}

/**
 * Deliver a message to another ordinary DSH session on the user's behalf.
 *
 * Rejected for the caller's own session, archived sessions, and subagent
 * sessions, mirroring the Host's `session_send_message` contract.
 *
 * @param ctx Host plugin context.
 * @param store Maid work record; the switch lives in `settings.sessionMessages`.
 * @param settings Current switch values.
 * @param signal Plugin lifetime; delivery stops when Maid unloads.
 * @returns the delivery entry point bound to those services.
 */
export function createSessionMessages({ ctx, store, settings, signal }) {
  return async function messageSession(target, text, callerId) {
    const id = required(target, '会话 ID', 120)
    const body = required(text, '消息', 8000)
    if (settings().sessionMessages === false) throw new InputError('跨会话消息已在 Narwal 设置里关闭。')
    if (id === callerId) throw new InputError('不能给当前会话自己发消息。')
    if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) throw new InputError('目标会话已归档，请先取消归档。')
    if (ctx.sessions.get(id)?.header?.parentSession) throw new InputError('不能给子会话发消息。')
    let result
    const requestId = randomUUID()
    try {
      result = await ctx.sessionController.prompt({
        sessionId: id, requestId, mode: 'queue',
        content: [{ type: 'text', text: body }],
      }, signal)
    } catch (error) {
      if (error?.code === 'session/not-found') throw new InputError('找不到这个会话。')
      throw error
    }
    if (!result.accepted) throw new Error('DSH 尚未接收该消息。')
    const session = ctx.sessions.get(id)
    if (session && !await ctx.sessions.flush(session)) throw new Error('DSH 尚未保存该消息。')
    return { sessionId: id, accepted: true, requestId }
  }
}
