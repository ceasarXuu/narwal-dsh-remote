import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import type {} from '@deepseek-ai/dsh-agent-team'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { RoleModel, SessionTeams, TeamChoice, TeamConfig, TeamRole } from '../shared/types.ts'
import { COMMANDER_ROLE } from '../shared/config.ts'
import { defaultPrompt } from '../shared/prompts.ts'
import { SeatAdmission } from './admission.ts'
import type { LiveTeam } from './live.ts'
import { roleToolAllowed } from './tool-policy.ts'
import type { TeamSnapshot, TeamStore } from './store.ts'

export const TEAM_PRESET = 'standard'
const SPAWN_TOOL = 'team_spawn'
const busyMessage = 'Wait for this conversation and its teammates to finish before switching teams.'

function listAgentToolNames(toolsService: unknown, agent: Agent): string[] {
  const svc = toolsService as {
    getAll?: (scope?: Agent) => unknown
    definitions?: (scope?: Agent) => unknown
  } | null | undefined
  if (!svc) return []
  let list: unknown
  try {
    if (typeof svc.getAll === 'function') {
      list = svc.getAll(agent)
    } else if (typeof svc.definitions === 'function') {
      list = svc.definitions(agent)
    }
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  const names: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const name = typeof item === 'string'
      ? item
      : item && typeof item === 'object' && 'name' in item
        ? (item as { name?: unknown }).name
        : undefined
    if (typeof name !== 'string' || !name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

export class TeamRuntime {
  private readonly seats = new SeatAdmission()
  private readonly installed = new Map<Agent, () => void>()
  private readonly activeRuns = new Map<string, Agent>()

  constructor(private readonly ctx: Context, private readonly store: TeamStore, private readonly live: LiveTeam) {}

  async launch(team: TeamConfig, workspaceId: WorkspaceId, signal: AbortSignal): Promise<SessionId> {
    signal.throwIfAborted()
    const sessionId = `session-${randomUUID()}` as SessionId
    await this.store.setRoot(sessionId, this.store.createSnapshot(team, undefined, 0))
    signal.throwIfAborted()
    const created = await this.ctx.sessionController.create({ workspaceId, sessionId, agentPreset: TEAM_PRESET })
    if (created.sessionId !== sessionId) throw new Error('DSH did not assign the reserved team session')
    return sessionId
  }

  trackRun(runId: string, parentId: SessionId): void {
    const parent = this.ctx.agents.get(parentId)
    if (parent !== undefined) this.activeRuns.set(runId, this.ctx.subagents.rootOf(parent))
  }

  finishRun(runId: string): void {
    this.activeRuns.delete(runId)
  }

  async switchTeam(
    sessionId: SessionId, assignment: string | null, choice: TeamChoice | null, signal: AbortSignal,
  ): Promise<SessionTeams> {
    signal.throwIfAborted()
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved || resolved.agent.session.header.origin === 'subagent') {
      throw new Error('Choose a team from the main conversation.')
    }
    const root = resolved.agent
    if (root.inbox.nextTurn.length !== 0 || root.inbox.nextStep.length !== 0) throw new Error(busyMessage)
    try {
      return root.runMaintenance(lock => this.changeAssignment(root, assignment, choice, AbortSignal.any([lock, signal])))
    } catch {
      throw new Error(busyMessage)
    }
  }

  private async changeAssignment(
    root: Agent, assignment: string | null, choice: TeamChoice | null, signal: AbortSignal,
  ): Promise<SessionTeams> {
    signal.throwIfAborted()
    const previous = this.store.rootSnapshot(root.id)
    const state = this.store.listForSession(root.id)
    if ((state.active?.assignment ?? null) !== assignment) {
      throw new Error('The team selection changed in another window. Choose the team again.')
    }
    if (choice === null ? previous === undefined
      : previous?.team.id === choice.id && previous.team.revision === choice.revision) return state

    const team = choice === null ? undefined : this.store.getTeam(choice.id, choice.revision)
    const beforeModel = root.model.current()
    const savedNativeModel = previous?.nativeModel as Readonly<ModelSelection> | undefined
    const nativeModel = previous === undefined ? beforeModel : savedNativeModel ?? defaultModel(root)
    const next = team === undefined
      ? undefined
      : this.store.createSnapshot(team, nativeModel, Number(root.session.seq))
    const children = await this.ctx.subagents.listDescendants(root.id, signal)
    if (children.some(child => child.kind === 'diagnostic' || child.activity === 'running'
      || this.ctx.agents.get(child.id)?.status === 'running')
      || [...this.activeRuns.values()].includes(root)) throw new Error(busyMessage)
    if (!this.ctx.agentTeams.isEnabled(root)) throw new Error('Enable intelligent team collaboration to switch teams.')
    if (this.ctx.agentTeams.listTasks(root).some(task => task.status !== 'completed')) {
      throw new Error('Finish the open tasks on the team board before switching teams.')
    }
    signal.throwIfAborted()

    this.detach(root)
    let committed = false
    try {
      if (next === undefined && nativeModel !== undefined) {
        root.model.select(nativeModel)
        await this.ctx.sessions.flush(root.session)
      }
      await this.store.setRoot(root.id, next)
      committed = true
      if (next !== undefined) this.install(root, root.id, next, COMMANDER_ROLE)
    } catch (error) {
      if (committed) await this.store.setRoot(root.id, previous)
      if (previous !== undefined) this.install(root, root.id, previous, COMMANDER_ROLE)
      else if (beforeModel !== undefined) root.model.select(beforeModel)
      throw error
    }
    return this.store.listForSession(root.id)
  }

  async attach(agent: Agent, initialize: boolean, signal?: AbortSignal): Promise<void> {
    if (this.installed.has(agent)) return
    const bound = this.store.binding(agent.id)
    if (bound === undefined) return
    const { role, snapshot, rootId } = bound
    if (rootId !== agent.id && this.store.rootSnapshot(rootId) === undefined) return
    this.install(agent, rootId, snapshot, role, bound.model)
    if (rootId === agent.id && initialize) {
      try {
        await this.ctx.agentTeams.setEnabled(agent, true, signal)
      } catch (error) {
        this.detach(agent)
        throw error
      }
    }
  }

  private install(agent: Agent, rootId: string, snapshot: TeamSnapshot, role: TeamRole, chosen?: RoleModel): void {
    // The Commander keeps the conversation's own model; only teammates are pinned.
    const model = chosen ?? role.models[0]
    const disposers: Array<() => void> = []
    const dispose = () => {
      for (const release of disposers.splice(0).reverse()) release()
    }
    try {
      // The mask applies to inherited definitions. The guard also covers local tools and late registrations.
      const allToolNames = listAgentToolNames(agent.ctx.tools, agent)
      const allowed = allToolNames.filter(name => roleToolAllowed(role.kind, name))
      if (allToolNames.length > 0) {
        disposers.push(agent.ctx.tools.restrict({ allow: allowed }))
      }
      disposers.push(
        agent.ctx.tools.guard(exec => roleToolAllowed(role.kind, exec.name)
          ? undefined : `Team role ${role.name} cannot use ${exec.name}`),
      )
      if (model !== undefined) {
        disposers.push(agent.ctx.on('agent/pre-step', ({ modelSelection }, next) => {
          const same = modelSelection.provider === model.provider
            && modelSelection.model === model.model
            && (modelSelection.reasoningEffort ?? undefined) === (model.reasoningEffort ?? undefined)
          if (!same) {
            // Queue the team model for the next attempt, since this step already fixed its selection.
            agent.model.select(selectionOf(model))
            const effort = model.reasoningEffort === undefined ? '' : ` (${model.reasoningEffort})`
            throw new Error(`Team role “${role.name}” uses ${model.provider}/${model.model}${effort}. Send the message again with that model selected.`)
          }
          return next()
        }))
      }
      disposers.push(agent.ctx.systemPrompt.section({
        name: 'agent-team-config:role',
        order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
        text: promptFor(snapshot, role),
        interpolate: false,
      }))
      if (rootId === agent.id) {
        disposers.push(this.registerSpawn(agent, snapshot))
        if (snapshot.generation !== undefined) {
          disposers.push(this.guardMemberReferences(agent, snapshot.generation))
        }
      }
      if (model !== undefined) agent.model.select(selectionOf(model))
      this.installed.set(agent, dispose)
    } catch (error) {
      this.installed.delete(agent)
      dispose()
      throw error
    }
  }

  detach(agent: Agent): void {
    this.installed.get(agent)?.()
    this.installed.delete(agent)
  }

  close(): void {
    for (const agent of this.installed.keys()) this.detach(agent)
  }

  private guardMemberReferences(root: Agent, generation: string): () => void {
    return root.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec.name
      const args = exec.arguments as { agent?: unknown; owner?: unknown } | null
      const target = name === 'team_task_update' ? args?.owner
        : name === 'send_message' || name === 'interrupt_agent' ? args?.agent
          : undefined
      if (typeof target === 'string') {
        const id = await this.ctx.subagents.resolveName(root, target, exec.signal)
        if (id !== root.id && !this.store.isCurrentMember(id, root.id, generation)) {
          return { kind: 'deny', reason: 'This teammate belongs to a previous team. Start or reuse a member of the current team.' }
        }
      }
      return next()
    })
  }

  private registerSpawn(root: Agent, snapshot: TeamSnapshot): () => void {
    return root.ctx.tools.register(defineTool({
      name: SPAWN_TOOL,
      description: 'Start one fresh teammate from a configured role. Each role has a fixed seat limit. Use send_message to reuse a teammate.',
      parameters: {
        roleId: { type: 'string', required: true, description: 'The configured role ID from the team roster.' },
        task: { type: 'string', required: true, description: 'A task brief with the objective, scope, acceptance criteria and relevant artifact references.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { name: { type: 'string', required: true } },
        },
        render: (_args, result) => [{ type: 'text', text: `Started team member ${result.name}` }],
      },
      isConcurrencySafe: () => true,
      execute: (args, exec) => {
        if (exec.agent !== root) throw new Error('Only the active team Commander can start members')
        return this.spawn(root, snapshot, args.roleId, args.task, exec.signal)
      },
    }))
  }

  private async spawn(root: Agent, snapshot: TeamSnapshot, roleId: string, task: string, signal: AbortSignal) {
    const index = snapshot.team.roles.findIndex(role => role.id === roleId && role.kind !== 'commander')
    const role = snapshot.team.roles[index]
    if (role === undefined) throw new Error('Choose a configured teammate role')
    if (!task.trim()) throw new Error('Provide a task brief')
    const suffix = snapshot.generation === undefined ? '' : `-${snapshot.generation.slice(-10)}`
    const prefix = `${role.kind}-${(index + 1).toString(36)}${suffix}`
    return this.seats.start(root.id, prefix, role.maxInstances, {
      readNames: async () => {
        signal.throwIfAborted()
        if (!this.ctx.agentTeams.isEnabled(root)) throw new Error('Enable the native Team mode on this conversation')
        const entries = await this.ctx.subagents.listDescendants(root.id, signal)
        return entries.flatMap(entry => entry.kind === 'child' && entry.parentId === root.id && 'name' in entry && entry.name !== undefined
          ? [entry.name] : [])
      },
      start: async name => {
        const chosen = await this.pickModel(role, signal)
        const agentOptions = selectionOf(chosen)
        const childId = randomUUID() as SessionId
        await this.store.bindMember(childId, root.id, role.id, snapshot.generation, chosen)
        signal.throwIfAborted()
        const maxDepth = Math.min(1, this.ctx.subagents.resolveMaxDepth(undefined) ?? 1)
        const started = await this.ctx.subagents.startActivation({
          provider: 'spawn', parent: root, label: role.name, delivery: 'parent', name, childId,
          agentPreset: TEAM_PRESET, agentOptions, signal, maxDepth,
          prompt: [{ type: 'text', text: task }],
        })
        const memberName = started.name ?? name
        this.live.noteSpawn(root.id, childId, memberName, role, task)
        return { name: memberName }
      },
    })
  }

  /** First model of the role's ordered list whose route resolves; later entries are fallbacks. */
  private async pickModel(role: TeamRole, signal: AbortSignal): Promise<RoleModel> {
    for (const model of role.models) {
      try {
        await this.ctx.llm.resolveCallConfig(selectionOf(model), signal)
        return model
      } catch (error) {
        if (signal.aborted) throw error
      }
    }
    throw new Error(role.models.length === 0
      ? `Select at least one model for “${role.name}”`
      : `No configured model is available for “${role.name}”`)
  }
}

function defaultModel(agent: Agent): ModelSelection | undefined {
  const { provider, model, reasoningEffort } = agent.options
  return provider === undefined || model === undefined ? undefined : { provider, model, reasoningEffort }
}

/** Stored ids are plain strings; the LLM APIs brand the effort id. */
function selectionOf(model: RoleModel): { provider: string; model: string; reasoningEffort?: ReasoningEffortId } {
  return model.reasoningEffort === undefined
    ? { provider: model.provider, model: model.model }
    : { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort as ReasoningEffortId }
}

function promptFor(snapshot: TeamSnapshot, role: TeamRole): string {
  const identity = `Managed DSH team ${JSON.stringify(snapshot.team.name)}. Your configured role is ${JSON.stringify(role.name)} (${role.kind}).`
  const rolePrompt = snapshot.prompts[role.id] ?? (role.kind === 'commander' ? defaultPrompt('commander') : '')
  if (role.kind !== 'commander') {
    return [identity, 'Coordinate via the native task board and report to the Commander using send_message with agent "lead".', rolePrompt].filter(Boolean).join('\n\n')
  }
  const roster = snapshot.team.roles
    .filter(item => item.kind !== 'commander')
    .map(({ id, name, kind, description, maxInstances }) => ({ id, name, kind, description, maxInstances }))
  return [
    identity,
    'Coordinate only. Use team_spawn with a configured role ID and a concrete task brief. Use list_agents and send_message to reuse the members below.',
    snapshot.generation === undefined ? '' : `Current teammate names contain -${snapshot.generation.slice(-10)}-. Treat older members as conversation history.`,
    JSON.stringify(roster, null, 2),
    rolePrompt,
  ].filter(Boolean).join('\n\n')
}
