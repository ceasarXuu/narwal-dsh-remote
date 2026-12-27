import { randomUUID } from 'node:crypto'
import { InputError, required } from './store.js'

function logWarn(ctx, message) {
  if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
  else if (typeof ctx?.logger === 'function') ctx.logger('narwal-server')?.warn?.(message)
}

export function scheduleTiming(input) {
  const time = required(input.time, '执行时间', 5)
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new InputError('请填写有效的执行时间。')
  const time_zone = required(input.timeZone, '时区', 100)
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: time_zone }) }
  catch { throw new InputError('请填写有效的时区。') }
  if (input.repeat === 'once') {
    const date = required(input.date, '执行日期', 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new InputError('请按 YYYY-MM-DD 填写执行日期。')
    return { kind: 'at', at: { date, time: time + ':00', time_zone } }
  }
  if (input.repeat === 'daily') return { kind: 'daily', daily: { time: time + ':00', time_zone } }
  if (input.repeat === 'weekly' && Number.isInteger(input.weekday) && input.weekday >= 1 && input.weekday <= 7) {
    return { kind: 'weekly', weekly: { time: time + ':00', time_zone, weekdays: [input.weekday] } }
  }
  throw new InputError('请选择仅一次、每天或每周，并为每周安排指定星期。')
}

function onceTimingError(error, kind) {
  if (kind !== 'at' || error?.name !== 'ScheduleInputError') return undefined
  if (error.code === 'not_future') return new InputError('执行时间已经过去，请选择未来的时间。')
  if (error.code === 'invalid_rule' || error.code === 'invalid_time_zone') {
    return new InputError('这个日期或时间在所选时区无效，请核对后再试。')
  }
}

export function createSchedules(ctx, runtime) {
  const { store } = runtime
  const native = () => ctx.get('schedule')
  const available = () => Boolean(native())
  const toMaid = (row, task) => ({
    id: row.id, title: row.title, goal: row.prompt, status: row.status, revision: row.updatedAt,
    next: row.status === 'active' ? row.scheduledAt : null, scheduledAt: row.scheduledAt, lastDelivery: row.lastDelivery?.deliveredAt,
    repeat: row.kind === 'at' ? 'once' : row.kind, timeZone: row.timeZone, time: row.time?.slice(0, 5), weekday: row.weekdays?.[0],
    ...(task ? { taskId: task.id, result: task.result, latest: task.history.at(-1)?.text } : { native: true }),
  })
  function requireSchedule() {
    const service = native()
    if (!service) throw new InputError('此 DSH 配置未启用定时任务。')
    return service
  }

  async function list(state = store.read()) {
    const service = native()
    if (!service) return []
    const bySession = new Map(state.tasks.filter(task => task.kind === 'schedule').map(task => [task.sessionId, task]))
    return (await service.catalog()).flatMap(row => {
      const task = bySession.get(row.target.sessionId)
      const related = row.target.sessionId === runtime.main || row.involvedSessionIds?.includes(runtime.main)
      return task || related ? [toMaid(row, task)] : []
    })
  }

  const creating = new Map()
  function realize(task) {
    if (creating.has(task.id)) return creating.get(task.id)
    const run = (async () => {
      const service = requireSchedule()
      let row = (await service.catalog()).find(row => row.target.kind === 'session' && row.target.sessionId === task.sessionId)
      if (!row) {
        await runtime.ensureSession(task.sessionId)
        try {
          row = await service.create({ title: task.title, prompt: task.goal, timing: task.scheduleTiming,
            target: { kind: 'session', sessionId: task.sessionId } })
        } catch (error) {
          const invalid = onceTimingError(error, task.scheduleTiming.kind)
          if (!invalid) throw error
          // A rejected timing never reached native storage and cannot succeed by retrying it.
          await store.mutate(state => { state.tasks = state.tasks.filter(item => item.id !== task.id) })
          throw invalid
        }
      }
      await store.mutate(state => { runtime.readTask(task.id, state).schedulePending = false })
      return toMaid(row, task)
    })().finally(() => creating.delete(task.id))
    creating.set(task.id, run)
    return run
  }

  async function create(input, origin) {
    requireSchedule()
    const title = required(input.title, '定时任务名称', 120)
    const goal = required(input.goal, '定时任务目标', 12000)
    const timing = scheduleTiming(input)
    const task = await store.mutate(state => {
      const prior = origin && state.tasks.find(item => item.origin === origin && item.kind === 'schedule'
        && item.title === title && item.goal === goal)
      if (prior) return prior
      const row = { id: randomUUID(), sessionId: 'session-' + randomUUID(), kind: 'schedule',
        title, goal, origin, status: 'waiting', scheduleTiming: timing, schedulePending: true, createdAt: Date.now(),
        history: [], result: '', workspaceId: null }
      state.tasks.push(row)
      return row
    })
    return realize(task)
  }

  async function edit(input) {
    const service = requireSchedule()
    const current = (await list()).find(row => row.id === input.id)
    if (!current) throw new InputError('找不到这项定时任务。')
    if (current.native && typeof input.active !== 'boolean') {
      throw new InputError('请在 DSH 的「自动化任务」中调整这项安排的时间规则。')
    }
    const patch = typeof input.active === 'boolean' ? { active: input.active } : { timing: scheduleTiming(input) }
    let row
    try {
      row = await service.edit({ id: current.id, action: 'update', patch,
        expectedUpdatedAt: input.revision ?? null })
    } catch (error) {
      throw onceTimingError(error, patch.timing?.kind ?? (current.repeat === 'once' ? 'at' : undefined)) ?? error
    }
    if (row.code) throw new InputError('定时安排已变化，请刷新后再操作。')
    return toMaid(row, current.taskId === undefined ? undefined : runtime.readTask(current.taskId))
  }

  return { available, list, create, edit,
    async recover() {
      if (!available()) return
      const state = store.read()
      for (const task of state.tasks.filter(item => item.kind === 'schedule' && item.schedulePending)) {
        try { await realize(task) }
        catch (error) { logWarn(ctx, 'Narwal 定时任务待恢复：' + error.message) }
      }
    },
  }
}
