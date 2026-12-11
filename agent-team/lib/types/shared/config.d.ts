import { z } from 'zod';
import type { TeamConfig, TeamDraft, TeamRole } from './types.ts';
/**
 * The conversation's own Agent commands the team: it is never part of a saved
 * template. This stand-in applies the Commander prompt and tool policy to the
 * root Agent, while the root keeps the conversation's own model.
 */
export declare const COMMANDER_ROLE: TeamRole;
export declare const roleModelSchema: z.ZodObject<{
    provider: z.ZodString;
    model: z.ZodString;
    reasoningEffort: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export declare const teamDraftSchema: z.ZodType<TeamDraft>;
export declare const teamConfigSchema: z.ZodType<TeamConfig>;
/** Drop a legacy Commander role so every caller only sees teammates. */
export declare function normalizeTeam(team: TeamConfig): TeamConfig;
export declare function teamForLaunch(team: TeamConfig): TeamConfig;
