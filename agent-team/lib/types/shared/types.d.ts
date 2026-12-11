export type RoleKind = 'commander' | 'worker' | 'reviewer' | 'custom';
export interface RoleModel {
    provider: string;
    model: string;
    /** Adapter-owned reasoning effort id; omitted means the model default. */
    reasoningEffort?: string;
}
export interface TeamRole {
    id: string;
    kind: RoleKind;
    name: string;
    description: string;
    /** Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization. */
    models: RoleModel[];
    maxInstances: number;
    promptOverride: string | null;
    preferredSkills: string[];
}
export interface TeamDraft {
    id: string | null;
    revision: number;
    name: string;
    roles: TeamRole[];
}
export interface TeamConfig {
    id: string;
    revision: number;
    name: string;
    roles: TeamRole[];
}
export interface SkillChoice {
    name: string;
    description: string;
}
export interface TeamChoice {
    id: string;
    revision: number;
}
export interface SessionTeams {
    active: (TeamChoice & {
        name: string;
        assignment: string;
    }) | null;
    templates: TeamConfig[];
}
/** One live agent node in the team graph view. */
export interface TeamGraphNode {
    id: string;
    /** Agent name inside the subagent tree; the Commander root is `lead`. */
    name: string;
    roleName: string;
    /** Configured role kind, or `teammate` for a native Agent Teams subagent. */
    kind: RoleKind | 'teammate';
    /** True while the agent is producing output. */
    running: boolean;
    /** Latest assistant output snippet, empty before the first message. */
    summary: string;
}
/** One directed message edge, always the newest message in that direction. */
export interface TeamGraphEdge {
    id: string;
    from: string;
    to: string;
    message: string;
    time: number;
    /** How many messages travelled this direction in the current assignment. */
    count: number;
}
/** Point-in-time team graph for one root conversation. */
export interface TeamGraph {
    /** False when the conversation has no saved team assignment. */
    active: boolean;
    teamName: string | null;
    generation: string | null;
    nodes: TeamGraphNode[];
    edges: TeamGraphEdge[];
}
