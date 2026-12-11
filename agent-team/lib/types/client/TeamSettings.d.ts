import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller';
import type { SkillChoice, TeamConfig, TeamDraft } from '../shared/types.ts';
import type { Text } from './copy.ts';
export interface Operations {
    list(): Promise<TeamConfig[]>;
    save(team: TeamDraft): Promise<TeamConfig>;
    remove(team: TeamConfig): Promise<boolean>;
    models(): Promise<ModelCatalog>;
    skills(signal: AbortSignal): Promise<SkillChoice[]>;
}
export declare function TeamSettings({ t, operations }: {
    t: Text;
    operations: Operations;
}): import("react/jsx-runtime").JSX.Element;
export declare function errorText(error: unknown): string;
