import { join } from 'node:path'
import { replaceFile, storedText } from './store.js'

const MINUTE = 60_000
const fields = ['status', 'completed', 'blocker', 'nextStep']
const directKind = kind => kind === 'task' || kind === 'git'

function updateRecord(source, previous, change, evidence, at) {
  const record = { ...previous, id: source.id, kind: source.kind, title: source.title }
  for (const field of fields) {
    if (typeof change[field] === 'string') record[field] = change[field].trim().slice(0, 600)
  }
  const refs = new Map(evidence.map(({ id, ref }) => [id, ref ?? id]))
  const facts = new Map((previous?.facts ?? []).map(fact => [fact.key, fact]))
  for (const fact of change.facts ?? []) {
    if (typeof fact.key !== 'string' || !fact.key.trim() || typeof fact.text !== 'string' || !fact.text.trim()) continue
    if (!refs.has(fact.evidenceId)) continue
    const key = fact.key.trim().slice(0, 80)
    const text = fact.text.trim().slice(0, 600)
    if (facts.get(key)?.text === text) continue
    facts.set(key, { key, text, evidenceId: fact.evidenceId, source: refs.get(fact.evidenceId) })
  }
  record.facts = [...facts.values()]
  if (!fields.some(field => record[field]) && !record.facts.length) return undefined
  if (previous && fields.every(field => (previous[field] ?? '') === (record[field] ?? ''))
    && JSON.stringify(previous.facts) === JSON.stringify(record.facts)) return previous
  const ids = change.evidenceIds ?? [...refs.keys()]
  return { ...record, sources: [...new Set(ids.filter(id => refs.has(id)).map(id => refs.get(id)))], updatedAt: new Date(at).toISOString() }
}

export async function openProjectProgress({
  root, evidence, summarize, now = Date.now, idle = () => true, canSummarize = () => true, log = () => {}, timing = {},
}) {
  const { quietMs = 10 * MINUTE, milestoneMs = 3 * MINUTE, maxWaitMs = 60 * MINUTE } = timing
  const path = join(root, 'project-progress.json')
  const saved = await storedText(path, 'utf8')
  let state = saved === undefined ? { version: 1, projects: [] } : JSON.parse(saved)
  if (state.version !== 1 || !Array.isArray(state.projects)) throw new Error('Narwal 无法读取项目进度。')

  const closing = new AbortController()
  const { signal } = closing
  const catalog = new Map()
  let catalogReady = false
  let writing = Promise.resolve()
  let checking = Promise.resolve()
  let working
  let checkTimer
  let refreshTimer
  let eventTimer
  const requested = new Set()

  function persist(mutate) {
    const operation = writing.then(async () => {
      const next = structuredClone(state)
      if (!mutate(next)) return
      await replaceFile(path, JSON.stringify(next, null, 2) + '\n')
      state = next
    })
    writing = operation.catch(() => {})
    return operation
  }

  function check({ workspaceId } = {}) {
    const operation = checking.then(async () => {
      signal.throwIfAborted()
      const discovered = await evidence.scan({ workspaceId, signal })
      signal.throwIfAborted()
      const initialCatalog = !catalogReady
      if (workspaceId === undefined) {
        catalog.clear()
        catalogReady = true
      } else catalog.delete(workspaceId)
      for (const project of discovered) catalog.set(project.id, project)
      const at = now()
      await persist(next => {
        let changed = false
        for (const project of discovered) {
          let entry = next.projects.find(item => item.id === project.id)
          const existingProject = Boolean(entry)
          if (!entry) {
            entry = { id: project.id, title: project.title, sources: [], seen: [] }
            next.projects.push(entry)
            changed = true
          } else if (entry.title !== project.title) {
            entry.title = project.title
            changed = true
          }
          for (const source of project.sources) {
            let item = entry.sources.find(item => item.id === source.id)
            if (!item) {
              item = { id: source.id, revision: '', cursor: source.cursor }
              entry.sources.push(item)
              if (source.kind === 'task' || source.initialEvidence || (!initialCatalog || existingProject) && source.kind === 'session') {
                delete item.cursor
                item.pending = { revision: source.revision, firstAt: at, lastAt: at }
              } else item.revision = source.revision
              changed = true
              continue
            }
            if (source.revision === (item.pending?.revision ?? item.revision)) continue
            if (source.revision === item.revision && source.kind === 'git') {
              delete item.pending
              changed = true
              continue
            }
            item.pending = { revision: source.revision, firstAt: item.pending?.firstAt ?? at, lastAt: at }
            changed = true
          }
        }
        return changed
      })
    })
    checking = operation.catch(() => {})
    return operation
  }

  function due(project, source, item, workspaceId, immediate) {
    const pending = item.pending
    if (!pending || pending.revision !== source.revision || now() < (pending.retryAt ?? 0)) return false
    if (!directKind(source.kind) && (!immediate && !idle() || !canSummarize())) return false
    if (source.kind === 'task' || immediate && project.id === workspaceId) return true
    const quiet = source.priority === 'milestone' ? milestoneMs : quietMs
    return now() >= Math.min(pending.lastAt + quiet, pending.firstAt + maxWaitMs)
  }

  async function settle(project, source, previous, result, change, inspected) {
    await persist(next => {
      if (!catalog.get(project.id)?.sources.some(candidate => candidate.id === source.id)) return false
      const entry = next.projects.find(item => item.id === project.id)
      const item = entry?.sources.find(item => item.id === source.id)
      if (!item?.pending || item.revision !== previous.revision || item.cursor !== previous.cursor) return false
      const evidenceIds = new Set(entry.seen)
      for (const { id } of inspected) evidenceIds.add(id)
      entry.seen = [...evidenceIds]
      if (change) item.record = updateRecord(source, item.record, change, inspected, now())
      if (result.cursor !== undefined) item.cursor = result.cursor
      if (!result.more) {
        item.revision = source.revision
        if (item.pending?.revision === source.revision) delete item.pending
      }
      return true
    })
  }

  async function processSource(project, source, previous, immediate) {
    try {
      const result = await evidence.read({ project, source, previous: previous.revision, previousCursor: previous.cursor, signal })
      signal.throwIfAborted()
      if (!catalog.get(project.id)?.sources.some(candidate => candidate.id === source.id)) return
      const workspace = state.projects.find(item => item.id === project.id)
      const seen = new Set(workspace.seen)
      const fresh = result.evidence.filter(({ id }) => {
        if (seen.has(id)) return false
        seen.add(id)
        return true
      })
      const inspected = result.direct ? result.evidence : fresh
      if (!result.direct && fresh.length && (!immediate && !idle() || !canSummarize())) return
      const change = result.direct ?? (fresh.length ? await summarize({
        project: { id: project.id, title: project.title },
        source: { id: source.id, kind: source.kind, title: source.title },
        previous: previous.record, evidence: fresh, signal,
      }) : null)
      // A completed summary is committed even when a newer revision entered the queue meanwhile.
      await settle(project, source, previous, result, change, inspected)
    } catch (error) {
      if (signal.aborted) return
      await persist(next => {
        const entry = next.projects.find(item => item.id === project.id)
        const pending = entry?.sources.find(item => item.id === source.id)?.pending
        if (pending?.revision !== source.revision) return false
        pending.failures = (pending.failures ?? 0) + 1
        pending.retryAt = now() + Math.min(60, 5 * 2 ** (pending.failures - 1)) * MINUTE
        return true
      })
      log('项目进度更新稍后重试：' + error.message)
    }
  }

  function refresh({ workspaceId, immediate = false } = {}) {
    immediate = immediate && workspaceId !== undefined
    if (working) return immediate ? working.then(() => refresh({ workspaceId, immediate })) : working
    working = (async () => {
      await checking
      const projects = workspaceId === undefined ? [...catalog.values()] : [catalog.get(workspaceId)].filter(Boolean)
      for (const project of projects) {
        for (const source of project.sources) {
          if (signal.aborted) return
          const entry = state.projects.find(item => item.id === project.id)
          const item = entry?.sources.find(item => item.id === source.id)
          if (item && due(project, source, item, workspaceId, immediate)) await processSource(project, source, item, immediate)
        }
      }
    })().finally(() => { working = undefined })
    return working
  }

  function overview({ workspaceId } = {}) {
    return structuredClone(state.projects.filter(project => (workspaceId === undefined || project.id === workspaceId)
      && (!catalogReady || catalog.has(project.id))).map(project => {
      const active = catalog.get(project.id)
      const sourceTitles = active && new Map(active.sources.map(source => [source.id, source.title]))
      const records = project.sources.filter(item => item.record && (!sourceTitles || sourceTitles.has(item.id)))
        .map(item => ({ ...item.record, title: sourceTitles?.get(item.id) ?? item.record.title }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return { id: project.id, title: project.title, records }
    }))
  }

  function background(operation) {
    if (!signal.aborted) void operation().catch(error => { if (!signal.aborted) log(error.message) })
  }

  async function sweep() {
    await check()
    await refresh()
  }

  return {
    check, refresh, overview,
    start() {
      if (checkTimer !== undefined) return
      background(sweep)
      checkTimer = setInterval(() => background(sweep), 60 * MINUTE).unref()
      refreshTimer = setInterval(() => background(() => refresh()), MINUTE).unref()
    },
    notify(workspaceId) {
      if (!workspaceId || signal.aborted) return
      requested.add(workspaceId)
      if (eventTimer !== undefined) return
      eventTimer = setTimeout(() => {
        eventTimer = undefined
        const workspaces = [...requested]
        requested.clear()
        background(async () => {
          for (const id of workspaces) {
            await check({ workspaceId: id })
            await refresh({ workspaceId: id })
          }
        })
      }, 1000).unref()
    },
    async close() {
      closing.abort()
      clearInterval(checkTimer)
      clearInterval(refreshTimer)
      clearTimeout(eventTimer)
      await Promise.allSettled([checking, working, writing])
    },
  }
}
