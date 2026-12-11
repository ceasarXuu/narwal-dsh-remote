import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamGraph, TeamRole } from '../shared/types.ts';
import type { TeamStore } from './store.ts';
/**
 * Live, memory-only team telemetry for the graph view: who is on the team, who is
 * producing output, and the newest message in each direction. Nothing is stored,
 * and switching teams resets the picture instead of keeping history.
 *
 * Seats outlive their Agent: DSH disposes a teammate's Agent when its turn ends
 * and resumes it on the next message, so the member set comes from bindings and
 * the live subagent tree instead of the Agent registry. Each assignment records
 * its first session seq, so a replayed summary or message never crosses teams.
 */
export declare class LiveTeam {
    private readonly ctx;
    private readonly store;
    private readonly states;
    constructor(ctx: Context, store: TeamStore);
    /** Record one `team_spawn`: the new seat and the Commander's task brief. */
    noteSpawn(rootId: string, childId: string, name: string, role: TeamRole, task: string): void;
    /** Root agent disposed: drop its whole picture. Member seats survive their Agents. */
    forget(agent: Agent): void;
    /**
     * A member Session was torn down with its Agent. Only the root owns a picture:
     * a member seat stays until the subagent tree and its binding both drop it.
     */
    forgetSession(sessionId: string): void;
    close(): void;
    /** Current graph for one root conversation; empty when no team is active. */
    graph(rootId: string): TeamGraph;
    /** `session/event` feed: newest output, and messages once their send succeeds. */
    onSessionEvent(session: {
        id: string;
    }, event: SessionEvent): void;
    /** Record one delivered send, or keep it pending until its target is known. */
    private deliver;
    /** Resolve a native member name that the tree learned after the seat list. */
    private resolveTarget;
    /** Retry sends whose target was not known when the result arrived. */
    private retryPending;
    private nativeEnabled;
    /** Map any tracked session to the conversation root that owns it. */
    private rootOf;
    private seatOf;
    private openEdge;
    private prunePending;
    /** Reset on a new assignment; hydrate current members and current output once. */
    private ensure;
    /** Fill the first picture from live Sessions so the tab is useful immediately. */
    private hydrate;
    /** Replay this assignment's newest events into summaries and message edges. */
    private scanSession;
    /** Configured members come from bindings, which outlive their disposed Agents. */
    private fillConfiguredSeats;
    /** Re-read the live subagent tree; a disposed teammate's Agent must not drop its seat. */
    private syncMembers;
}
