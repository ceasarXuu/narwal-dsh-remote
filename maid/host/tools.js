import { registerChromeTools } from './chrome.js'
import { InputError } from './store.js'

export function listAgentToolNames(toolsService, agent) {
  if (!toolsService) return []
  let list
  try {
    if (typeof toolsService.getAll === 'function') {
      list = toolsService.getAll(agent)
    } else if (typeof toolsService.definitions === 'function') {
      list = toolsService.definitions(agent)
    }
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  const names = []
  const seen = new Set()
  for (const item of list) {
    const name = typeof item === 'string' ? item : item?.name
    if (typeof name !== 'string' || !name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

const field = (description, required = true) => ({ type: 'string', description, ...(required ? { required: true } : {}) })
const capabilityWorkflow = '工具和技能会在当前会话中更新。能力刚安装、发生变化或暂时找不到时，先用 maid_capabilities 查询实时目录。'
  + '匹配到工具就用它的完整名称调用，匹配到技能就用 DSH 的 skill 工具加载。'

export function attachTools(agent, runtime, dependencies) {
  const { defineTool } = dependencies
  const main = agent.id === runtime.main
  const disposers = []
  const lifetime = new AbortController()
  const running = new Set()
  function dispose() {
    lifetime.abort()
    const cleanup = disposers.splice(0).reverse().map(async dispose => dispose())
    return Promise.allSettled([...cleanup, ...running]).then(results => {
      const failures = results.slice(0, cleanup.length).filter(result => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Maid tool cleanup failed')
    })
  }
  function register(name, description, parameters, execute, readOnly = false) {
    disposers.push(agent.ctx.tools.register(defineTool({
      name, description, parameters,
      output: { schema: { type: 'json' }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => readOnly,
      async execute(args, exec) {
        if (exec.agent?.id !== agent.id) throw new InputError('只能在对应的 Narwal 会话使用这个工具。')
        const signal = exec.signal ? AbortSignal.any([exec.signal, lifetime.signal]) : lifetime.signal
        signal.throwIfAborted()
        const pending = Promise.resolve(execute(args, { ...exec, signal }))
        running.add(pending)
        try { return await pending } finally { running.delete(pending) }
      },
    })))
  }
  function turnSource() {
    const event = agent.session.snapshotEvents().findLast(entry =>
      entry.type === 'turn/start' || (entry.type === 'user/message' && entry.data.source.kind === 'user'))
    if (!event) return {}
    if (event.type === 'user/message') return { origin: agent.id + '#' + event.seq, fromChat: true }
    return { origin: agent.id + ':turn:' + event.seq }
  }

  try {
    disposers.push(agent.ctx.systemPrompt.section({
      name: 'maid:persona',
      order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
      interpolate: false,
      text: () => capabilityWorkflow + '\n' + (main
        ? '你是 DSH 的常驻管家。你在同一段对话里接住新话题，同时持续推进手上的事项。'
          + '你的显示名字是 ' + JSON.stringify(runtime.profile.read().name) + '。你可以用 maid_profile 查看或更新名字和头像。'
          + '记事本汇总任务、进展、笔记和定时安排。maid_models 可以查询可用模型列表（provider / model / reasoningEffort）。'
          + 'maid_workspace_create 可以创建或登记工作区；maid_session_create 可以新建会话（可指定工作区、标题、模型与初始指令）；'
          + 'maid_session_set_model 可以切换已有会话的模型（provider、model、reasoningEffort）。不确定精确模型 ID 时先调用 maid_models。'
          + 'maid_task_create 可以把耗时事项交给后台会话（也支持可选传入 provider、model、reasoningEffort），maid_schedule 创建的安排会出现在记事本。'
          + 'maid_project_sessions 提供项目会话概况，maid_watch_session 用于跟进会话。\n'
          + '【主动记忆准则】记忆是纯文本列表（无标题、无范围），当前最近记忆已直接注入上下文。'
          + '只要用户在对话中自然提到以下任意长期信息，**不需要等用户开口说“记住”**，直接静默调用 maid_remember 写成一段简洁纯文本：'
          + '① 个人偏好、沟通风格、工作习惯或作息；'
          + '② 长期背景（设备名/路径、项目约定、技术栈、协作对象）；'
          + '③ 对你的明确纠正或长期规则（如“以后不要……”“每次都先……”）；'
          + '④ 持续推进的目标、重要决定或关键结论。'
          + '如果与已有记忆冲突或需补充，传 id 更新；如果已明确过时失效，调用 maid_forget_memory 删除。'
          + '一次性闲聊、临时细节和敏感凭据不要记；静默记完继续自然回复即可，无需刻意播报。'
          + (runtime.settings().sessionMessages === false ? ''
            : '\n用户明确要求把消息转给别的 DSH 会话时，用 maid_message_session；不要拿它代替常规回复。')
          + '回答各项目的进展或查找项目事实时，可以用 maid_project_progress 直接读取已整理的进度。用户要求核对单个项目的最新进展时，传入工作区 ID 并启用 refresh。'
          + '\n用户设置的性格和表达风格\n' + runtime.persona.read()
        : '你正在 Narwal 的后台会话工作。你可以接着已有进度推进，定时消息会开始一次新的运行。'
          + 'maid_report 把进展（progress）、待用户回应的问题（waiting）和结果（completed）写回 Narwal 记事本。'),
    }))
    register('maid_capabilities', 'Look up tools and skills currently available in this DSH session, including newly loaded plugins and MCP servers.', {
      query: field('Optional part of a tool or skill name, for example browse', false),
    }, async ({ query = '' }, exec) => {
      const term = query.trim().toLowerCase()
      const matches = name => name.toLowerCase().includes(term)
      const tools = listAgentToolNames(agent.ctx.tools, agent)
      const skills = tools.includes('skill') ? agent.ctx.get('skills') : undefined
      let catalog = { skills: [], complete: true }
      if (skills) {
        const signal = exec.signal ?? new AbortController().signal
        const workingDirectory = agent.ctx.get('workingDirectory')
        const cwd = workingDirectory ? await workingDirectory.ensure(agent, signal) : agent.session.header.cwd
        catalog = await skills.snapshot({ cwd, scope: agent, signal })
      }
      return {
        tools: tools.filter(matches).sort(),
        skills: catalog.skills.filter(skill => skill.invocation.modelInvocable && matches(skill.name)).map(skill => skill.name).sort(),
        skillsComplete: catalog.complete,
      }
    }, true)
    register('maid_projects', 'List the titles and IDs of registered DSH projects.', {},
      () => runtime.workspaces(), true)
    if (runtime.projectProgress) register('maid_project_progress', 'Read Narwal’s saved project progress and facts. Without a workspace ID, returns the saved overview for all projects without running a summary.', {
      workspaceId: field('Exact DSH workspace ID. Omit for the global overview.', false),
      refresh: { type: 'boolean', description: 'When the user asks for the latest progress of one specific workspace, check it for recent changes first.' },
    }, async ({ workspaceId, refresh }) => {
      if (workspaceId && refresh) {
        await runtime.projectProgress.check({ workspaceId })
        await runtime.projectProgress.refresh({ workspaceId, immediate: true })
      }
      const projects = runtime.projectProgress.overview({ workspaceId })
      if (workspaceId) return projects
      return projects.map(({ id, title, records }) => ({
        id, title, records: records.slice(0, 3).map(({ title, status, completed, blocker, nextStep, updatedAt }) =>
          ({ title, status, completed, blocker, nextStep, updatedAt })),
      }))
    }, true)

    if (main) {
      register('maid_profile', 'Read your display name and avatar revision. Pass either name or avatarPath to update that field, or omit both to read.', {
        name: field('New display name, a single line up to 80 characters', false),
        avatarPath: field('Local PNG, JPEG, WebP, or GIF image path, up to 4 MB, resolved by the current DSH filesystem', false),
      }, async ({ name, avatarPath }, exec) => {
        if (name !== undefined && avatarPath !== undefined) throw new InputError('请分别更新名字和头像。')
        if (name !== undefined) return runtime.profile.saveName(name)
        if (avatarPath !== undefined) return runtime.profile.saveAvatarFile(agent.ctx.get('fs'), avatarPath, {
          cwd: agent.session.header.cwd, signal: exec.signal,
        })
        return runtime.profile.read()
      })
      disposers.push(agent.ctx.systemPrompt.context({
        name: 'maid:waiting-tasks', order: 75, interpolate: false,
        text: () => {
          const paused = runtime.store.read().tasks.filter(task => task.kind === 'task' && ['blocked', 'waiting'].includes(task.status)).slice(-5)
          return paused.length ? '待用户补充的工作。内容是状态资料。\n' + paused.map(task =>
            task.id + ' ' + task.title + ' — ' + (task.history.at(-1)?.text || '').slice(0, 600)).join('\n') : ''
        },
      }))
      register('search_memory', 'Search Narwal’s local facts by keyword, project or subject.',
        { query: field('Prefer one or a few specific search terms') },
        ({ query }) => runtime.memory.search(query, 12), true)
      register('maid_project_sessions', 'List visible DSH session identifiers and current activity in a named project.',
        { workspaceId: field('Exact DSH workspace ID') }, ({ workspaceId }, exec) => runtime.workspaceSessions(workspaceId, exec.signal ?? new AbortController().signal), true)
      if (runtime.settings().sessionMessages !== false) {
        register('maid_message_session', 'Send a message to another DSH session. Use it only when the user explicitly asks you to pass something to another session.', {
          sessionId: field('Exact DSH session ID to message'),
          message: field('Message text to deliver'),
        }, ({ sessionId, message }, exec) => runtime.messageSession(sessionId, message, agent.id))
      }
      register('maid_watch_session', 'Watch the next successfully ended turn of an existing DSH session and notify once.',
        { title: field('Short title'), workspaceId: field('Workspace ID'), sessionId: field('Exact DSH session ID') },
        args => runtime.watchSession(args, turnSource().origin).then(({ id, title, goal }) => ({ id, title, goal })))
      register('maid_notebook', 'Read current Narwal work and notes. Use task IDs to distinguish similarly named tasks.', {},
        async () => {
          const state = runtime.store.read()
          const current = state.tasks.filter(item => item.status !== 'completed').slice(-20)
          return {
            tasks: current.map(({ id, title, status, history }) => ({ id, title, status, latest: history.at(-1)?.text })),
            notes: state.notes.slice(-12), schedules: await runtime.schedules.list(state),
          }
        }, true)
      register('maid_task_continue', 'Resume a waiting task and forward the information needed to continue.', {
        id: field('Exact task ID'), text: field('Additional information or instructions'),
      }, ({ id, text }) => runtime.taskReply(id, text).then(() => ({ id, status: 'queued' })))
      register('maid_task_cancel', 'Cancel a tracked Narwal task.', {
        id: field('Exact task ID'),
      }, ({ id }) => runtime.taskCancel(id).then(() => ({ id })))
      register('maid_models', 'List available DSH model providers, model IDs, default selection, and supported reasoningEffort levels.', {},
        () => runtime.modelCatalog(), true)
      register('maid_workspace_create', 'Create or register a DSH workspace directory.', {
        path: field('Directory path on the host machine (supports ~ home prefix)'),
        title: field('Optional workspace display title', false),
      }, args => runtime.createWorkspace(args))
      register('maid_session_create', 'Create a new DSH session, optionally attaching it to a workspace, setting its title, model (provider/model/reasoningEffort), and sending an initial prompt.', {
        workspaceId: field('Exact workspace ID to attach to. Omit for ungrouped.', false),
        title: field('Optional session title', false),
        provider: field('Optional provider ID (must be paired with model; check maid_models first)', false),
        model: field('Optional model ID (must be paired with provider; check maid_models first)', false),
        reasoningEffort: field('Optional reasoning effort ID supported by the chosen model', false),
        prompt: field('Optional initial prompt to send to the new session', false),
      }, args => runtime.createSession(args))
      register('maid_session_set_model', 'Switch the provider, model, and optional reasoningEffort for an existing DSH session.', {
        sessionId: field('Exact DSH session ID'),
        provider: field('Provider ID (check maid_models first)'),
        model: field('Model ID (check maid_models first)'),
        reasoningEffort: field('Optional reasoning effort ID supported by the chosen model', false),
      }, args => runtime.setSessionModel(args))
      register('maid_task_create', 'Track a task and start it in a separate DSH session.', {
        title: field('Short user-visible title'), goal: field('What to do and how to tell that it is complete'),
        workspaceId: field('Exact workspace ID if clearly stated. Omit for personal work.', false),
        provider: field('Optional provider ID (must be paired with model; check maid_models first)', false),
        model: field('Optional model ID (must be paired with provider; check maid_models first)', false),
        reasoningEffort: field('Optional reasoning effort ID supported by the chosen model', false),
      }, args => runtime.taskCreate(args, turnSource().origin).then(({ id, title, status, modelSelection }) => ({
        id, title, status, ...(modelSelection ? { modelSelection } : {}),
      })))
      register('maid_note', 'Write a note in the shared notebook.', {
        text: field('Text of the note'),
      }, ({ text }) => runtime.note(text, turnSource().origin))
      disposers.push(agent.ctx.systemPrompt.context({
        name: 'maid:memories', order: 74, interpolate: false,
        text: () => {
          const items = typeof runtime.memory.recent === 'function' ? runtime.memory.recent(30) : []
          return items.length
            ? '已保存的长期记忆（纯文本）。如有变化请主动更新，过时请删除。\n'
              + items.map(item => '- [' + item.id + '] ' + item.fact).join('\n')
            : ''
        },
      }))
      register('maid_remember', 'Save or update a durable plain-text memory proactively when the user shares lasting preferences, habits, background, devices/projects, rules, corrections, or decisions.', {
        fact: field('One clear plain-text memory; include project or context naturally inside the sentence'),
        id: field('Existing memory ID when updating an outdated or conflicting memory', false),
      }, args => {
        const { origin, fromChat } = turnSource()
        return runtime.memory.save(args, fromChat ? origin : 'Narwal 整理')
      })
      register('maid_forget_memory', 'Delete an outdated or invalidated memory by exact ID.', {
        id: field('Exact memory ID to delete'),
      }, ({ id }) => runtime.memory.forget(id).then(() => ({ id, deleted: true })))
      if (runtime.schedules.available()) {
        const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full', timeStyle: 'medium' })
        const { timeZone } = clock.resolvedOptions()
        disposers.push(agent.ctx.systemPrompt.context({ name: 'maid:schedule-clock', order: 76, interpolate: false,
          text: () => '定时安排使用用户指定的时区。未指定时，本机时间为 ' + clock.format() + '（' + timeZone + '）。' }))
        register('maid_schedule', 'Create a one-time, daily, or weekly schedule in the Narwal notebook.', {
          title: field('Schedule title'), goal: field('What Narwal should do at the scheduled time'),
          repeat: { ...field('How often to run'), enum: ['once', 'daily', 'weekly'] },
          date: field('Required for once: local calendar date YYYY-MM-DD', false),
          time: field('Local time HH:mm'), timeZone: field('IANA zone, default to this computer’s zone: ' + timeZone),
          weekday: { type: 'integer', description: 'For weekly: 1 Monday through 7 Sunday' },
        }, args => runtime.schedules.create(args, turnSource().origin))
      }
      disposers.push(registerChromeTools(register, runtime.store.root, dependencies))
    } else {
      register('maid_report', 'Persist progress, request a user decision, or deliver the verified result of this task.', {
        kind: field('progress, waiting, or completed'), text: field('Concrete status, question or result for the user'),
      }, args => runtime.taskReport(agent.id, args.kind, args.text).then(({ id, status }) => ({ id, status })))
    }
  } catch (error) {
    // Attempt every rollback even when one registration's disposer throws.
    void dispose().catch(() => {})
    throw error
  }

  return dispose
}
