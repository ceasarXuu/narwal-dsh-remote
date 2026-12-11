import { useEffect, useRef, useState } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { TeamGraph, TeamGraphNode } from '../shared/types.ts'
import type { Text } from './copy.ts'

export interface RosterOperations {
  graph(sessionId: string): Promise<TeamGraph>
}

/** One Session list row, read loosely so the panel works across DSH versions. */
interface SessionListRow {
  sessionId?: string
  parentSessionId?: string
  origin?: string
  running?: boolean
  updatedAt?: number
  title?: string
  projectionValues?: {
    subagentTiming?: {
      settledMs?: number
      active?: { since: number; through: number }
    }
  }
}

type SectionProps = PropsRuntime<'conversation.session.panel.section'> & {
  t: Text
  operations: RosterOperations
  openSession: (sessionId: string) => void
}

const POLL_MS = 3000

/** Whole active-and-settled duration, matching the shipped timer's source. */
function activeMs(row: SessionListRow, running: boolean, now: number): number | undefined {
  const timing = row.projectionValues?.subagentTiming
  if (timing === undefined) return undefined
  if (timing.active === undefined) return timing.settledMs
  const end = running ? now : timing.active.through
  return (timing.settledMs ?? 0) + Math.max(0, end - timing.active.since)
}

/** Compact duration in the panel's language. */
function formatDuration(ms: number, zh: boolean): string {
  const total = Math.floor(Math.max(0, ms) / 1000)
  if (total < 60) return zh ? `${total}秒` : `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) {
    if (seconds === 0) return zh ? `${minutes}分` : `${minutes}m`
    return zh ? `${minutes}分${seconds}秒` : `${minutes}m ${seconds}s`
  }
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours < 24) return zh ? (rest === 0 ? `${hours}小时` : `${hours}小时${rest}分`) : (rest === 0 ? `${hours}h` : `${hours}h ${rest}m`)
  const days = Math.floor(hours / 24)
  return zh ? `${days}天` : `${days}d`
}

/**
 * Replacement for the shipped subagents section: the same direct-subagent rows,
 * with the role tag the Host knows from the saved team. A Session without a team
 * still lists its subagents, just without tags.
 */
export function TeamSubagentsSection({ sessionId, t, operations, openSession, dismissOverlay, useSessions }: SectionProps) {
  const [graph, setGraph] = useState<TeamGraph>()
  const [failure, setFailure] = useState('')
  const [attempt, setAttempt] = useState(0)
  const inFlight = useRef(false)
  const rows = useSessions((state: SessionListState) => state.byId) as unknown as Record<string, SessionListRow>

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setInterval> | undefined
    const load = () => {
      if (inFlight.current) return
      inFlight.current = true
      operations.graph(sessionId as string).then(value => {
        if (!alive) return
        setGraph(value)
        setFailure('')
      }, error => {
        if (alive) setFailure(error instanceof Error ? error.message : String(error))
      }).finally(() => { inFlight.current = false })
    }
    load()
    timer = setInterval(load, POLL_MS)
    return () => {
      alive = false
      if (timer !== undefined) clearInterval(timer)
    }
  }, [operations, sessionId, attempt])

  const zh = t('durationStyle') === 'zh'
  const roleById = new Map<string, TeamGraphNode>()
  for (const node of graph?.nodes ?? []) if (node.kind !== 'commander') roleById.set(node.id, node)
  // Client list first (it carries the Session title), then any team member the
  // Host already knows: a freshly spawned teammate must not wait for the list.
  const children = new Map<string, SessionListRow>()
  for (const row of Object.values(rows)) {
    if (row.sessionId === undefined) continue
    if (row.parentSessionId !== sessionId || row.origin !== 'subagent') continue
    children.set(row.sessionId, row)
  }
  for (const node of roleById.values()) {
    if (!children.has(node.id)) children.set(node.id, { sessionId: node.id, running: node.running, title: node.name })
  }
  const ordered = [...children.values()].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  if (ordered.length === 0) return null

  const roleLabel = (node: TeamGraphNode | undefined): string | undefined => {
    switch (node?.kind) {
      case 'worker': return t('roleWorker')
      case 'reviewer': return t('roleReviewer')
      case 'custom': return t('roleCustom')
      case 'teammate': return t('roleTeammate')
      default: return undefined
    }
  }

  return <div className="dsh-agent-team-subagents">
    <style>{styles}</style>
    {failure !== '' && graph === undefined && <p className="at-sub-message" role="alert">
      {t('graphError')}
      <button type="button" className="at-sub-retry" onClick={() => setAttempt(value => value + 1)}>{t('retry')}</button>
    </p>}
    <ul className="at-sub-list" role="list">
      {ordered.map(row => {
        const id = row.sessionId as string
        const node = roleById.get(id)
        const running = row.running === true || node?.running === true
        const label = row.title ?? node?.name ?? id.slice(-6)
        const tag = roleLabel(node)
        const duration = activeMs(row, running, Date.now())
        return <li key={id} className={running ? 'is-running' : undefined}>
          <button type="button" className="at-sub-row" onClick={() => { openSession(id); dismissOverlay() }}>
            <span className="at-sub-dot" aria-hidden="true" />
            <span className="at-sub-name" title={label}>{label}</span>
            {tag !== undefined && <span className={`at-sub-tag kind-${node?.kind}`}>{tag}</span>}
            {duration !== undefined && <span className="at-sub-duration">{formatDuration(duration, zh)}</span>}
            <span className="at-sub-chevron" aria-hidden="true">›</span>
          </button>
        </li>
      })}
    </ul>
  </div>
}

const styles = `
.dsh-agent-team-subagents { display: grid; gap: 4px; min-width: 0; font-size: 13px; }
.dsh-agent-team-subagents .at-sub-list { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.dsh-agent-team-subagents .at-sub-row {
  display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0;
  min-height: 30px; padding: 2px 6px; border: 0; border-radius: 7px;
  background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer;
}
@media (hover: hover) {
  .dsh-agent-team-subagents .at-sub-row:hover { background: var(--dsw-alias-interactive-bg-hover, #8882); }
}
.dsh-agent-team-subagents .at-sub-dot {
  flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%;
  background: var(--dsw-alias-label-secondary, #999);
}
.dsh-agent-team-subagents li.is-running .at-sub-dot {
  background: var(--dsw-alias-state-success-primary, #2f9e63);
  animation: at-sub-pulse 1.2s ease-in-out infinite;
}
@keyframes at-sub-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
.dsh-agent-team-subagents .at-sub-name {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-agent-team-subagents .at-sub-tag {
  flex: 0 0 auto; padding: 0 7px; border-radius: 999px; font-size: 11px; line-height: 17px;
  border: 1px solid var(--dsw-alias-border-l2, #8886); color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-agent-team-subagents .at-sub-tag.kind-worker {
  border-color: var(--dsw-alias-state-business-primary, #527ef5); color: var(--dsw-alias-state-business-primary, #527ef5);
}
.dsh-agent-team-subagents .at-sub-tag.kind-reviewer {
  border-color: var(--dsw-alias-state-warn-primary, #b8860b); color: var(--dsw-alias-state-warn-primary, #b8860b);
}
.dsh-agent-team-subagents .at-sub-tag.kind-custom {
  border-color: var(--dsw-alias-brand-primary, #6f8dff); color: var(--dsw-alias-brand-primary, #6f8dff);
}
.dsh-agent-team-subagents .at-sub-duration {
  flex: 0 0 auto; font-size: 12px; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-agent-team-subagents .at-sub-chevron { flex: 0 0 auto; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-subagents .at-sub-message { margin: 0; padding: 4px 2px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-subagents .at-sub-retry {
  margin-inline-start: 8px; padding: 2px 10px; border: 1px solid var(--dsw-alias-border-l2, #8886);
  border-radius: 7px; background: transparent; color: inherit; font: inherit; cursor: pointer;
}
`
