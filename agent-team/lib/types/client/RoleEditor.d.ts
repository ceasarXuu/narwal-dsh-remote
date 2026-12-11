import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller';
import type { SkillChoice, TeamRole } from '../shared/types.ts';
import type { Text } from './copy.ts';
interface Props {
    role: TeamRole;
    models: ModelCatalog['groups'];
    skills: SkillChoice[];
    skillStatus: 'ready' | 'loading' | 'failed';
    t: Text;
    onChange(role: TeamRole): void;
    remove(): void;
}
export declare function RoleEditor({ role, models, skills, skillStatus, t, onChange, remove }: Props): import("react/jsx-runtime").JSX.Element;
export {};
