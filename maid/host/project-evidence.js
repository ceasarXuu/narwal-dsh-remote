import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { devNull } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
function logWarn(ctx, message) {
  if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
  else if (typeof ctx?.logger === 'function') ctx.logger('narwal-server')?.warn?.(message)
}
const eventLimit = 128
const evidenceLimit = 3
const maxText = 600
const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const writeTools = new Set(['write', 'edit', 'apply_patch', 'file_write', 'file_edit'])
const changeLanguage = /(?:已(?:经)?(?:完成|修复|通过|提交|合并|部署|发布|交付|更新|决定|确认|选定|延期|回滚|恢复)|(?:完成|修复|提交|部署|发布|交付|更新|确认)了|验证通过|阻塞|受阻|卡在|失败|决定采用|决定使用|确认采用|结论是|截至|负责人为|\b(?:completed|fixed|verified|committed|merged|deployed|released|delivered|implemented|updated|blocked|failed|decided|confirmed|approved|deadline|rollback|restored)\b)/iu
const routinePrompt = /^(?:你好|哈喽|嗨|谢谢|多谢|收到|再见|hello|hi|hey|thanks|thank you|bye)(?:[,，]?\s*(?:narwal|maid))?[\s\p{P}]*$/iu

function compact(value, limit = maxText) {
  return typeof value === 'string'
    ? value.slice(0, limit * 2).replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, limit)
    : ''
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

function contentText(content) {
  let text = ''
  for (const block of content ?? []) {
    if (block.type !== 'text') continue
    const chunk = compact(block.text, maxText - text.length)
    if (chunk) text += (text ? ' ' : '') + chunk
    if (text.length >= maxText) break
  }
  return text.slice(0, maxText)
}

function cursorNumber(cursor) {
  if (typeof cursor !== 'string' || !/^\d+$/.test(cursor)) return undefined
  const value = Number(cursor)
  return Number.isSafeInteger(value) ? value : undefined
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

async function git(path, args, signal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull })
  try {
    const { stdout } = await execute('git', ['-C', path, ...args], { env, signal, timeout: 3000, maxBuffer: 32 * 1024, windowsHide: true })
    return stdout.trim()
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 128 || error.code === 'ENOENT') return undefined
    throw error
  }
}

async function gitSource(workspacePath, signal) {
  if (!workspacePath) return undefined
  const result = await git(workspacePath, ['rev-parse', '--show-toplevel', '--verify', 'HEAD'], signal)
  const [root, head] = result?.split(/\r?\n/) ?? []
  if (!root || !OID.test(head ?? '')) return undefined
  const [repoRoot, registeredRoot] = await Promise.all([realpath(root), realpath(workspacePath)])
  if (repoRoot !== registeredRoot) return undefined
  return { id: 'git', kind: 'git', title: '本地版本', revision: head, path: workspacePath }
}

function taskSource(task) {
  const latest = compact(task.history?.at(-1)?.text)
  const result = compact(task.result)
  const goal = compact(task.goal)
  const title = compact(task.title, 120)
  const direct = { status: task.status, completed: result, blocker: '', nextStep: '' }
  if (task.status === 'blocked' || task.status === 'waiting') direct.blocker = latest
  if (['queued', 'running', 'blocked', 'waiting'].includes(task.status)) direct.nextStep = goal
  if (task.status === 'running' && latest && latest !== '已接手') direct.status = task.status + ' · ' + latest
  const priority = ['blocked', 'completed', 'waiting'].includes(task.status) ? 'milestone' : undefined
  return { id: 'task:' + task.id, kind: 'task', title, revision: hash([title, direct]), priority, direct }
}

function newTurn() {
  return { prompt: '', response: '', pending: new Set(), writes: new Set() }
}

async function changedProjectPath(workspacePath, block, meta) {
  if (!workspacePath) return undefined
  const diff = Array.isArray(meta?.diffs) && meta.diffs.slice(0, 6).find(item =>
    typeof item?.path === 'string' && item.oldText !== item.newText)
  const render = block.content?.[0]
  const created = render?.type === 'text' && /^<path>([^<>]+)<\/path>\s*<type>file<\/type>\s*<content>\s*Created file\s*<\/content>$/u
    .exec(render.text.slice(0, 2000))?.[1]
  const affected = diff?.path || created
  if (!affected) return undefined
  try {
    const target = await realpath(resolve(workspacePath, affected))
    const path = relative(workspacePath, target)
    if (path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) return compact(path, 80)
  } catch {
    // The historic write can no longer certify a file in this workspace.
  }
}

async function projectTurns(events, start, source, workspacePath) {
  const evidence = []
  let turn = newTurn()
  let closed = start
  let hasOpenTurn = false
  for (const { type, seq, time, data } of events) {
    if (type === 'turn/start') {
      turn = newTurn()
      hasOpenTurn = true
      closed = seq
    } else if (type === 'user/message' && data.source?.kind === 'user') {
      hasOpenTurn = true
      turn.prompt = compact([turn.prompt, contentText(data.content)].filter(Boolean).join(' '))
    } else if (type === 'assistant/message' && !data.interrupted) {
      hasOpenTurn = true
      turn.response = contentText(data.message?.content) || turn.response
    } else if (type === 'tool/call' && writeTools.has(data.name)) {
      hasOpenTurn = true
      turn.pending.add(data.callId)
    } else if (type === 'tool/result') {
      for (const block of data.message?.content ?? []) {
        if (turn.writes.size >= 2) break
        if (block.type !== 'tool-result' || !turn.pending.delete(block.toolCallId) || block.isError || data.error) continue
        const path = await changedProjectPath(workspacePath, block, data.meta)
        if (path) turn.writes.add(path)
      }
    } else if (type === 'turn/end') {
      if (data.reason?.kind === 'completed' && (turn.writes.size ||
        (changeLanguage.test(turn.response) && !routinePrompt.test(turn.prompt)))) {
        const text = [turn.prompt && '交代：' + turn.prompt, turn.response && '会话结果：' + turn.response,
          turn.writes.size && '已变更的工作区文件：' + [...turn.writes].join('、')].filter(Boolean).join('\n')
        evidence.push({ id: source.id + ':' + seq, text, at: time, ref: source.sessionId + '#' + seq })
      }
      turn = newTurn()
      hasOpenTurn = false
      closed = seq + 1
      if (evidence.length === evidenceLimit) return { evidence, next: closed, more: true }
    }
  }
  const next = (events.at(-1)?.seq ?? start - 1) + 1
  // A long turn can cross slices. Retain its short tail so the completion can
  // still see a final message, while ensuring the cursor always makes progress.
  if (events.length === eventLimit) return { evidence, next: Math.max(closed, next - 12), more: true }
  return { evidence, next: hasOpenTurn ? closed : next, more: false }
}

export function createProjectEvidence(ctx, store) {
  const workspaceTasks = state => state.tasks.filter(task => task.workspaceId && task.kind === 'task')

  function workspaceForSession(sessionId) {
    const state = store.read()
    if (sessionId === state.sessionId) return undefined
    const explicit = new Set(workspaceTasks(state).filter(task => task.sessionId === sessionId).map(task => task.workspaceId))
    if (explicit.size > 0) {
      const [id] = explicit
      return explicit.size === 1 && ctx.workspaceRegistry.get(id) ? id : undefined
    }
    const owners = ctx.workspaceRegistry.list().filter(workspace => workspace.sessionIds.includes(sessionId))
    return owners.length === 1 ? owners[0].id : undefined
  }

  function projectionHint(header, keys) {
    if (!header) return undefined
    try {
      const projections = ctx.get?.('sessionProjections')
      if (typeof projections?.getProjectionsFromCache === 'function') {
        return projections.getProjectionsFromCache(header, keys)
          ?? projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
      }
      return ctx.get?.('sessionProjectionCache')?.cachedSnapshot?.(header, keys)
    } catch {
      return undefined
    }
  }

  async function sessionSource(sessionId, signal) {
    const id = 'session:' + sessionId
    const live = ctx.sessions.get(sessionId)
    if (live && Number.isSafeInteger(live.seq)) {
      const title = projectionHint(live.header, ['title'])?.values?.title || '会话 ' + sessionId
      return { id, kind: 'session', title, sessionId,
        revision: 'live:' + live.seq, cursor: String(live.seq), seq: live.seq,
        firstLiveSeq: live.firstLiveSeq, inheritedEventCount: live.inheritedEventCount }
    }
    const stat = await ctx.sessionPersistence.stat(sessionId, { signal })
    if (!stat) return undefined
    // DSH's JSONL backend omits eventCount. Its persisted projection watermark
    // offers a local recovery hint without opening the compressed session file.
    const hint = projectionHint(stat.header, ['sessionListMetadata', 'title'])
    const count = stat.eventCount ?? (Number.isSafeInteger(hint?.asOfSeq) ? hint.asOfSeq + 1 : undefined)
    return { id, kind: 'session', title: hint?.values?.title || '会话 ' + sessionId, sessionId,
      revision: 'disk:' + stat.revision, cursor: Number.isSafeInteger(count) ? String(count) : undefined, seq: count }
  }

  async function scan({ signal, workspaceId } = {}) {
    const registered = ctx.workspaceRegistry.list()
    const workspaces = workspaceId ? registered.filter(workspace => workspace.id === workspaceId) : registered
    const state = store.read()
    const tasks = workspaceTasks(state)
    const representedSessions = new Set([state.sessionId, ...tasks.map(task => task.sessionId)])
    const owners = new Map()
    for (const workspace of registered) {
      for (const sessionId of workspace.sessionIds) owners.set(sessionId, owners.has(sessionId) ? undefined : workspace.id)
    }
    const projects = []
    for (const workspace of workspaces) {
      signal?.throwIfAborted()
      const workspacePath = resolveWorkspaceDirectory(ctx.workspaceRegistry, workspace)
      const sources = tasks.filter(task => task.workspaceId === workspace.id).map(taskSource)
      const version = await gitSource(workspacePath, signal).catch(error => {
        signal?.throwIfAborted()
        logWarn(ctx, 'Narwal 无法读取项目版本：' + error.message)
      })
      if (version) sources.push(version)
      for (const sessionId of workspace.sessionIds) {
        if (representedSessions.has(sessionId) || owners.get(sessionId) !== workspace.id) continue
        const source = await sessionSource(sessionId, signal).catch(error => {
          signal?.throwIfAborted()
          logWarn(ctx, 'Narwal 无法检查项目会话：' + error.message)
        })
        if (source) sources.push(source)
      }
      projects.push({ id: workspace.id, title: workspace.title || workspacePath || workspace.id, path: workspacePath, sources })
    }
    return projects
  }

  async function sessionEvents(source, start, signal) {
    const live = ctx.sessions.get(source.sessionId)
    if (live) {
      const first = Math.max(start, live.inheritedEventCount ?? 0)
      const stop = Math.min(first + eventLimit, source.seq ?? live.seq)
      return { first, events: live.snapshotEvents(first, Math.max(first, stop)) }
    }
    const handle = await ctx.sessionPersistence.open(source.sessionId, 'read', { signal })
    try {
      const first = Math.max(start, handle.inheritedEventCount ?? 0)
      return { first, events: (await handle.read(first, eventLimit, { signal })).events }
    } finally { await handle.close() }
  }

  async function read({ project, source, previous, previousCursor, signal }) {
    signal?.throwIfAborted()
    if (source.kind === 'task') return { evidence: [{ id: source.id + ':' + source.revision, text: source.title, ref: source.id }], direct: source.direct }
    if (previous === undefined) return { evidence: [], cursor: source.cursor }
    if (source.kind === 'git') {
      if (!OID.test(previous) || previous === source.revision) return { evidence: [] }
      const range = await git(source.path, ['log', '--first-parent', '--ancestry-path', '-n', '4', '--format=%h %s', previous + '..' + source.revision], signal)
      if (!range) return { evidence: [] }
      const completed = compact(range, 600)
      return { evidence: [{ id: 'git:' + source.revision, text: completed, ref: 'Git ' + source.revision }],
        direct: { status: '本地提交已更新', completed, blocker: '', nextStep: '' } }
    }
    const baseline = source.seq === undefined ? undefined : Math.max(0, source.seq - eventLimit)
    const start = cursorNumber(previousCursor) ?? (previous === '' ? baseline : source.firstLiveSeq ?? baseline)
    if (start === undefined) return { evidence: [] }
    const { first, events } = await sessionEvents(source, start, signal)
    const delta = await projectTurns(events, first, source, project?.path)
    return { evidence: delta.evidence, cursor: String(delta.next), more: delta.more }
  }

  return { scan, read, workspaceForSession }
}
