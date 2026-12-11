import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type {} from '@deepseek-ai/dsh-agent-team/client'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionTeams, TeamChoice, TeamConfig } from '../shared/types.ts'
import type { Text } from './copy.ts'
import { styles } from './styles.ts'
import { errorText } from './TeamSettings.tsx'

export interface PickerOperations {
  list(sessionId: SessionId): Promise<SessionTeams>
  subscribeList(listener: () => void): () => void
  launch(team: TeamConfig, workspaceId: WorkspaceId, dismiss: () => void): Promise<void>
  switchTeam(sessionId: SessionId, assignment: string | null, team: TeamChoice | null): Promise<SessionTeams>
}

type MenuProps = PropsRuntime<'conversation.input.model.options'>
type PickerProps = Pick<MenuProps, 'sessionId' | 'locked' | 'dismiss'> & {
  t: Text
  operations: PickerOperations
  workspaces: IWorkspaces['list']
  isNew: boolean
}

export function SessionTemplatePicker(props: Omit<PickerProps, 'isNew'> & Pick<MenuProps, 'useProjection' | 'useSession' | 'useSessions'>) {
  const { sessionId, useProjection, useSession, useSessions } = props
  const teamState = useProjection('agentTeam')
  const hasOpenTasks = teamState?.tasks.some(task => task.status !== 'completed') === true
  const running = useSession((snapshot: SessionSnapshot) => snapshot.running || snapshot.awaitingFirstTurn)
  const isChild = useSession((snapshot: SessionSnapshot) => snapshot.subagent !== null)
  const isNew = useSessions((state: SessionListState) => {
    const session = state.byId[sessionId]
    return session?.blank === true && session.origin !== 'subagent'
  })
  if (teamState?.enabled !== true || isChild) return null
  return <TemplatePicker key={sessionId} {...props} isNew={isNew} locked={props.locked || running || hasOpenTasks} />
}

function TemplatePicker({ t, operations, workspaces, sessionId, locked, dismiss, isNew }: PickerProps) {
  const [state, setState] = useState<SessionTeams>()
  const [selected, setSelected] = useState<string | null>()
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const applying = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const workspace = useSyncExternalStore(
    listener => workspaces.subscribe(listener), () => workspaces.getSnapshot(),
  ).items.find(item => item.sessionIds.includes(sessionId))
  const active = state?.active
  const team = state?.templates.find(item => item.id === selected)
  const picked = selected === undefined ? active : team
  const changed = selected === null ? active != null
    : team !== undefined && (team.id !== active?.id || team.revision !== active.revision)
  const createSession = isNew && active === null && team !== undefined

  useEffect(() => {
    let generation = 0
    function load() {
      const request = ++generation
      operations.list(sessionId).then(value => {
        if (request === generation) setState(value)
      }, failure => { if (request === generation) setError(errorText(failure)) })
    }
    const unsubscribe = operations.subscribeList(load)
    load()
    return () => {
      generation++
      unsubscribe()
    }
  }, [operations, sessionId])

  function choose(id: string | null) {
    setSelected(id)
    setExpanded(false)
    setError('')
    trigger.current?.focus()
  }

  async function apply() {
    if (!state || !changed || !workspace || locked || applying.current) return
    applying.current = true
    setBusy(true)
    setError('')
    try {
      if (createSession) {
        await operations.launch(team, workspace.workspaceId, dismiss)
      } else {
        const choice = team === undefined ? null : { id: team.id, revision: team.revision }
        setState(await operations.switchTeam(sessionId, active?.assignment ?? null, choice))
      }
      setSelected(undefined)
    } catch (failure) {
      setError(errorText(failure))
      setSelected(undefined)
      try {
        setState(await operations.list(sessionId))
      } catch { /* Keep the original error visible. */ }
    } finally {
      applying.current = false
      setBusy(false)
    }
  }

  if (!workspace) return null
  return <div className="dsh-agent-team-config at-session-team">
    <style>{styles}</style>
    <button ref={trigger} type="button" role="menuitem" className="at-picker-trigger" aria-expanded={expanded}
      disabled={locked || busy || state === undefined} onClick={() => setExpanded(open => !open)}>
      <span className="at-picker-label">{t('selectTeam')}</span>
      <span className="at-picker-value">{picked?.name ?? t('officialDefault')}</span>
      <span className="at-picker-chevron" aria-hidden="true">{expanded ? '⌄' : '›'}</span>
    </button>
    {expanded && <div className="at-picker-options" role="group" aria-label={t('selectTeam')}>
      <button type="button" role="menuitemradio" aria-checked={picked == null}
        disabled={locked || busy} onClick={() => choose(null)}>{t('officialDefault')}</button>
      {state?.templates.map(item => <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === picked?.id}
        disabled={locked || busy} onClick={() => choose(item.id)}>{item.name}</button>)}
    </div>}
    {changed && <button type="button" role="menuitem" data-primary disabled={locked || busy}
      onClick={() => void apply()}>{t(createSession ? 'start' : 'switchTeam')}</button>}
    {locked && <p className="at-message">{t('busyTeam')}</p>}
    {state === undefined && !error && <p className="at-message" role="status">{t('loading')}</p>}
    {state?.templates.length === 0 && !error && <p className="at-message">{t('noTemplates')}</p>}
    {error && <p className="at-message" role="alert">{error}</p>}
  </div>
}
