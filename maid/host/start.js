import { join } from 'node:path'
import { openAvatar } from './avatar.js'
import { createCompanion } from './companion.js'
import { openMemory } from './memory.js'
import { openProfile } from './profile.js'
import { createProjectEvidence } from './project-evidence.js'
import { openProjectProgress } from './project-progress.js'
import { canSummarizeProjects, createProjectSummarizer } from './project-summary.js'
import { createRoute, BASE } from './routes.js'
import { createRuntime } from './runtime.js'
import { createSchedules } from './schedules.js'
import { openPersona, openStore } from './store.js'
import { attachTools } from './tools.js'

/** Internal body of a release-owned Cordis fiber, never a standalone bundle entry. */
export async function startMaid(ctx, dependencies, activeVersion, readUpdate) {
  const warn = message => ctx.logger.warn('Narwal：' + message)
  const root = join(ctx.profileContext.dir, 'maid')
  const store = await openStore(root)
  const mainSessionId = store.read().sessionId
  const [persona, memory, avatar] = await Promise.all([
    openPersona(root), openMemory(root),
    openAvatar(root, error => warn('头像暂不可用：' + error.message)),
  ])
  const profile = await openProfile(root, avatar, error => warn('名字暂不可用：' + error.message))
  const evidence = createProjectEvidence(ctx, store)
  const projectProgress = await openProjectProgress({
    root, evidence, summarize: createProjectSummarizer(ctx),
    idle: () => ctx.agents.get(mainSessionId)?.status !== 'running',
    canSummarize: () => canSummarizeProjects(ctx), log: warn,
  }).catch(error => { warn('项目进度暂不可用：' + error.message) })
  const runtime = Object.assign(createRuntime(ctx, { store, persona, memory, profile }),
    { avatar, profile, projectProgress })
  const schedules = createSchedules(ctx, runtime)
  runtime.setSchedules(schedules)

  const tools = new Map()
  const cleanup = new Set()
  const requests = new Set()
  let recovery
  let closing = false
  function attach(agent) {
    if (closing || !runtime.belongs(agent.id) || tools.has(agent)) return
    tools.set(agent, attachTools(agent, runtime, dependencies))
  }
  function detach(agent) {
    const dispose = tools.get(agent)
    tools.delete(agent)
    if (!dispose) return
    const pending = dispose().catch(error => warn('工具注销失败：' + error.message))
      .finally(() => cleanup.delete(pending))
    cleanup.add(pending)
    return pending
  }
  function closeAdmission() {
    closing = true
    for (const agent of tools.keys()) detach(agent)
  }
  ctx.effect(() => async () => {
    closeAdmission()
    await Promise.allSettled([
      ...cleanup, ...requests, recovery,
      projectProgress?.close(), runtime.close(),
    ])
    await Promise.allSettled([store.settle(), persona.settle(), avatar.settle(), profile.settle()])
  }, 'maid: runtime')
  ctx.on('agent/created', ({ agent }) => { attach(agent) })
  ctx.on('agent/disposed', ({ agent }) => detach(agent))
  ctx.on('session/event', (session, event) => {
    if (closing) return
    runtime.runEvent(session, event)
    if (event.type === 'turn/end') projectProgress?.notify(evidence.workspaceForSession(session.id))
  })
  ctx.effect(() => store.subscribe((before, after) => {
    if (closing || (before.settings?.sessionMessages !== false) === (after.settings?.sessionMessages !== false)) return
    for (const agent of tools.keys()) detach(agent)
    for (const agent of ctx.agents.list()) attach(agent)
  }), 'maid: settings changes')
  if (projectProgress) ctx.effect(() => store.subscribe((before, after) => {
    if (closing) return
    try {
      const previous = new Map(before.tasks.map(task => [task.id, task]))
      for (const task of after.tasks) {
        if (!task.workspaceId) continue
        const old = previous.get(task.id)
        if (old?.status !== task.status || old.title !== task.title || old.result !== task.result
          || old.workspaceId !== task.workspaceId || old.history.at(-1)?.id !== task.history.at(-1)?.id) {
          projectProgress.notify(task.workspaceId)
          if (old?.workspaceId !== task.workspaceId) projectProgress.notify(old?.workspaceId)
        }
      }
    } catch (error) { warn('项目进度事件：' + error.message) }
  }), 'maid: project task changes')

  // DSH 0.2.3 gates legacy admission through a nested service; older hosts need only connection.
  let authorized
  ctx.inject(['connection.authentication'], inner => {
    authorized = inner
    return () => { authorized = undefined }
  })
  const route = createRoute(ctx, runtime, () => authorized ?? ctx, activeVersion, readUpdate)
  ctx.effect(() => {
    const unregister = ctx.webServer.register({ kind: 'prefix', path: BASE, handler(...args) {
      if (closing) return args[1].writeHead(503).end()
      const pending = route(...args).finally(() => requests.delete(pending))
      requests.add(pending)
      return pending
    } })
    if (typeof unregister !== 'function') throw new Error('Maid route registration did not return a disposer')
    return unregister
  }, 'maid: local API')
  for (const agent of ctx.agents.list()) attach(agent)
  ctx.provide('maidConversation', createCompanion(runtime))
  runtime.start()
  projectProgress?.start()
  recovery = schedules.recover().catch(error => warn('定时任务恢复失败：' + error.message))
  return closeAdmission
}
