import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const DEFAULT_PERSONA = '语气自然、直接。闲聊时轻松，办事时把进展、阻塞和结果交代清楚。'

/** User-facing switches stored beside the work record; new keys default on. */
export const DEFAULT_SETTINGS = { sessionMessages: true }

export class InputError extends Error {}

export function required(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new InputError(label + '不能为空，最多 ' + max + ' 字。')
  }
  return value.trim()
}

export async function storedText(path, options) {
  try {
    return await readFile(path, options)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

async function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.has(error?.code) || attempt === 4) throw error
      await new Promise(resolve => setTimeout(resolve, 15 * 2 ** attempt))
    }
  }
}

export async function replaceFile(path, content) {
  const temp = join(dirname(path), '.maid-' + randomUUID())
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600, flush: true })
    await renameWithRetry(temp, path)
  } finally {
    await unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

export async function openStore(root) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const path = join(root, 'work.json')
  const previous = await storedText(path, 'utf8')
  let state = previous === undefined
    ? { version: 1, sessionId: 'session-' + randomUUID(), inputs: [], notes: [], tasks: [], dispatches: [], settings: { ...DEFAULT_SETTINGS } }
    : JSON.parse(previous)
  if (state.version !== 1 || typeof state.sessionId !== 'string'
    || !['inputs', 'notes', 'tasks'].every(key => Array.isArray(state[key]))) {
    throw new Error('Narwal 无法读取此版本的工作记录。')
  }
  state.dispatches = Array.isArray(state.dispatches) ? state.dispatches : []
  // Records written before the settings block existed gain the defaults in memory;
  // the next mutate persists them without a separate migration step.
  state.settings = { ...DEFAULT_SETTINGS, ...(state.settings && typeof state.settings === 'object' ? state.settings : {}) }
  if (previous === undefined) await replaceFile(path, JSON.stringify(state, null, 2) + '\n')
  let writes = Promise.resolve()
  const listeners = new Set()
  return {
    root,
    read: () => structuredClone(state),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mutate(change) {
      const write = writes.then(async () => {
        const next = structuredClone(state)
        const result = change(next)
        await replaceFile(path, JSON.stringify(next, null, 2) + '\n')
        const before = state
        state = next
        for (const listener of listeners) listener(before, next)
        return result
      })
      writes = write.catch(() => {})
      return write
    },
    settle: () => writes,
  }
}

export async function openPersona(root) {
  const path = join(root, 'persona.md')
  let text = await storedText(path, 'utf8') ?? DEFAULT_PERSONA
  let writes = Promise.resolve()
  return {
    read: () => text,
    settle: () => writes,
    save(value) {
      const next = value === '' ? DEFAULT_PERSONA : required(value, '性格', 4000)
      const write = writes.then(async () => {
        await replaceFile(path, next + '\n')
        text = next
        return text
      })
      writes = write.catch(() => {})
      return write
    },
  }
}
