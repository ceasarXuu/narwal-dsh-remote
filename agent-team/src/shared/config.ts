import { z } from 'zod'
import type { RoleModel, TeamConfig, TeamDraft, TeamRole } from './types.ts'

/**
 * The conversation's own Agent commands the team: it is never part of a saved
 * template. This stand-in applies the Commander prompt and tool policy to the
 * root Agent, while the root keeps the conversation's own model.
 */
export const COMMANDER_ROLE: TeamRole = {
  id: 'commander',
  kind: 'commander',
  name: 'Commander',
  description: '',
  models: [],
  maxInstances: 1,
  promptOverride: null,
  preferredSkills: [],
}

const id = z.string().regex(/^[a-z][a-z0-9-]*$/)
const skillName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
export const roleModelSchema = z.strictObject({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  reasoningEffort: z.string().trim().min(1).optional(),
})

/** Stored roles may still carry the single `model` this plugin used before the ordered list. */
const roleShape = z.strictObject({
  id,
  kind: z.enum(['commander', 'worker', 'reviewer', 'custom']),
  name: z.string().trim().min(1),
  description: z.string().trim(),
  models: z.array(roleModelSchema).optional(),
  model: roleModelSchema.nullable().optional(),
  maxInstances: z.int().positive(),
  promptOverride: z.string().nullable(),
  preferredSkills: z.array(skillName).refine(names => new Set(names).size === names.length, 'Duplicate preferred skill'),
})

type RoleShape = z.infer<typeof roleShape>

/** Ordered fallback list: index 0 wins, duplicates collapse, a legacy single model becomes the only entry. */
function normalizeRole(value: RoleShape): TeamRole {
  const candidates = value.models !== undefined && value.models.length > 0
    ? value.models
    : value.model != null ? [value.model] : []
  const seen = new Set<string>()
  const models: RoleModel[] = []
  for (const model of candidates) {
    const key = `${model.provider}\u0000${model.model}\u0000${model.reasoningEffort ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    models.push(model)
  }
  return {
    id: value.id,
    kind: value.kind,
    name: value.name,
    description: value.description,
    models,
    maxInstances: value.maxInstances,
    promptOverride: value.promptOverride,
    preferredSkills: value.preferredSkills,
  }
}

function makeRoles(options: { allowCommander: boolean }) {
  return z.array(roleShape).superRefine((values, context) => {
    const ids = new Set<string>()
    let commanders = 0
    for (const [index, value] of values.entries()) {
      if (ids.has(value.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: 'Duplicate role ID' })
      ids.add(value.id)
      if (value.kind !== 'commander') continue
      if (!options.allowCommander) {
        context.addIssue({
          code: 'custom', path: [index, 'kind'],
          message: 'The main conversation Agent is the Commander; configure teammates only',
        })
        continue
      }
      commanders++
      if (commanders > 1) context.addIssue({ code: 'custom', path: [index, 'kind'], message: 'Use at most one Commander' })
      if (value.maxInstances !== 1) {
        context.addIssue({ code: 'custom', path: [index, 'maxInstances'], message: 'Commander has exactly one seat' })
      }
    }
  })
}

const teamName = z.string().trim().min(1)

/** A template only configures teammates: the root Agent is the Commander. */
const draftShape = z.strictObject({
  id: id.nullable(),
  revision: z.int().nonnegative(),
  name: teamName,
  roles: makeRoles({ allowCommander: false }),
}).transform(value => ({ ...value, roles: value.roles.map(normalizeRole) }))

export const teamDraftSchema = draftShape as unknown as z.ZodType<TeamDraft>

/** Stored templates may still carry a legacy Commander role; it is ignored and dropped. */
const configShape = z.strictObject({
  id,
  revision: z.int().positive(),
  name: teamName,
  roles: makeRoles({ allowCommander: true }),
}).transform(value => ({ ...value, roles: value.roles.map(normalizeRole) }))

export const teamConfigSchema = configShape as unknown as z.ZodType<TeamConfig>

/** Drop a legacy Commander role so every caller only sees teammates. */
export function normalizeTeam(team: TeamConfig): TeamConfig {
  const config = teamConfigSchema.parse(team)
  const roles = config.roles.filter(role => role.kind !== 'commander')
  return roles.length === config.roles.length ? config : { ...config, roles }
}

export function teamForLaunch(team: TeamConfig): TeamConfig {
  const config = normalizeTeam(team)
  if (config.roles.length === 0) throw new Error('Add at least one teammate before starting the team')
  for (const role of config.roles) {
    if (role.models.length > 0) continue
    throw new Error(`Select at least one model for “${role.name}”`)
  }
  return config
}
