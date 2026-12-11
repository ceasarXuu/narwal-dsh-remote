import type { RoleKind } from '../shared/types.ts'

const collaboration = new Set([
  'skill', 'list_agents', 'send_message', 'wait_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
])
const coordination = new Set(['team_spawn', 'ask_user_question', 'interrupt_agent'])
const artifactReads = new Set(['read', 'ls', 'glob', 'grep', 'list_dir', 'web_fetch', 'web_search'])
const execution = new Set([
  'edit', 'write', 'bash', 'pwsh', 'apply_patch', 'todo_write',
  'job_list', 'job_output', 'job_kill',
])

/** Gate end capabilities independently of a role's editable instructions. */
export function roleToolAllowed(kind: RoleKind, tool: string): boolean {
  if (collaboration.has(tool)) return true
  if (kind === 'commander') return coordination.has(tool)
  if (artifactReads.has(tool)) return true
  return kind === 'worker' && execution.has(tool)
}
