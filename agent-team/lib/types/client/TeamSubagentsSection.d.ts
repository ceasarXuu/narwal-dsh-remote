import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { TeamGraph } from '../shared/types.ts';
import type { Text } from './copy.ts';
export interface RosterOperations {
    graph(sessionId: string): Promise<TeamGraph>;
}
type SectionProps = PropsRuntime<'conversation.session.panel.section'> & {
    t: Text;
    operations: RosterOperations;
    openSession: (sessionId: string) => void;
};
/**
 * Replacement for the shipped subagents section: the same direct-subagent rows,
 * with the role tag the Host knows from the saved team. A Session without a team
 * still lists its subagents, just without tags.
 */
export declare function TeamSubagentsSection({ sessionId, t, operations, openSession, dismissOverlay, useSessions }: SectionProps): import("react/jsx-runtime").JSX.Element | null;
export {};
