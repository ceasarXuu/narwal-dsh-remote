import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-skill'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { LiveTeam } from './host/live.ts'
import { TeamRuntime, TEAM_PRESET } from './host/runtime.ts'
import { TeamStore } from './host/store.ts'
import { TeamConfigRemote } from './remote.ts'
import type { SkillChoice } from './shared/types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    teamConfig: AgentTeamConfig
  }
}

export default class AgentTeamConfig extends TeamConfigRemote {
  static inject = [
    'agents', 'agentPresets', 'agentTeams', 'llm', 'sessionController', 'skills',
    'sessions', 'storageDomain', 'subagents', 'systemPrompt', 'tools', 'typert', 'workspaceRegistry',
  ]
  private store!: TeamStore
  private live!: LiveTeam
  private runtime!: TeamRuntime

  constructor(ctx: Context) {
    super(ctx, {
      list: () => this.store.list(),
      listForSession: rootSessionId => this.store.listForSession(rootSessionId),
      save: draft => this.store.save(draft),
      remove: (id, revision) => this.store.remove(id, revision),
      skills: (workspaceId, signal) => this.listSkills(workspaceId as WorkspaceId | null, signal),
      launch: (teamId, revision, workspaceId, signal) => this.runtime.launch(
        this.store.getTeam(teamId, revision), workspaceId as WorkspaceId, signal,
      ),
      switchTeam: (rootSessionId, assignment, choice, signal) => this.runtime.switchTeam(
        rootSessionId as SessionId, assignment, choice, signal,
      ),
      graph: rootSessionId => this.live.graph(rootSessionId),
    })
  }

  protected async [Service.init](): Promise<void> {
    this.store = await TeamStore.open(this.ctx)
    this.live = new LiveTeam(this.ctx, this.store)
    this.runtime = new TeamRuntime(this.ctx, this.store, this.live)
    this.ctx.effect(() => async () => {
      this.runtime.close()
      this.live.close()
      await this.store.close()
    }, 'agent-team-config: persistence and role scopes')
    this.ctx.effect(() => [
      this.ctx.on('session/event', (session, event) => {
        this.live.onSessionEvent(session, event)
      }),
      this.ctx.on('session/disposed', session => {
        this.live.forgetSession(session.id)
      }),
    ], 'agent-team-config: live team graph')
    this.ctx.on('agent/created', async ({ agent, source, signal }) => {
      await this.runtime.attach(agent, source === 'startup', signal)
    })
    this.ctx.on('agent/disposed', ({ agent }) => { this.runtime.detach(agent); this.live.forget(agent) })
    this.ctx.on('subagent/start', ({ runId, parentSessionId }) => { this.runtime.trackRun(runId, parentSessionId) })
    this.ctx.on('subagent/end', ({ runId }) => { this.runtime.finishRun(runId) })
    await Promise.all(this.ctx.agents.list().map(agent => this.runtime.attach(agent, false)))
  }

  /** Native scoped catalog; an unbound template looks up skills without a project directory. */
  private async listSkills(workspaceId: WorkspaceId | null, signal: AbortSignal): Promise<SkillChoice[]> {
    const workspace = workspaceId === null ? undefined : this.ctx.workspaceRegistry.get(workspaceId)
    if (workspaceId !== null && workspace === undefined) throw new Error('The workspace is unavailable')
    await using scope = await this.ctx.agentPresets.acquireScope(TEAM_PRESET)
    const list = await this.ctx.skills.list({ cwd: workspace?.path, scope: scope.key, signal })
    return list.filter(skill => skill.invocation.modelInvocable)
      .map(({ name, description }) => ({ name, description }))
  }
}
