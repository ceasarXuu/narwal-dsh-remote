import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import contribution from '../../lib/typert.remote-client.js'
import { en, zh } from './copy.ts'
import { SessionTemplatePicker, type PickerOperations } from './SessionTemplatePicker.tsx'
import { TeamSubagentsSection, type RosterOperations } from './TeamSubagentsSection.tsx'
import { TeamSettings, type Operations } from './TeamSettings.tsx'

export const inject = ['locale', 'remote', 'slots', 'uiWorkspace', 'workspaces']

function value<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw result.error
  return result.value
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.remote.$mount(contribution), 'agent-team-config: Remotes')
  ctx.effect(() => ctx.locale.register('teamConfig', { en, zh }), 'agent-team-config: translations')
  ctx.inject(['remote.teamConfig', 'remote.session'], scope => {
    const listeners = new Set<() => void>()
    const changed = () => { for (const listener of listeners) listener() }
    const operations: Operations = {
      list: async () => value(await scope.remote.teamConfig.list()),
      save: async draft => {
        const team = value(await scope.remote.teamConfig.save(draft))
        changed()
        return team
      },
      remove: async team => {
        const removed = value(await scope.remote.teamConfig.deleteTemplate(team.id, team.revision))
        changed()
        return removed
      },
      models: async () => {
        const read = scope.remote.models?.catalog ?? scope.remote.session?.modelCatalog
        return value(await read())
      },
      skills: async signal => value(await scope.remote.teamConfig.skills(null, signal)),
    }
    const picker: PickerOperations = {
      list: async sessionId => value(await scope.remote.teamConfig.listForSession(sessionId)),
      subscribeList: listener => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      launch: async (team, workspaceId, dismiss) => {
        const sessionId = value(await scope.remote.teamConfig.launch(team.id, team.revision, workspaceId))
        dismiss()
        scope.uiWorkspace.openSession(sessionId as SessionId)
      },
      switchTeam: async (sessionId, assignment, team) => {
        const state = value(await scope.remote.teamConfig.switchTeam(sessionId, assignment, team))
        changed()
        return state
      },
    }
    const rosterOperations: RosterOperations = {
      graph: async sessionId => value(await scope.remote.teamConfig.graph(sessionId)),
    }
    const label = scope.locale.bind('teamConfig')
    scope.slots.inject('settings.section', () => scope.slots.register({
      name: 'settings.section',
      id: 'agent-team-config',
      label: () => label('title'),
      order: 70,
      locale: 'teamConfig',
      inject: () => ({ operations }),
    }, TeamSettings))
    scope.slots.inject('conversation.session.panel.section', () => scope.slots.register({
      name: 'conversation.session.panel.section',
      id: 'subagents',
      order: 200,
      // A list slot rejects a duplicate id at the same priority; a lower priority
      // shadows the shipped renderer instead ("lowest renders").
      priority: -1,
      label: () => label('subagentsTitle'),
      locale: 'teamConfig',
      inject: () => ({
        operations: rosterOperations,
        openSession: (childId: string) => scope.uiWorkspace.openSession(childId as SessionId),
      }),
    }, TeamSubagentsSection))
    scope.slots.inject('conversation.input.model.options', () => scope.slots.register({
      name: 'conversation.input.model.options',
      id: 'agent-team-config',
      order: 70,
      locale: 'teamConfig',
      inject: () => ({ operations: picker, workspaces: scope.workspaces.list }),
    }, SessionTemplatePicker))
  })
}
