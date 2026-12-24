import { randomUUID } from 'node:crypto'
import { mkdir, readdir, lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { InputError, replaceFile, required } from './store.js'

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function readFields(input) {
  const fact = required(input.fact, '事实', 4000)
  const rawTopic = typeof input.topic === 'string' ? input.topic.replace(/[\r\n]+/g, ' ').trim() : ''
  const topic = (rawTopic || fact.replace(/[\r\n]+/g, ' ').slice(0, 24)).slice(0, 120)
  return {
    topic,
    scope: required(input.scope || '全局', '范围', 120).replace(/[\r\n]+/g, ' '),
    fact,
  }
}

export async function openMemory(root) {
  const folder = join(root, 'memory')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  let writes = Promise.resolve()
  const mutate = operation => {
    const write = writes.then(operation)
    writes = write.catch(() => {})
    return write
  }
  const pathFor = id => {
    if (typeof id !== 'string' || !ID.test(id)) throw new InputError('记忆 ID 无效。')
    return join(folder, id + '.md')
  }

  async function read(id) {
    const path = pathFor(id)
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.size > 32000) return undefined
      const handle = await open(path, 'r')
      try {
        const raw = await handle.readFile('utf8')
        const [heading, scope, source, updatedAt, , ...body] = raw.split('\n')
        if (!heading.startsWith('# ') || !scope?.startsWith('范围：')
          || !source?.startsWith('来源：') || !updatedAt?.startsWith('更新：')) return undefined
        return { id, topic: heading.slice(2), scope: scope.slice(3), source: source.slice(3),
          updatedAt: updatedAt.slice(3), fact: body.join('\n').trim() }
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async function search(query = '', limit = 20) {
    if (typeof query !== 'string' || query.length > 500) throw new InputError('搜索内容无效。')
    const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
    const matches = []
    for (const file of await readdir(folder, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue
      const id = file.name.slice(0, -3)
      if (!ID.test(id)) continue
      const entry = await read(id)
      if (!entry) continue
      const text = [entry.topic, entry.scope, entry.fact].join('\n').toLocaleLowerCase()
      if (terms.every(term => text.includes(term))) matches.push(entry)
    }
    return matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)
  }

  async function write(id, { topic, scope, fact }, source) {
    const entry = { id, topic, scope, fact, source, updatedAt: new Date().toISOString() }
    await replaceFile(pathFor(id), '# ' + topic + '\n范围：' + scope + '\n来源：' + source
      + '\n更新：' + entry.updatedAt + '\n\n' + fact + '\n')
    return entry
  }

  return {
    search,
    read,
    save(input, source) {
      return mutate(async () => {
        const id = input.id || randomUUID()
        const previous = input.id ? await read(id) : undefined
        if (input.id && !previous) throw new InputError('找不到这条记忆。')
        const fields = readFields(input)
        if (!input.id) {
          const entries = await search(fields.topic, Infinity)
          const existing = entries.find(item => item.topic === fields.topic && item.scope === fields.scope && item.fact === fields.fact)
          if (existing) return existing
        }
        return write(id, fields, source)
      })
    },
    update({ id, topic, scope, fact }) {
      return mutate(async () => {
        const previous = await read(id)
        if (!previous) throw new InputError('找不到这条记忆。')
        const fields = readFields({ topic: topic ?? previous.topic, scope: scope ?? previous.scope, fact })
        if (fields.topic === previous.topic && fields.scope === previous.scope && fields.fact === previous.fact) return previous
        return write(id, fields, previous.source)
      })
    },
    forget(id) {
      return mutate(async () => {
        if (!await read(id)) throw new InputError('找不到这条记忆。')
        await unlink(pathFor(id))
      })
    },
  }
}
