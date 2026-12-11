import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-team'
import type { TeamGraph, TeamGraphEdge, TeamGraphNode, TeamRole } from '../shared/types.ts'
import type { TeamSnapshot, TeamStore } from './store.ts'

/** Latest assistant output kept per node; the graph view never shows older turns. */
const SUMMARY_CHARS = 160
/** Latest message kept per direction; enough to render the edge, never a log. */
const MESSAGE_CHARS = 2000
/** How many trailing events hydrate one session on first sight. */
const HYDRATE_EVENTS = 240
/** How often the member set is re-read from the live subagent tree. */
const SYNC_MS = 2500
/** Unmatched `send_message` calls older than this are dropped, not reported. */
const PENDING_MS = 120_000

interface Seat {
  name: string
  roleName: string
  kind: TeamGraphNode['kind']
}

interface PendingSend {
  from: string
  targetName: string
  message: string
  at: number
}

interface RootLive {
  /** Identity of the assignment: `native`, or the saved snapshot generation. */
  key: string
  native: boolean
  /** First session seq that belongs to this assignment; earlier events are history. */
  startSeq: number
  seats: Map<string, Seat>
  edges: Map<string, TeamGraphEdge>
  summaries: Map<string, string>
  /** `send_message` calls awaiting their tool result, or a resolvable target. */
  pending: Map<string, PendingSend>
  /** Member ids bound to the current assignment (template sessions). */
  configured: Set<string>
  hydrating: boolean
  syncing: boolean
  syncedAt: number
}

/**
 * Live, memory-only team telemetry for the graph view: who is on the team, who is
 * producing output, and the newest message in each direction. Nothing is stored,
 * and switching teams resets the picture instead of keeping history.
 *
 * Seats outlive their Agent: DSH disposes a teammate's Agent when its turn ends
 * and resumes it on the next message, so the member set comes from bindings and
 * the live subagent tree instead of the Agent registry. Each assignment records
 * its first session seq, so a replayed summary or message never crosses teams.
 */
export class LiveTeam {
  private readonly states = new Map<string, RootLive>()

  constructor(private readonly ctx: Context, private readonly store: TeamStore) {}

  /** Record one `team_spawn`: the new seat and the Commander's task brief. */
  noteSpawn(rootId: string, childId: string, name: string, role: TeamRole, task: string): void {
    const state = this.ensure(rootId)
    if (state === undefined) return
    state.seats.set(childId, { name, roleName: role.name, kind: role.kind })
    state.configured.add(childId)
    this.openEdge(state, rootId, childId, task)
  }

  /** Root agent disposed: drop its whole picture. Member seats survive their Agents. */
  forget(agent: Agent): void {
    this.states.delete(agent.id)
  }

  /**
   * A member Session was torn down with its Agent. Only the root owns a picture:
   * a member seat stays until the subagent tree and its binding both drop it.
   */
  forgetSession(sessionId: string): void {
    this.states.delete(sessionId)
  }

  close(): void {
    this.states.clear()
  }

  /** Current graph for one root conversation; empty when no team is active. */
  graph(rootId: string): TeamGraph {
    // Check liveness first: a closed conversation must not create a picture, and a
    // briefly missing Agent must not delete one that will be back.
    if (this.ctx.agents.get(rootId as SessionId) === undefined) return inactive()
    const state = this.ensure(rootId)
    if (state === undefined) return inactive()
    const snapshot = this.store.rootSnapshot(rootId)
    if (snapshot === undefined && !this.nativeEnabled(rootId)) {
      this.states.delete(rootId)
      return inactive()
    }
    this.prunePending(state)
    this.retryPending(rootId, state)
    if (Date.now() - state.syncedAt > SYNC_MS) void this.syncMembers(rootId, state)
    const commander = snapshot?.team.roles.find(role => role.kind === 'commander')
    const nodes: TeamGraphNode[] = []
    nodes.push({
      id: rootId,
      name: 'lead',
      roleName: commander?.name ?? 'Commander',
      kind: 'commander',
      running: this.ctx.agents.get(rootId as SessionId)?.status === 'running',
      summary: state.summaries.get(rootId) ?? '',
    })
    for (const [id, seat] of state.seats) {
      const agent = this.ctx.agents.get(id as SessionId)
      nodes.push({
        id,
        name: seat.name,
        roleName: seat.roleName,
        kind: seat.kind,
        running: agent?.status === 'running',
        summary: state.summaries.get(id) ?? '',
      })
    }
    const known = new Set(nodes.map(node => node.id))
    const edges = [...state.edges.values()].filter(edge => known.has(edge.from) && known.has(edge.to))
    return { active: true, teamName: snapshot?.team.name ?? null, generation: snapshot?.generation ?? null, nodes, edges }
  }

  /** `session/event` feed: newest output, and messages once their send succeeds. */
  onSessionEvent(session: { id: string }, event: SessionEvent): void {
    const rootId = this.rootOf(session.id)
    if (rootId === undefined) return
    const state = this.ensure(rootId)
    if (state === undefined) return
    const message = event as { type: string; time: number; data: unknown }
    if (message.type === 'assistant/message') {
      const text = textOf((message.data as { message?: { content?: readonly unknown[]; blocks?: readonly unknown[] } }).message ?? {})
      if (text !== '') state.summaries.set(session.id, truncate(text, SUMMARY_CHARS))
      return
    }
    const call = sendCallOf(message)
    if (call !== undefined) {
      state.pending.set(call.callId, { from: session.id, targetName: call.targetName, message: call.message, at: Date.now() })
      return
    }
    const result = sendResultOf(message)
    if (result === undefined) return
    this.prunePending(state)
    const pending = state.pending.get(result.callId)
    if (pending === undefined) return
    // Guard denials and thrown errors set `isError`, without a nested error detail:
    // the send failed, so it is dropped instead of retried.
    if (result.failed) {
      state.pending.delete(result.callId)
      return
    }
    void this.deliver(rootId, state, result.callId, pending)
  }

  /** Record one delivered send, or keep it pending until its target is known. */
  private async deliver(rootId: string, state: RootLive, callId: string, pending: PendingSend): Promise<void> {
    const target = this.seatOf(state, rootId, pending.targetName)
      ?? await this.resolveTarget(rootId, pending.targetName)
    if (this.states.get(rootId) !== state) return
    if (target === undefined) return
    state.pending.delete(callId)
    if (!state.seats.has(target) && target !== rootId) {
      state.seats.set(target, { name: pending.targetName, roleName: '', kind: state.native ? 'teammate' : 'custom' })
    }
    this.openEdge(state, pending.from, target, pending.message)
  }

  /** Resolve a native member name that the tree learned after the seat list. */
  private async resolveTarget(rootId: string, name: string): Promise<string | undefined> {
    const agent = this.ctx.agents.get(rootId as SessionId)
    if (agent === undefined) return undefined
    try {
      const id = await this.ctx.subagents.resolveName(agent, name, AbortSignal.timeout(1500))
      return String(id)
    } catch {
      return undefined
    }
  }

  /** Retry sends whose target was not known when the result arrived. */
  private retryPending(rootId: string, state: RootLive): void {
    for (const [callId, pending] of state.pending) {
      const target = this.seatOf(state, rootId, pending.targetName)
      if (target === undefined) continue
      state.pending.delete(callId)
      this.openEdge(state, pending.from, target, pending.message)
    }
  }

  private nativeEnabled(rootId: string): boolean {
    const agent = this.ctx.agents.get(rootId as SessionId)
    if (agent === undefined) return false
    try {
      return this.ctx.agentTeams.isEnabled(agent)
    } catch {
      return false
    }
  }

  /** Map any tracked session to the conversation root that owns it. */
  private rootOf(sessionId: string): string | undefined {
    if (this.store.rootSnapshot(sessionId) !== undefined) return sessionId
    const bound = this.store.rootIdOf(sessionId)
    if (bound !== undefined) return bound
    const agent = this.ctx.agents.get(sessionId as SessionId)
    if (agent === undefined) return undefined
    try {
      const root = this.ctx.subagents.rootOf(agent)
      if (root.id === agent.id) return this.ctx.agentTeams.isEnabled(root) ? root.id : undefined
      return root.id
    } catch {
      return undefined
    }
  }

  private seatOf(state: RootLive, rootId: string, name: string): string | undefined {
    if (name === rootId || name === 'lead' || name === 'commander') return rootId
    if (state.seats.has(name)) return name
    for (const [id, seat] of state.seats) if (seat.name === name) return id
    return undefined
  }

  private openEdge(state: RootLive, from: string, to: string, message: string): void {
    if (from === to || message.trim() === '') return
    const id = `${from}->${to}`
    const previous = state.edges.get(id)
    state.edges.set(id, {
      id, from, to,
      message: truncate(message.trim(), MESSAGE_CHARS),
      time: Date.now(),
      count: (previous?.count ?? 0) + 1,
    })
  }

  private prunePending(state: RootLive): void {
    const threshold = Date.now() - PENDING_MS
    for (const [id, pending] of state.pending) if (pending.at < threshold) state.pending.delete(id)
  }

  /** Reset on a new assignment; hydrate current members and current output once. */
  private ensure(rootId: string): RootLive | undefined {
    const snapshot = this.store.rootSnapshot(rootId)
    const key = snapshot === undefined ? 'native' : `snapshot:${snapshot.generation ?? 'legacy'}`
    const existing = this.states.get(rootId)
    if (existing !== undefined) {
      if (existing.key === key) return existing
      this.states.delete(rootId)
    }
    if (snapshot === undefined && !this.nativeEnabled(rootId)) return undefined
    const state: RootLive = {
      key, native: snapshot === undefined,
      startSeq: snapshot?.startSeq ?? 0,
      seats: new Map(), edges: new Map(), summaries: new Map(), pending: new Map(), configured: new Set(),
      hydrating: false, syncing: false, syncedAt: 0,
    }
    this.states.set(rootId, state)
    void this.hydrate(rootId, snapshot, state).catch(() => undefined)
    return state
  }

  /** Fill the first picture from live Sessions so the tab is useful immediately. */
  private async hydrate(rootId: string, snapshot: TeamSnapshot | undefined, state: RootLive): Promise<void> {
    if (state.hydrating) return
    state.hydrating = true
    try {
      // Configured members first: the catalog only renames them, never adds members
      // of an earlier assignment back into a switched team.
      if (snapshot !== undefined) this.fillConfiguredSeats(rootId, snapshot, state)
      await this.syncMembers(rootId, state)
      if (this.states.get(rootId) !== state) return
      // A legacy snapshot has no assignment watermark: replaying would cross teams.
      if (snapshot !== undefined && snapshot.startSeq === undefined) return
      for (const id of [rootId, ...state.seats.keys()]) {
        if (this.states.get(rootId) !== state) return
        const session = this.ctx.sessions.get(id as never)
        if (session === undefined) continue
        try {
          this.scanSession(id, session, rootId, state)
        } catch {
          /* A session that cannot be read only means this node starts empty. */
        }
      }
    } finally {
      state.hydrating = false
    }
  }

  /** Replay this assignment's newest events into summaries and message edges. */
  private scanSession(
    sessionId: string,
    session: { seq: unknown; snapshotEvents: (from: never) => readonly SessionEvent[] },
    rootId: string,
    state: RootLive,
  ): void {
    const from = Math.max(state.startSeq, Number(session.seq) - HYDRATE_EVENTS) as never
    const events = session.snapshotEvents(from)
    const sends = new Map<string, { targetName: string; message: string }>()
    for (const event of events) {
      if (this.states.get(rootId) !== state) return
      const message = event as { type: string; data: unknown }
      const call = sendCallOf(message)
      if (call !== undefined) {
        sends.set(call.callId, { targetName: call.targetName, message: call.message })
        continue
      }
      const result = sendResultOf(message)
      if (result !== undefined) {
        const send = sends.get(result.callId)
        if (send === undefined || result.failed) continue
        const target = this.seatOf(state, rootId, send.targetName)
        if (target !== undefined) this.openEdge(state, sessionId, target, send.message)
        continue
      }
      if (message.type === 'assistant/message') {
        const data = message.data as { message?: { content?: readonly unknown[]; blocks?: readonly unknown[] } }
        const text = textOf(data.message ?? {})
        if (text !== '') state.summaries.set(sessionId, truncate(text, SUMMARY_CHARS))
      }
    }
  }

  /** Configured members come from bindings, which outlive their disposed Agents. */
  private fillConfiguredSeats(rootId: string, snapshot: TeamSnapshot, state: RootLive): void {
    const roles = new Map(snapshot.team.roles.map(role => [role.id, role]))
    for (const member of this.store.membersOf(rootId)) {
      // A binding without a generation is legacy data and belongs to no assignment.
      if (member.generation !== snapshot.generation) continue
      const role = roles.get(member.roleId)
      if (role === undefined) continue
      const seat = state.seats.get(member.id)
      state.seats.set(member.id, {
        name: seat?.name ?? (role.kind === 'commander' ? 'lead' : role.name),
        roleName: role.name,
        kind: role.kind,
      })
      state.configured.add(member.id)
    }
  }

  /** Re-read the live subagent tree; a disposed teammate's Agent must not drop its seat. */
  private async syncMembers(rootId: string, state: RootLive): Promise<void> {
    if (state.syncing) return
    state.syncing = true
    state.syncedAt = Date.now()
    try {
      const entries = await this.ctx.subagents.listDescendants(rootId as never)
      if (this.states.get(rootId) !== state) return
      const names = new Map<string, string>()
      for (const entry of entries) {
        if (entry.kind === 'child' && entry.parentId === rootId && 'name' in entry && entry.name !== undefined) {
          names.set(entry.id, entry.name)
        }
      }
      for (const [id, name] of names) {
        const seat = state.seats.get(id)
        if (seat === undefined) {
          if (state.native) state.seats.set(id, { name, roleName: '', kind: 'teammate' })
          continue
        }
        if (seat.name !== name) seat.name = name
      }
      for (const id of [...state.seats.keys()]) {
        if (state.native) {
          if (!names.has(id) && this.ctx.agents.get(id as SessionId) === undefined) state.seats.delete(id)
          continue
        }
        const known = state.configured.has(id) || names.has(id) || this.ctx.agents.get(id as SessionId) !== undefined
        if (!known) state.seats.delete(id)
      }
    } catch {
      /* A missing tree only means the next poll refreshes it. */
    } finally {
      state.syncing = false
    }
  }
}

/** Tolerant read of a `send_message` call, including the packaged PTC dispatch shape. */
function sendCallOf(event: { type: string; data: unknown }): { callId: string; targetName: string; message: string } | undefined {
  if (!event.type.startsWith('tool/')) return undefined
  const data = event.data as { name?: unknown; arguments?: unknown; callId?: unknown; toolCall?: { name?: unknown; arguments?: unknown; id?: unknown } } | undefined
  if (data === undefined || typeof data !== 'object') return undefined
  const candidate = (data.toolCall ?? data) as { name?: unknown; arguments?: unknown; id?: unknown }
  if (candidate.name !== 'send_message') return undefined
  const args = parseArguments(typeof candidate.arguments === 'string' ? candidate.arguments : '')
  const callId = String(data.callId ?? candidate.id ?? '')
  if (args === undefined || callId === '') return undefined
  return { callId, targetName: args.agent, message: args.message }
}

/** Tolerant read of a tool result; `isError` is the only failure signal all paths set. */
function sendResultOf(event: { type: string; data: unknown }): { callId: string; failed: boolean } | undefined {
  if (!event.type.startsWith('tool/')) return undefined
  const data = event.data as { message?: { toolCallId?: unknown; isError?: unknown } } | undefined
  const message = data?.message
  if (message === undefined || message.toolCallId === undefined) return undefined
  return { callId: String(message.toolCallId), failed: message.isError === true }
}

function inactive(): TeamGraph {
  return { active: false, teamName: null, generation: null, nodes: [], edges: [] }
}

function textOf(message: { content?: readonly unknown[]; blocks?: readonly unknown[] }): string {
  const blocks = message.content ?? message.blocks ?? []
  const parts: string[] = []
  for (const block of blocks) {
    const value = block as { type?: string; text?: unknown }
    if (value.type === 'text' && typeof value.text === 'string') parts.push(value.text)
  }
  return parts.join('\n').replace(/\s+/g, ' ').trim()
}

function parseArguments(json: string): { agent: string; message: string } | undefined {
  try {
    const value = JSON.parse(json) as { agent?: unknown; message?: unknown }
    if (typeof value.agent !== 'string' || typeof value.message !== 'string') return undefined
    return { agent: value.agent, message: value.message }
  } catch {
    return undefined
  }
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}
