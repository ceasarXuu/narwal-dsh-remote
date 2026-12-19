import { parseCompanionAvatar } from './avatar.js'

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
    updateMemory: async input => memoryEntry(await memory.update(input)),
  }
}
