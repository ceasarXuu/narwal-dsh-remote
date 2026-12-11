import type { RoleKind } from '../shared/types.ts';
/** Gate end capabilities independently of a role's editable instructions. */
export declare function roleToolAllowed(kind: RoleKind, tool: string): boolean;
