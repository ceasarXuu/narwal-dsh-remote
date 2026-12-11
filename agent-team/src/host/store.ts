import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { COMMANDER_ROLE, normalizeTeam, roleModelSchema, teamConfigSchema, teamDraftSchema, teamForLaunch } from '../shared/config.ts'
import { rolePrompt } from '../shared/prompts.ts'
import type { RoleModel, SessionTeams, TeamConfig, TeamDraft } from '../shared/types.ts'

const snapshotSchema = z.strictObject({
  team: teamConfigSchema,
  prompts: z.record(z.string(), z.string()),
  generation: z.string().optional(),
  /** First session seq of this assignment; older events belong to a previous team. */
  startSeq: z.number().optional(),
  nativeModel: z.strictObject({
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string().optional(),
  }).optional(),
})
const memberSchema = z.strictObject({
  rootId: z.string(), roleId: z.string(), generation: z.string().optional(),
  /** The model picked from the role's priority list when this member started. */
  model: roleModelSchema.optional(),
})

const teamSpec = defineDomain({
  name: 'agent_team_config',
  version: 1,
  tables: {
    teams: domainTable<string, TeamConfig>(teamConfigSchema),
    snapshots: domainTable<string, z.infer<typeof snapshotSchema>>(snapshotSchema),
    bindings: domainTable<string, z.infer<typeof memberSchema>>(memberSchema),
  },
})

export type TeamSnapshot = z.infer<typeof snapshotSchema>

/** Older snapshots carried teammate roles with one model and no ordered list. */
function normalizeSnapshot(snapshot: TeamSnapshot | undefined): TeamSnapshot | undefined {
  if (snapshot === undefined) return undefined
  return { ...snapshot, team: normalizeTeam(snapshot.team) }
}

export class TeamStore {
  private templateWrites: Promise<unknown> = Promise.resolve()
  /** rootId → memberId → binding, so the graph's poll does not rescan every binding. */
  private memberIndex: Map<string, Map<string, { roleId: string; generation?: string }>> | undefined

  private constructor(private readonly domain: Domain<typeof teamSpec>) {}

  static async open(ctx: Context): Promise<TeamStore> {
    return new TeamStore(await ctx.storageDomain.open(teamSpec))
  }

  close(): Promise<void> {
    this.memberIndex = undefined
    return this.domain.close()
  }

  list(): TeamConfig[] {
    return Array.from(this.domain.table('teams').entries(), ([, team]) => normalizeTeam(team))
  }

  listForSession(rootId: string): SessionTeams {
    const snapshot = this.rootSnapshot(rootId)
    const active = snapshot === undefined ? null : {
      id: snapshot.team.id, revision: snapshot.team.revision, name: snapshot.team.name,
      assignment: snapshot.generation ?? initialKey(rootId),
    }
    return { active, templates: this.list() }
  }

  async save(input: TeamDraft): Promise<TeamConfig> {
    const draft = teamDraftSchema.parse(input)
    const teams = this.domain.table('teams')
    return this.writeTemplate(async () => {
      if (draft.id === null) {
        const team: TeamConfig = { ...draft, id: `team-${randomUUID()}`, revision: 1 }
        await teams.put(team.id, team)
        return team
      }
      return teams.update(draft.id, current => {
        assertRevision(current, draft.revision)
        return { ...draft, id: current.id, revision: current.revision + 1 }
      })
    })
  }

  remove(id: string, revision: number): Promise<boolean> {
    return this.writeTemplate(() => {
      this.getTeam(id, revision)
      return this.domain.table('teams').delete(id)
    })
  }

  private writeTemplate<T>(write: () => Promise<T>): Promise<T> {
    // Keep the revision check and delete ordered with writes from other clients.
    const pending = this.templateWrites.then(write)
    this.templateWrites = pending.catch(() => undefined)
    return pending
  }

  getTeam(id: string, revision: number): TeamConfig {
    const stored = this.domain.table('teams').get(id)
    if (stored === undefined) throw new Error('Team configuration is unavailable')
    assertRevision(stored, revision)
    return normalizeTeam(stored)
  }

  createSnapshot(team: TeamConfig, nativeModel?: Readonly<ModelSelection>, startSeq?: number): TeamSnapshot {
    const snapshot = teamForLaunch(team)
    const prompts = Object.fromEntries(snapshot.roles.map(role => [role.id, rolePrompt(role)]))
    const generation = `assignment-${randomUUID()}`
    return { team: snapshot, prompts, generation, startSeq, nativeModel }
  }

  rootSnapshot(rootId: string): TeamSnapshot | undefined {
    return normalizeSnapshot(this.domain.table('snapshots').get(rootId))
  }

  async setRoot(rootId: string, next?: TeamSnapshot): Promise<void> {
    const snapshots = this.domain.table('snapshots')
    const previous = snapshots.get(rootId)
    // Older member records implicitly belonged to the first assignment.
    if (previous !== undefined && previous.generation === undefined && snapshots.get(initialKey(rootId)) === undefined) {
      await snapshots.put(initialKey(rootId), previous)
    }
    if (next === undefined) {
      await snapshots.delete(rootId)
    } else {
      if (next.generation !== undefined && snapshots.get(next.generation) === undefined) {
        await snapshots.put(next.generation, next)
      }
      await snapshots.put(rootId, next)
    }
  }

  async bindMember(childId: string, rootId: string, roleId: string, generation?: string, model?: RoleModel): Promise<void> {
    await this.domain.table('bindings').put(childId, { rootId, roleId, generation, model })
    const index = this.memberIndexNow()
    const members = index.get(rootId) ?? new Map<string, { roleId: string; generation?: string }>()
    members.set(childId, { roleId, generation })
    index.set(rootId, members)
  }

  /** Member bindings of one root, used to seed the live graph without scanning agents. */
  membersOf(rootId: string): Array<{ id: string; roleId: string; generation?: string }> {
    const index = this.memberIndexNow()
    const members = index.get(rootId)
    if (members === undefined) return []
    return Array.from(members, ([id, member]) => ({ id, roleId: member.roleId, generation: member.generation }))
  }

  private memberIndexNow(): Map<string, Map<string, { roleId: string; generation?: string }>> {
    if (this.memberIndex !== undefined) return this.memberIndex
    const index = new Map<string, Map<string, { roleId: string; generation?: string }>>()
    for (const [id, member] of this.domain.table('bindings').entries()) {
      const root = index.get(member.rootId) ?? new Map<string, { roleId: string; generation?: string }>()
      root.set(id, { roleId: member.roleId, generation: member.generation })
      index.set(member.rootId, root)
    }
    this.memberIndex = index
    return index
  }

  /** Root session that owns a member binding, for live event routing. */
  rootIdOf(sessionId: string): string | undefined {
    return this.domain.table('bindings').get(sessionId)?.rootId
  }

  isCurrentMember(childId: string, rootId: string, generation: string): boolean {
    const member = this.domain.table('bindings').get(childId)
    return member?.rootId === rootId && member.generation === generation
  }

  binding(sessionId: string) {
    const snapshot = this.domain.table('snapshots').get(sessionId)
    if (snapshot !== undefined) {
      // The root Agent is always the Commander; only teammates are configured.
      return { rootId: sessionId, snapshot, role: COMMANDER_ROLE }
    }
    const member = this.domain.table('bindings').get(sessionId)
    if (member === undefined) return undefined
    const snapshots = this.domain.table('snapshots')
    const stored = member.generation === undefined
      ? snapshots.get(initialKey(member.rootId)) ?? snapshots.get(member.rootId)
      : snapshots.get(member.generation)
    const saved = normalizeSnapshot(stored)
    const role = saved?.team.roles.find(role => role.id === member.roleId)
    if (saved === undefined || role === undefined) throw new Error('Missing configuration for the saved team member')
    return { rootId: member.rootId, snapshot: saved, role, model: member.model }
  }
}

function initialKey(rootId: string): string {
  return `initial-${rootId}`
}

function assertRevision(current: TeamConfig, revision: number): void {
  if (current.revision !== revision) throw new Error('This team was updated. Refresh the team before trying again.')
}
