import type { Context } from '@deepseek-ai/cordis';
import type { ModelSelection } from '@deepseek-ai/dsh-agent';
import { z } from 'zod';
import type { RoleModel, SessionTeams, TeamConfig, TeamDraft } from '../shared/types.ts';
declare const snapshotSchema: z.ZodObject<{
    team: z.ZodType<TeamConfig, unknown, z.core.$ZodTypeInternals<TeamConfig, unknown>>;
    prompts: z.ZodRecord<z.ZodString, z.ZodString>;
    generation: z.ZodOptional<z.ZodString>;
    startSeq: z.ZodOptional<z.ZodNumber>;
    nativeModel: z.ZodOptional<z.ZodObject<{
        provider: z.ZodString;
        model: z.ZodString;
        reasoningEffort: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type TeamSnapshot = z.infer<typeof snapshotSchema>;
export declare class TeamStore {
    private readonly domain;
    private templateWrites;
    /** rootId → memberId → binding, so the graph's poll does not rescan every binding. */
    private memberIndex;
    private constructor();
    static open(ctx: Context): Promise<TeamStore>;
    close(): Promise<void>;
    list(): TeamConfig[];
    listForSession(rootId: string): SessionTeams;
    save(input: TeamDraft): Promise<TeamConfig>;
    remove(id: string, revision: number): Promise<boolean>;
    private writeTemplate;
    getTeam(id: string, revision: number): TeamConfig;
    createSnapshot(team: TeamConfig, nativeModel?: Readonly<ModelSelection>, startSeq?: number): TeamSnapshot;
    rootSnapshot(rootId: string): TeamSnapshot | undefined;
    setRoot(rootId: string, next?: TeamSnapshot): Promise<void>;
    bindMember(childId: string, rootId: string, roleId: string, generation?: string, model?: RoleModel): Promise<void>;
    /** Member bindings of one root, used to seed the live graph without scanning agents. */
    membersOf(rootId: string): Array<{
        id: string;
        roleId: string;
        generation?: string;
    }>;
    private memberIndexNow;
    /** Root session that owns a member binding, for live event routing. */
    rootIdOf(sessionId: string): string | undefined;
    isCurrentMember(childId: string, rootId: string, generation: string): boolean;
    binding(sessionId: string): {
        rootId: string;
        snapshot: {
            team: TeamConfig;
            prompts: Record<string, string>;
            generation?: string | undefined;
            startSeq?: number | undefined;
            nativeModel?: {
                provider: string;
                model: string;
                reasoningEffort?: string | undefined;
            } | undefined;
        };
        role: import("../shared/types.ts").TeamRole;
        model?: undefined;
    } | {
        rootId: string;
        snapshot: {
            team: TeamConfig;
            prompts: Record<string, string>;
            generation?: string | undefined;
            startSeq?: number | undefined;
            nativeModel?: {
                provider: string;
                model: string;
                reasoningEffort?: string | undefined;
            } | undefined;
        };
        role: import("../shared/types.ts").TeamRole;
        model: {
            provider: string;
            model: string;
            reasoningEffort?: string | undefined;
        } | undefined;
    } | undefined;
}
export {};
