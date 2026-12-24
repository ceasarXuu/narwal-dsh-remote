import { randomUUID } from 'node:crypto'
import { parseCompanionAvatar } from './avatar.js'
import { InputError, required } from './store.js'

const TODO_STATUSES = new Set(['working', 'waiting', 'blocked', 'completed', 'cancelled'])

function formatTask(task) {
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    status: task.status,
    createdAt: task.createdAt,
    latest: Array.isArray(task.history) ? (task.history.at(-1)?.text || '') : (task.latest || ''),
    goal: task.goal || '',
    result: task.result,
  }
}

export function createCompanion(runtime) {
  const { avatar, profile, persona, memory } = runtime
  const memoryEntry = ({ source, ...entry }) => {
    const fromChat = source.startsWith(runtime.main + '#')
    return { ...entry, source: fromChat ? '来自对话' : source, fromChat }
  }
  return {
    get sessionId() { return runtime.main },
    prepare: runtime.prepareConversation,
    readProfile: () => profile.read(),
    async saveName(name) {
      const saved = await profile.saveName(name)
      await runtime.syncMainTitle?.().catch(() => {})
      return saved
    },
    readAvatar: () => avatar.read(),
    async saveAvatar(dataUrl) {
      const image = parseCompanionAvatar(dataUrl)
      await avatar.save(image.body, image.type)
      return profile.read()
    },
    async saveAvatarBytes(body, type) {
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
      await avatar.save(bytes, type)
      return profile.read()
    },
    async clearAvatar() {
      await avatar.clear()
      return profile.read()
    },
    async notebook() {
      const { notes, tasks, notices, schedules, scheduleAvailable } = await runtime.notebook()
      return {
        notes: notes.map(({ id, text, at }) => ({ id, text, at })),
        tasks: tasks.map(({ id, kind, title, status, createdAt, latest, goal, result }) => ({
          id, kind, title, status, createdAt, latest, goal, result,
        })),
        notices: notices.map(({ id, kind, text, at, taskId }) => ({ id, kind, text, at, taskId })),
        schedules: schedules.map(({ id, title, status, next }) => ({ id, title, status, next })),
        scheduleAvailable,
      }
    },
    readPersona: () => ({ text: persona.read() }),
    savePersona: async (text) => ({ text: await persona.save(text) }),
    async searchMemory(query = '') {
      return (await memory.search(query, 100)).map(memoryEntry)
    },
    addMemory: async input => memoryEntry(await memory.save(input, '手动添加')),
    updateMemory: async input => memoryEntry(await memory.update(input)),
    async deleteMemory(id) {
      await memory.forget(id)
      return { deleted: true }
    },
    async upsertTask(input) {
      const title = required(input?.title, '标题', 160)
      const status = typeof input?.status === 'string' && TODO_STATUSES.has(input.status) ? input.status : 'working'
      const goal = typeof input?.goal === 'string' ? input.goal.trim().slice(0, 1000) : undefined
      const id = typeof input?.id === 'string' && input.id.trim() ? input.id.trim() : undefined
      return runtime.store.mutate(state => {
        if (id) {
          const existing = state.tasks.find(item => item.id === id)
          if (existing) {
            existing.title = title
            existing.status = status
            if (goal !== undefined) existing.goal = goal
            return formatTask(existing)
          }
        }
        const task = {
          id: id || 'todo-' + randomUUID(),
          kind: 'todo',
          title,
          status,
          goal: goal || '',
          createdAt: Date.now(),
          history: [],
          notices: [],
        }
        state.tasks.push(task)
        return formatTask(task)
      })
    },
    async deleteTask(id) {
      if (typeof id !== 'string' || !id.trim() || id.length > 128) {
        throw new InputError('待办 ID 无效。')
      }
      const targetId = id.trim()
      await runtime.store.mutate(state => {
        const before = state.tasks.length
        state.tasks = state.tasks.filter(item => item.id !== targetId)
        if (state.tasks.length === before) throw new InputError('找不到这条待办。')
      })
      return { deleted: true }
    },
  }
}
