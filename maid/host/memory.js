import { randomUUID } from 'node:crypto'
import { mkdir, readdir, lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { InputError, replaceFile, required } from './store.js'

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export function mergeLegacyMemoryText(fact, topic, scope) {
  const body = required(fact, '记忆内容', 4000)
  const flatBody = body.replace(/[\r\n]+/g, ' ')
  const cleanScope = typeof scope === 'string' ? scope.replace(/[\r\n]+/g, ' ').trim() : ''
  const meaningfulScope = cleanScope && cleanScope !== '全局' ? cleanScope : ''
  const cleanTopic = typeof topic === 'string' ? topic.replace(/[\r\n]+/g, ' ').trim() : ''
  const meaningfulTopic = cleanTopic && !flatBody.startsWith(cleanTopic) ? cleanTopic : ''

  let merged = body
  if (meaningfulScope && meaningfulTopic) {
    if (!body.startsWith('[' + meaningfulScope)) {
      merged = `[${meaningfulScope} · ${meaningfulTopic}] ${body}`
    }
  } else if (meaningfulScope) {
    if (!body.startsWith(`[${meaningfulScope}]`)) {
      merged = `[${meaningfulScope}] ${body}`
    }
  } else if (meaningfulTopic) {
    if (!body.startsWith(`${meaningfulTopic}：`) && !body.startsWith(`${meaningfulTopic}:`)) {
      merged = `${meaningfulTopic}：${body}`
    }
  }
  return merged.slice(0, 4000)
}

function parseMemoryFile(id, raw) {
  const lines = raw.split('\n')
  // v2 plain-text format:
  // 来源：<source>
  // 更新：<updatedAt>
  //
  // <fact>
  if (lines[0]?.startsWith('来源：') && lines[1]?.startsWith('更新：')) {
    const body = lines.slice(3).join('\n').trim()
    if (!body) return undefined
    return {
      id,
      source: lines[0].slice(3),
      updatedAt: lines[1].slice(3),
      fact: body,
      legacy: false,
    }
  }
  // v1 legacy format:
  // # <topic>
  // 范围：<scope>
  // 来源：<source>
  // 更新：<updatedAt>
  //
  // <fact>
  const [heading, scope, source, updatedAt, , ...body] = lines
  if (!heading?.startsWith('# ') || !scope?.startsWith('范围：')
    || !source?.startsWith('来源：') || !updatedAt?.startsWith('更新：')) {
    return undefined
  }
  const rawFact = body.join('\n').trim()
  if (!rawFact) return undefined
  return {
    id,
    source: source.slice(3),
    updatedAt: updatedAt.slice(3),
    fact: mergeLegacyMemoryText(rawFact, heading.slice(2), scope.slice(3)),
    legacy: true,
  }
}

function publicEntry(record) {
  if (!record) return undefined
  const { id, fact, source, updatedAt } = record
  return { id, fact, source, updatedAt }
}

export async function openMemory(root) {
  const folder = join(root, 'memory')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  let writes = Promise.resolve()
  const cache = new Map()
  const mutate = operation => {
    const write = writes.then(operation)
    writes = write.catch(() => {})
    return write
  }
  const pathFor = id => {
    if (typeof id !== 'string' || !ID.test(id)) throw new InputError('记忆 ID 无效。')
    return join(folder, id + '.md')
  }

  async function readInternal(id) {
    const path = pathFor(id)
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.size > 32000) return undefined
      const handle = await open(path, 'r')
      try {
        const raw = await handle.readFile('utf8')
        return parseMemoryFile(id, raw)
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async function read(id) {
    const record = await readInternal(id)
    if (record) cache.set(id, publicEntry(record))
    else cache.delete(id)
    return publicEntry(record)
  }

  async function refreshCache() {
    const next = new Map()
    for (const file of await readdir(folder, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue
      const id = file.name.slice(0, -3)
      if (!ID.test(id)) continue
      const record = await readInternal(id)
      if (record) next.set(id, publicEntry(record))
    }
    cache.clear()
    for (const [id, entry] of next) cache.set(id, entry)
    return [...cache.values()]
  }

  await refreshCache()

  async function search(query = '', limit = 20) {
    if (typeof query !== 'string' || query.length > 500) throw new InputError('搜索内容无效。')
    const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
    const entries = await refreshCache()
    const matches = terms.length === 0
      ? entries
      : entries.filter(entry => {
          const text = entry.fact.toLocaleLowerCase()
          return terms.every(term => text.includes(term))
        })
    return matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)
  }

  async function write(id, fact, source) {
    const entry = { id, fact, source, updatedAt: new Date().toISOString() }
    await replaceFile(pathFor(id), '来源：' + source + '\n更新：' + entry.updatedAt + '\n\n' + fact + '\n')
    cache.set(id, entry)
    return entry
  }

  return {
    search,
    read,
    recent(limit = 30) {
      return [...cache.values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, Math.max(0, limit))
    },
    save(input, source) {
      return mutate(async () => {
        const id = input.id || randomUUID()
        const previous = input.id ? await readInternal(id) : undefined
        if (input.id && !previous) throw new InputError('找不到这条记忆。')
        const fact = mergeLegacyMemoryText(input.fact, input.topic, input.scope)
        if (!input.id) {
          const entries = await refreshCache()
          const existing = entries.find(item => item.fact === fact)
          if (existing) return existing
        }
        return write(id, fact, source)
      })
    },
    update({ id, topic, scope, fact }) {
      return mutate(async () => {
        const previous = await readInternal(id)
        if (!previous) throw new InputError('找不到这条记忆。')
        const nextFact = mergeLegacyMemoryText(fact, topic, scope)
        if (!previous.legacy && nextFact === previous.fact) return publicEntry(previous)
        return write(id, nextFact, previous.source)
      })
    },
    forget(id) {
      return mutate(async () => {
        if (!await readInternal(id)) throw new InputError('找不到这条记忆。')
        await unlink(pathFor(id))
        cache.delete(id)
      })
    },
  }
}
