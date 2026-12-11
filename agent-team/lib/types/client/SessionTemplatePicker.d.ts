import type { IWorkspaces, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionTeams, TeamChoice, TeamConfig } from '../shared/types.ts';
import type { Text } from './copy.ts';
export interface PickerOperations {
    list(sessionId: SessionId): Promise<SessionTeams>;
    subscribeList(listener: () => void): () => void;
    launch(team: TeamConfig, workspaceId: WorkspaceId, dismiss: () => void): Promise<void>;
    switchTeam(sessionId: SessionId, assignment: string | null, team: TeamChoice | null): Promise<SessionTeams>;
}
type MenuProps = PropsRuntime<'conversation.input.model.options'>;
type PickerProps = Pick<MenuProps, 'sessionId' | 'locked' | 'dismiss'> & {
    t: Text;
    operations: PickerOperations;
    workspaces: IWorkspaces['list'];
    isNew: boolean;
};
export declare function SessionTemplatePicker(props: Omit<PickerProps, 'isNew'> & Pick<MenuProps, 'useProjection' | 'useSession' | 'useSessions'>): import("react/jsx-runtime").JSX.Element | null;
export {};
