import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace';
import type { SessionTeams, TeamChoice, TeamConfig } from '../shared/types.ts';
import type { LiveTeam } from './live.ts';
import type { TeamStore } from './store.ts';
export declare const TEAM_PRESET = "standard";
export declare class TeamRuntime {
    private readonly ctx;
    private readonly store;
    private readonly live;
    private readonly seats;
    private readonly installed;
    private readonly activeRuns;
    constructor(ctx: Context, store: TeamStore, live: LiveTeam);
    launch(team: TeamConfig, workspaceId: WorkspaceId, signal: AbortSignal): Promise<SessionId>;
    trackRun(runId: string, parentId: SessionId): void;
    finishRun(runId: string): void;
    switchTeam(sessionId: SessionId, assignment: string | null, choice: TeamChoice | null, signal: AbortSignal): Promise<SessionTeams>;
    private changeAssignment;
    attach(agent: Agent, initialize: boolean, signal?: AbortSignal): Promise<void>;
    private install;
    detach(agent: Agent): void;
    close(): void;
    private guardMemberReferences;
    private registerSpawn;
    private spawn;
    /** First model of the role's ordered list whose route resolves; later entries are fallbacks. */
    private pickModel;
}
