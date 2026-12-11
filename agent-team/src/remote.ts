import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { ZodError } from 'zod'
import type { SessionTeams, SkillChoice, TeamChoice, TeamConfig, TeamDraft, TeamGraph } from './shared/types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'agent-team-config/rejected': { readonly reason: string }
  }
}

interface TeamOperations {
  list(): TeamConfig[]
  listForSession(rootSessionId: string): SessionTeams
  save(draft: TeamDraft): Promise<TeamConfig>
  remove(teamId: string, revision: number): Promise<boolean>
  skills(workspaceId: string | null, signal: AbortSignal): Promise<SkillChoice[]>
  launch(teamId: string, revision: number, workspaceId: string, signal: AbortSignal): Promise<string>
  switchTeam(sessionId: string, assignment: string | null, choice: TeamChoice | null, signal: AbortSignal): Promise<SessionTeams>
  graph(rootSessionId: string): TeamGraph
}

export class TeamConfigRemote extends TypertRemoteService {
  constructor(ctx: Context, private readonly operations: TeamOperations) {
    super(ctx, 'teamConfig')
  }

  @Remote
  list(): TeamConfig[] {
    return this.operations.list()
  }

  @Remote
  listForSession(rootSessionId: string): SessionTeams {
    return this.operations.listForSession(rootSessionId)
  }

  @Remote
  save(draft: TeamDraft): Promise<TeamConfig> {
    return this.checked(() => this.operations.save(draft))
  }

  @Remote
  deleteTemplate(teamId: string, revision: number): Promise<boolean> {
    return this.checked(() => this.operations.remove(teamId, revision))
  }

  @Remote
  skills(workspaceId: string | null, signal: AbortSignal): Promise<SkillChoice[]> {
    return this.checked(() => this.operations.skills(workspaceId, signal))
  }

  @Remote
  launch(teamId: string, revision: number, workspaceId: string, signal: AbortSignal): Promise<string> {
    return this.checked(() => this.operations.launch(teamId, revision, workspaceId, signal))
  }

  @Remote
  switchTeam(sessionId: string, assignment: string | null, choice: TeamChoice | null, signal: AbortSignal): Promise<SessionTeams> {
    return this.checked(() => this.operations.switchTeam(sessionId, assignment, choice, signal))
  }

  @Remote
  graph(rootSessionId: string): Promise<TeamGraph> {
    return this.checked(async () => this.operations.graph(rootSessionId))
  }

  private async checked<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      const reason = error instanceof ZodError
        ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n')
        : error instanceof Error ? error.message : 'The team operation failed'
      throw new RemoteError('agent-team-config/rejected', reason, { reason })
    }
  }
}
