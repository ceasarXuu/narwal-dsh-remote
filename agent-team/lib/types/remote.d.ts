import type { Context } from '@deepseek-ai/cordis';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { SessionTeams, SkillChoice, TeamChoice, TeamConfig, TeamDraft, TeamGraph } from './shared/types.ts';
declare module '@deepseek-ai/dsh-typert-protocol' {
    interface RemoteErrorDetailsMap {
        'agent-team-config/rejected': {
            readonly reason: string;
        };
    }
}
interface TeamOperations {
    list(): TeamConfig[];
    listForSession(rootSessionId: string): SessionTeams;
    save(draft: TeamDraft): Promise<TeamConfig>;
    remove(teamId: string, revision: number): Promise<boolean>;
    skills(workspaceId: string | null, signal: AbortSignal): Promise<SkillChoice[]>;
    launch(teamId: string, revision: number, workspaceId: string, signal: AbortSignal): Promise<string>;
    switchTeam(sessionId: string, assignment: string | null, choice: TeamChoice | null, signal: AbortSignal): Promise<SessionTeams>;
    graph(rootSessionId: string): TeamGraph;
}
export declare class TeamConfigRemote extends TypertRemoteService {
    private readonly operations;
    constructor(ctx: Context, operations: TeamOperations);
    list(): TeamConfig[];
    listForSession(rootSessionId: string): SessionTeams;
    save(draft: TeamDraft): Promise<TeamConfig>;
    deleteTemplate(teamId: string, revision: number): Promise<boolean>;
    skills(workspaceId: string | null, signal: AbortSignal): Promise<SkillChoice[]>;
    launch(teamId: string, revision: number, workspaceId: string, signal: AbortSignal): Promise<string>;
    switchTeam(sessionId: string, assignment: string | null, choice: TeamChoice | null, signal: AbortSignal): Promise<SessionTeams>;
    graph(rootSessionId: string): Promise<TeamGraph>;
    private checked;
}
export {};
