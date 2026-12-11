import { useEffect, useState } from 'react'
import { ZodError } from 'zod'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller'
import { teamDraftSchema } from '../shared/config.ts'
import type { RoleKind, SkillChoice, TeamConfig, TeamDraft, TeamRole } from '../shared/types.ts'
import type { Text } from './copy.ts'
import { RoleEditor } from './RoleEditor.tsx'
import { styles } from './styles.ts'

export interface Operations {
  list(): Promise<TeamConfig[]>
  save(team: TeamDraft): Promise<TeamConfig>
  remove(team: TeamConfig): Promise<boolean>
  models(): Promise<ModelCatalog>
  skills(signal: AbortSignal): Promise<SkillChoice[]>
}

const kinds: RoleKind[] = ['worker', 'reviewer', 'custom']

function newRole(kind: RoleKind, index: number, t: Text): TeamRole {
  return {
    id: `role-${index}`, kind, name: t(kind), description: '', maxInstances: 1,
    models: [], promptOverride: null, preferredSkills: [],
  }
}

export function TeamSettings({ t, operations }: { t: Text, operations: Operations }) {
  const [teams, setTeams] = useState<TeamConfig[]>()
  const [editing, setEditing] = useState<TeamDraft>()
  const [deleting, setDeleting] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let active = true
    operations.list().then(value => {
      if (active) setTeams(value)
    }, failure => { if (active) setError(errorText(failure)) })
    return () => { active = false }
  }, [operations, reload])

  function open(team: TeamDraft) {
    setError('')
    setNotice('')
    setEditing(team)
  }

  async function remove(team: TeamConfig) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (await operations.remove(team)) setTeams(list => list?.filter(item => item.id !== team.id))
      setDeleting(undefined)
      setNotice(t('deleted'))
    } catch (failure) {
      setDeleting(undefined)
      setError(errorText(failure))
      setReload(value => value + 1)
    } finally {
      setBusy(false)
    }
  }

  return <div className="dsh-agent-team-config">
    <style>{styles}</style>
    {editing ? <TeamEditor t={t} operations={operations} original={editing}
      onBack={() => {
        setEditing(undefined)
        setReload(value => value + 1)
      }}
      onSaved={team => {
        setTeams(list => editing.id === null ? [...list ?? [], team] : list?.map(item => item.id === team.id ? team : item))
        setEditing(undefined)
        setNotice(t('saved'))
      }} /> : <>
      <div className="at-header">
        <h2>{t('title')}</h2>
        <button type="button" data-primary disabled={teams === undefined || deleting !== undefined || busy} onClick={() => open({
          id: null, revision: 0, name: '', roles: kinds.slice(0, 2).map((kind, index) => newRole(kind, index + 1, t)),
        })}>{t('newTeam')}</button>
      </div>
      {teams === undefined && !error && <p role="status">{t('loading')}</p>}
      {teams === undefined && error && <button type="button" onClick={() => {
        setError('')
        setReload(value => value + 1)
      }}>{t('retry')}</button>}
      {teams?.length === 0 && <p className="at-message">{t('empty')}</p>}
      {!!teams?.length && <ul className="at-templates">
        {teams.map(team => <li key={team.id} className="at-card">
          <div className="at-header">
            <button type="button" className="at-template-name" disabled={deleting !== undefined || busy}
              onClick={() => open(team)}>{team.name}</button>
            <div className="at-row">
              <button type="button" disabled={deleting !== undefined || busy} onClick={() => open(team)}>{t('editTeam')}</button>
              <button type="button" disabled={deleting !== undefined || busy} onClick={() => {
                setDeleting(team.id)
                setError('')
                setNotice('')
              }}>{t('deleteTeam')}</button>
            </div>
          </div>
          {team.roles.length > 0 && <p className="at-message">{team.roles.map(role => role.name).join(' · ')}</p>}
          {deleting === team.id && <div className="at-row">
            <p>{t('confirmDelete')}</p>
            <button type="button" disabled={busy} onClick={() => void remove(team)}>{t('deleteTeam')}</button>
            <button type="button" disabled={busy} onClick={() => setDeleting(undefined)}>{t('cancel')}</button>
          </div>}
        </li>)}
      </ul>}
      {notice && <p className="at-message" role="status">{notice}</p>}
      {error && <p className="at-message" role="alert">{error}</p>}
    </>}
  </div>
}

interface EditorProps {
  t: Text
  operations: Operations
  original: TeamDraft
  onSaved(team: TeamConfig): void
  onBack(): void
}

function TeamEditor({ t, operations, original, onSaved, onBack }: EditorProps) {
  const [draft, setDraft] = useState(original)
  const [activeRole, setActiveRole] = useState(original.roles[0]?.id)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [models, setModels] = useState<ModelCatalog['groups']>([])
  const [modelError, setModelError] = useState(false)
  const [catalog, setCatalog] = useState<{ skills: SkillChoice[], failed?: boolean }>()

  useEffect(() => {
    const controller = new AbortController()
    operations.models().then(value => {
      if (!controller.signal.aborted) setModels(value.groups)
    }, () => { if (!controller.signal.aborted) setModelError(true) })
    operations.skills(controller.signal).then(skills => {
      if (!controller.signal.aborted) setCatalog({ skills })
    }, () => { if (!controller.signal.aborted) setCatalog({ skills: [], failed: true }) })
    return () => { controller.abort() }
  }, [operations])

  const dirty = draft.id === null || JSON.stringify(draft) !== JSON.stringify(original)
  const role = draft.roles.find(item => item.id === activeRole)

  function edit(changes: Partial<TeamDraft>) {
    setDraft(previous => ({ ...previous, ...changes }))
    setError('')
  }

  async function save() {
    setBusy(true)
    setError('')
    try {
      onSaved(await operations.save(teamDraftSchema.parse(draft)))
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <div className="at-header">
      <h2>{t(draft.id === null ? 'newTeam' : 'editTeam')}</h2>
      <button type="button" disabled={busy} onClick={onBack}>{t(dirty ? 'discard' : 'backToTeams')}</button>
    </div>
    <fieldset className="at-edit" disabled={busy}>
      <label>{t('teamName')}
        <input value={draft.name} onChange={event => edit({ name: event.target.value })} required />
      </label>
      <div className="at-header">
        <h3>{t('roles')}</h3>
        <select aria-label={t('addRole')} value="" onChange={event => {
          const kind = kinds.find(kind => kind === event.target.value)
          if (kind === undefined) return
          let index = draft.roles.length + 1
          while (draft.roles.some(role => role.id === `role-${index}`)) index++
          const added = newRole(kind, index, t)
          edit({ roles: [...draft.roles, added] })
          setActiveRole(added.id)
        }}>
          <option value="" disabled>{t('addRole')}</option>
          {kinds.map(kind => <option key={kind} value={kind}>{t(kind)}</option>)}
        </select>
      </div>
      <div className="at-row" role="group" aria-label={t('roles')}>
        {draft.roles.map(item => <button type="button" key={item.id} aria-pressed={item.id === activeRole}
          onClick={() => setActiveRole(item.id)}>{item.name || t(item.kind)}</button>)}
      </div>
      {modelError && <p className="at-message" role="status">{t('modelsFailed')}</p>}
      {role && <RoleEditor key={role.id} role={role} models={models} skills={catalog?.skills ?? []}
        skillStatus={catalog === undefined ? 'loading' : catalog.failed ? 'failed' : 'ready'}
        t={t} onChange={value => edit({ roles: draft.roles.map(item => item.id === value.id ? value : item) })}
        remove={() => {
          const roles = draft.roles.filter(item => item.id !== role.id)
          edit({ roles })
          setActiveRole(roles[0]?.id)
        }} />}
      <div className="at-row at-actions">
        <button type="button" data-primary disabled={!dirty} onClick={() => void save()}>{t('save')}</button>
      </div>
    </fieldset>
    {error && <p className="at-message" role="alert">{error}</p>}
  </>
}

export function errorText(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues.map(issue => issue.message).join('\n')
  }
  return typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message)
    : String(error)
}
