import { useState } from 'react'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller'
import { defaultPrompt } from '../shared/prompts.ts'
import type { RoleModel, SkillChoice, TeamRole } from '../shared/types.ts'
import type { Text } from './copy.ts'

interface Props {
  role: TeamRole
  models: ModelCatalog['groups']
  skills: SkillChoice[]
  skillStatus: 'ready' | 'loading' | 'failed'
  t: Text
  onChange(role: TeamRole): void
  remove(): void
}

type CatalogGroups = ModelCatalog['groups']
type CatalogModel = CatalogGroups[number]['models'][number]

const entryKey = (entry: RoleModel): string => JSON.stringify([entry.provider, entry.model])
const groupKey = (provider: string, model: string): string => JSON.stringify([provider, model])

function findModel(groups: CatalogGroups, provider: string, model: string): CatalogModel | undefined {
  return groups.find(group => group.id === provider)?.models.find(item => item.id === model)
}

export function RoleEditor({ role, models, skills, skillStatus, t, onChange, remove }: Props) {
  const [search, setSearch] = useState('')
  const query = search.trim().toLocaleLowerCase()
  const results = skills.filter(item => `${item.name} ${item.description}`.toLocaleLowerCase().includes(query))
  const update = (changes: Partial<TeamRole>) => onChange({ ...role, ...changes })
  const toggle = (name: string) => update({
    preferredSkills: role.preferredSkills.includes(name)
      ? role.preferredSkills.filter(skill => skill !== name)
      : [...role.preferredSkills, name],
  })
  const setEntry = (index: number, entry: RoleModel) => update({
    models: role.models.map((item, itemIndex) => itemIndex === index ? entry : item),
  })
  const move = (index: number, offset: number) => {
    const next = [...role.models]
    const target = index + offset
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    update({ models: next })
  }
  const pickFirstAvailable = () => {
    for (const group of models) {
      const model = group.models[0]
      if (model !== undefined) return { provider: group.id, model: model.id }
    }
    return undefined
  }

  return <section className="at-card">
    <div className="at-grid">
      <label>{t('roleName')}
        <input value={role.name} onChange={event => update({ name: event.target.value })} required />
      </label>
      <label>{t('maxInstances')}
        <input
          type="number" min={1} max={Number.MAX_SAFE_INTEGER} step={1} value={Number.isNaN(role.maxInstances) ? '' : role.maxInstances}
          onChange={event => update({ maxInstances: event.currentTarget.valueAsNumber })}
        />
      </label>
    </div>
    <label>{t('description')}
      <input value={role.description} onChange={event => update({ description: event.target.value })} />
    </label>
    <fieldset className="at-skills">
      <legend>{t('teamModels')}</legend>
      <p className="at-message">{t('modelPriorityHint')}</p>
      {role.models.length === 0 && <p className="at-message" role="status">{t('noModels')}</p>}
      <ol className="at-model-list">
        {role.models.map((entry, index) => {
          const found = findModel(models, entry.provider, entry.model)
          const efforts = found?.reasoning?.efforts ?? []
          const keepEffort = entry.reasoningEffort !== undefined
            && (efforts.some(effort => effort.id === entry.reasoningEffort) || found === undefined)
          return <li key={`${entryKey(entry)}-${index.toString()}`} className="at-model-row">
            <span className="at-model-rank">{index + 1}</span>
            <select aria-label={t('model')} value={entryKey(entry)} onChange={event => {
              const [provider, model] = JSON.parse(event.target.value) as [string, string]
              setEntry(index, { provider, model, ...keepEffort ? { reasoningEffort: entry.reasoningEffort } : {} })
            }}>
              {found === undefined && <option value={entryKey(entry)} disabled>
                {entry.provider}/{entry.model} · {t('unavailable')}
              </option>}
              {models.map(group => <optgroup key={group.id} label={group.name}>
                {group.models.map(model => <option key={model.id} value={groupKey(group.id, model.id)}>{model.name}</option>)}
              </optgroup>)}
            </select>
            {efforts.length > 0 && <select aria-label={t('reasoningEffort')} value={entry.reasoningEffort ?? ''}
              onChange={event => {
                const effort = event.target.value
                setEntry(index, { ...entry, ...effort === '' ? { reasoningEffort: undefined } : { reasoningEffort: effort } })
              }}>
              <option value="">{t('defaultEffort')}</option>
              {efforts.map(effort => <option key={effort.id} value={effort.id}>{effort.name}</option>)}
            </select>}
            <span className="at-row">
              <button type="button" aria-label={t('moveUp')} disabled={index === 0}
                onClick={() => move(index, -1)}>↑</button>
              <button type="button" aria-label={t('moveDown')} disabled={index === role.models.length - 1}
                onClick={() => move(index, 1)}>↓</button>
              <button type="button" onClick={() => update({ models: role.models.filter((_, itemIndex) => itemIndex !== index) })}>
                {t('removeModel')}
              </button>
            </span>
          </li>
        })}
      </ol>
      <button type="button" disabled={models.length === 0} onClick={() => {
        const entry = pickFirstAvailable()
        if (entry !== undefined) update({ models: [...role.models, entry] })
      }}>{t('addModel')}</button>
    </fieldset>
    <fieldset className="at-skills">
      <legend>{t('preferredSkills')}</legend>
      {role.preferredSkills.length > 0 && <div className="at-row">
        {role.preferredSkills.map(skill => <button type="button" key={skill} aria-pressed="true" onClick={() => toggle(skill)}>
          {skill} ×
        </button>)}
      </div>}
      <details>
        <summary>{t('selectSkills')}</summary>
        {skillStatus !== 'ready' ? <p className="at-message" role="status">
          {t(skillStatus === 'failed' ? 'skillsFailed' : 'loadingSkills')}
        </p> : <>
          <input aria-label={t('skillsSearch')} type="search" placeholder={t('skillsSearch')}
            value={search} onChange={event => setSearch(event.target.value)} />
          {results.length === 0 && <p className="at-message" role="status">{t('noSkills')}</p>}
          <ul className="at-results">
            {results.map(skill => <li key={skill.name}>
              <label><input type="checkbox" checked={role.preferredSkills.includes(skill.name)}
                onChange={() => toggle(skill.name)} />
                <span><strong>{skill.name}</strong><small>{skill.description}</small></span>
              </label>
            </li>)}
          </ul>
        </>}
      </details>
    </fieldset>
    <label>{t('prompt')}
      <textarea rows={9} value={role.promptOverride ?? defaultPrompt(role.kind)}
        onChange={event => update({ promptOverride: event.target.value })} />
    </label>
    <div className="at-row">
      {role.kind !== 'custom' && <button type="button" disabled={role.promptOverride === null}
        onClick={() => update({ promptOverride: null })}>{t('resetPrompt')}</button>}
      <button type="button" onClick={remove}>{t('removeRole')}</button>
    </div>
  </section>
}
