import { lockScreenSummary, lockScreenTitles, publicAssistantReply } from './notification-content.js'

const MAX_ACTIVITY_AGE = 8 * 60 * 60_000
const RECOVERY_INTERVAL = 15_000
const REFRESH_INTERVAL = 5 * 60_000
const PREVIEW_RETRY_INTERVAL = 15 * 60_000
const CHANGE_DELAY = 350
const MAX_PENDING = 999
const LOCK_SCREEN_LABEL = 72
const LOCK_SCREEN_SUMMARY = 150
const GLOBAL_SESSION_ID = '__global__'
const ACTIVITY_ID = /^[a-f0-9]{32}$/
const TOKEN = /^(?:[a-f0-9]{2}){16,128}$/
const LANGUAGES = new Set(['zh', 'zh-Hant', 'en', 'ja', 'ko', 'fr', 'es', 'it', 'ru', 'de', 'pl', 'tr', 'ar'])
const DROPPED = new Set([400, 401, 403, 404, 409, 410])
const TERMINAL = new Set(['completed', 'failed', 'stopped'])

const GLOBAL_COPY = {
	zh: { runningN: n => `${n} 个任务运行中`, waitRun: (w, r) => `待答 ${w} · 运行 ${r}`, also: t => `同时进行：${t}`, allDone: '全部任务已完成' },
	'zh-Hant': { runningN: n => `${n} 個任務執行中`, waitRun: (w, r) => `待答 ${w} · 執行 ${r}`, also: t => `同時進行：${t}`, allDone: '全部任務已完成' },
	en: { runningN: n => `${n} tasks running`, waitRun: (w, r) => `${w} waiting · ${r} running`, also: t => `Also: ${t}`, allDone: 'All tasks completed' },
	ja: { runningN: n => `${n} 件実行中`, waitRun: (w, r) => `回答待ち ${w} · 実行 ${r}`, also: t => `並行中：${t}`, allDone: 'すべてのタスクが完了' },
	ko: { runningN: n => `${n}개 작업 실행 중`, waitRun: (w, r) => `대기 ${w} · 실행 ${r}`, also: t => `함께 진행: ${t}`, allDone: '모든 작업 완료' },
	fr: { runningN: n => `${n} tâches en cours`, waitRun: (w, r) => `${w} att. · ${r} en cours`, also: t => `Aussi : ${t}`, allDone: 'Toutes les tâches terminées' },
	es: { runningN: n => `${n} tareas en curso`, waitRun: (w, r) => `${w} esp. · ${r} en curso`, also: t => `Además: ${t}`, allDone: 'Todas las tareas completadas' },
	it: { runningN: n => `${n} attività in corso`, waitRun: (w, r) => `${w} att. · ${r} in corso`, also: t => `Anche: ${t}`, allDone: 'Tutte le attività completate' },
	ru: { runningN: n => `В работе: ${n}`, waitRun: (w, r) => `Ждут ${w} · Раб. ${r}`, also: t => `Также: ${t}`, allDone: 'Все задачи завершены' },
	de: { runningN: n => `${n} Aufgaben aktiv`, waitRun: (w, r) => `${w} wart. · ${r} aktiv`, also: t => `Auch: ${t}`, allDone: 'Alle Aufgaben erledigt' },
	pl: { runningN: n => `W toku: ${n}`, waitRun: (w, r) => `Czek. ${w} · Tok ${r}`, also: t => `Także: ${t}`, allDone: 'Wszystkie zadania ukończone' },
	tr: { runningN: n => `${n} görev çalışıyor`, waitRun: (w, r) => `${w} bekliyor · ${r} aktif`, also: t => `Ayrıca: ${t}`, allDone: 'Tüm görevler tamamlandı' },
	ar: { runningN: n => `${n} مهام جارية`, waitRun: (w, r) => `${w} انتظار · ${r} جاري`, also: t => `أيضاً: ${t}`, allDone: 'اكتملت جميع المهام' },
}

export const LIVE_ACTIVITY_METHODS = new Set(['getLiveActivityStatus', 'trackLiveActivity', 'stopLiveActivity'])

function validSession(id) {
	return typeof id === 'string' && id.length > 0 && id.length <= 512
}

function isActive(status) {
	return status?.state === 'running' || status?.state === 'waiting'
}

function sanitizeLabel(value, limit = LOCK_SCREEN_LABEL) {
	if (typeof value !== 'string') return undefined
	const cleaned = value.replace(/[\p{Cc}\p{Cs}\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim()
	if (!cleaned) return undefined
	const chars = Array.from(cleaned)
	return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : cleaned
}

function safeQuestionCount(questions) {
	return Array.isArray(questions) && questions.every(item => item && typeof item.id === 'string'
		&& typeof item.question === 'string' && item.intent?.kind !== 'approval') ? questions.length : 0
}

function pendingQuestions(values, currentRequests, preview) {
	const answered = new Set()
	for (const target of ['next-step', 'next-turn']) {
		for (const message of values?.inbox?.[target] ?? []) {
			const source = message?.source
			if (source?.kind === 'user-question-reply' && typeof source.callId === 'string') answered.add(source.callId)
		}
	}
	const pending = new Map()
	for (const item of values?.userQuestions?.active ?? []) {
		if (typeof item?.callId === 'string' && (item.state === 'open' || item.state === 'continued')
			&& !answered.has(item.callId)) pending.set(item.callId, item.questions)
	}
	for (const request of currentRequests ?? []) {
		const callId = request.wait?.callId
		if (request.signal?.aborted || answered.has(callId)) continue
		const key = callId ?? request
		if (!pending.has(key)) pending.set(key, request.questions)
	}
	let count = 0
	let summary
	for (const questions of pending.values()) {
		const length = safeQuestionCount(questions)
		if (preview && length && !summary) {
			for (const item of questions) {
				summary = lockScreenSummary(item.question)
				if (summary) break
			}
		}
		count += length
	}
	return { pending: Math.min(count, MAX_PENDING), summary }
}

function terminalState(event) {
	const reason = event?.type === 'turn/end' ? event.data?.reason?.kind : undefined
	if (reason === 'completed') return 'completed'
	if (reason === 'error' || reason === 'blocked' || reason === 'max-tokens') return 'failed'
	return 'stopped'
}

function completedReply(events, turn) {
	if (!Number.isSafeInteger(turn)) return undefined
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index]
		if (event?.type === 'turn/start' && event.data?.turn === turn) break
		const reply = publicAssistantReply(event)
		if (reply?.turn === turn) return lockScreenSummary(reply.preview)
	}
}

/** Reads the host's current Agent and question projection, also for a detached session. */
async function readStatus(ctx, sessionId, requests, signal, ending, preview) {
	let observation
	try {
		const workspace = ctx.get('workspaceRegistry')
		if (workspace?.archivedSessionIds?.includes(sessionId)) return { state: 'stopped', pending: 0 }

		const sessions = ctx.get('sessions')
		const agents = ctx.get('agents')
		const projections = ctx.get('sessionProjections')
		const query = ctx.get('sessionQuery')
		const session = sessions?.get(sessionId)
		let values
		if (session && typeof projections?.snapshot === 'function') {
			values = projections.snapshot(session, preview ? ['userQuestions', 'inbox', 'title'] : ['userQuestions', 'inbox']).values
		} else if (typeof query?.observeSession === 'function') {
			observation = await query.observeSession(sessionId, { signal, projectionMode: 'all' })
			values = observation?.projections?.values
		} else {
			return
		}

		const titles = preview ? lockScreenTitles(ctx, sessionId, session, values?.title) : {}
		const status = (state, pending = 0, summary) => ({ state, pending, ...titles, ...(summary ? { summary } : {}) })
		const waiting = pendingQuestions(values, requests, preview)
		if (waiting.pending > 0) return status('waiting', waiting.pending, waiting.summary)
		if (agents?.get(sessionId)?.status === 'running') return status('running')
		if (!ending) return status('stopped')
		if (ending !== true && (!preview || ending.state !== 'completed' || ending.summary)) {
			return status(ending.state, 0, preview ? ending.summary : undefined)
		}
		if (!observation && typeof query?.observeSession === 'function') {
			try { observation = await query.observeSession(sessionId, { signal, projectionMode: 'none' }) }
			catch (error) {
				if (ending !== true && error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') return status(ending.state)
				throw error
			}
		}
		const events = observation?.events ?? []
		const turn = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
		const state = ending === true ? terminalState(turn) : ending.state
		const summary = preview && state === 'completed' && session?.header?.origin !== 'subagent' && terminalState(turn) === 'completed' &&
			(ending === true || turn.data?.turn === ending.turn) ? completedReply(events, turn.data?.turn) : undefined
		return status(state, 0, summary)
	} catch (error) {
		if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return { state: 'stopped', pending: 0 }
	} finally {
		observation?.[Symbol.dispose]?.()
	}
}

/** Reads the aggregate status across all live non-archived sessions on this desktop. */
async function readGlobalStatus(ctx, requestsMap, signal, ending, preview, language, lastFocus) {
	const workspaceRegistry = ctx.get('workspaceRegistry')
	const archived = new Set(workspaceRegistry?.archivedSessionIds ?? [])
	const sessions = ctx.get('sessions')
	const agents = ctx.get('agents')
	const projections = ctx.get('sessionProjections')
	const copy = GLOBAL_COPY[language] ?? GLOBAL_COPY.en

	const candidates = new Map()
	const liveList = typeof sessions?.list === 'function' ? sessions.list() : []
	for (const session of liveList ?? []) {
		if (!session?.id || archived.has(session.id)) continue
		candidates.set(session.id, session)
	}
	for (const sessionId of requestsMap.keys()) {
		if (!sessionId || archived.has(sessionId) || candidates.has(sessionId)) continue
		candidates.set(sessionId, sessions?.get?.(sessionId))
	}

	const waiting = []
	const runningAll = []
	let totalPending = 0

	for (const [sessionId, session] of candidates) {
		signal?.throwIfAborted?.()
		const currentRequests = requestsMap.get(sessionId)
		let values
		if (session && typeof projections?.snapshot === 'function') {
			try {
				values = projections.snapshot(session, preview ? ['userQuestions', 'inbox', 'title'] : ['userQuestions', 'inbox']).values
			} catch { /* Ignore transient projection snapshot failures for individual sessions. */ }
		}
		const titles = preview ? lockScreenTitles(ctx, sessionId, session, values?.title) : {}
		const isSubagent = session?.header?.origin === 'subagent'
		const updatedAt = Number(session?.updatedAt ?? session?.seq ?? 0) || 0

		const q = pendingQuestions(values, currentRequests, preview)
		if (q.pending > 0) {
			totalPending += q.pending
			waiting.push({ sessionId, ...titles, summary: q.summary, updatedAt, isSubagent })
			continue
		}
		if (agents?.get?.(sessionId)?.status === 'running') {
			runningAll.push({ sessionId, ...titles, updatedAt, isSubagent })
		}
	}

	const runningTopLevel = runningAll.filter(item => !item.isSubagent)
	const running = runningTopLevel.length > 0 ? runningTopLevel : runningAll

	waiting.sort((a, b) => b.updatedAt - a.updatedAt)
	running.sort((a, b) => b.updatedAt - a.updatedAt)

	if (waiting.length > 0) {
		const focus = waiting[0]
		const workspace = preview
			? (running.length > 0 ? sanitizeLabel(copy.waitRun(waiting.length, running.length)) : focus.workspace)
			: undefined
		const title = preview ? focus.title : undefined
		const summary = preview ? focus.summary : undefined
		return {
			status: {
				state: 'waiting',
				pending: Math.min(MAX_PENDING, Math.max(1, totalPending)),
				...(workspace ? { workspace } : {}),
				...(title ? { title } : {}),
				...(summary ? { summary } : {}),
			},
			focus: { sessionId: focus.sessionId, title: focus.title },
		}
	}

	if (running.length > 0) {
		const focus = running[0]
		const extra = Math.max(0, running.length - 2)
		const secondary = running.length > 1
			? sanitizeLabel(`${copy.also(running[1].title ?? running[1].sessionId.slice(0, 8))}${extra > 0 ? ` +${extra}` : ''}`, LOCK_SCREEN_SUMMARY)
			: undefined
		const workspace = preview
			? (running.length > 1 ? sanitizeLabel(copy.runningN(running.length)) : focus.workspace)
			: undefined
		const title = preview ? focus.title : undefined
		return {
			status: {
				state: 'running',
				pending: 0,
				...(workspace ? { workspace } : {}),
				...(title ? { title } : {}),
				...(secondary ? { summary: secondary } : {}),
			},
			focus: { sessionId: focus.sessionId, title: focus.title },
		}
	}

	if (!ending) return { status: { state: 'stopped', pending: 0 }, focus: lastFocus }

	const endState = ending && typeof ending === 'object' && ending.state === 'failed' ? 'failed' : 'completed'
	const title = preview ? (sanitizeLabel(lastFocus?.title) ?? sanitizeLabel(copy.allDone)) : undefined
	const summary = preview && ending && typeof ending === 'object' && ending.summary
		? sanitizeLabel(ending.summary, LOCK_SCREEN_SUMMARY)
		: undefined
	return {
		status: {
			state: endState,
			pending: 0,
			...(title ? { title } : {}),
			...(summary ? { summary } : {}),
		},
		focus: lastFocus,
	}
}

export class LiveActivities {
	constructor(ctx, { binding, bindings, set, paired, provision, request }) {
		this.ctx = ctx
		this.binding = binding
		this.bindings = bindings
		this.set = set
		this.paired = paired
		this.provision = provision
		this.request = request
		this.watches = new Map()
		this.requests = new Map()
		this.replies = new WeakMap()
		this.operations = new Map()
		this.controller = new AbortController()
	}

	get enabled() {
		try {
			return typeof this.ctx?.get?.('sessions')?.get === 'function' && typeof this.ctx?.get?.('agents')?.get === 'function'
				&& (typeof this.ctx?.get?.('sessionProjections')?.snapshot === 'function'
					|| typeof this.ctx?.get?.('sessionQuery')?.observeSession === 'function')
		} catch {
			return false
		}
	}

	isClosed() { return this.controller.signal.aborted }

	status(sessionId, ending = false, preview = true) {
		const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(4_000)])
		return readStatus(this.ctx, sessionId, this.requests.get(sessionId), signal, ending, preview)
	}

	globalStatus(ending = false, preview = true, language = 'en', lastFocus) {
		const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(4_000)])
		return readGlobalStatus(this.ctx, this.requests, signal, ending, preview, language, lastFocus)
	}

	handle(id, active, method, args) {
		if (!this.enabled || this.isClosed()) return false
		const { activityId, sessionId, token, version, language, preview, mode, managedByPhone } = args ?? {}
		if (method === 'getLiveActivityStatus') {
			if (!active || !validSession(sessionId)) return false
			return this.status(sessionId).then(status => isActive(status) ? status : false)
		}
		if (typeof activityId !== 'string' || !ACTIVITY_ID.test(activityId)) return false
		if (method === 'stopLiveActivity') return this.serial(id, () => this.stop(id, activityId))
		const isGlobal = mode === 'global' || sessionId === GLOBAL_SESSION_ID
		const phoneManaged = managedByPhone === true
		if (!isGlobal && !validSession(sessionId)) return false
		if (!phoneManaged && (typeof token !== 'string' || !TOKEN.test(token))) return false
		if (phoneManaged && token !== undefined && (typeof token !== 'string' || !TOKEN.test(token))) return false
		if ((preview !== undefined && typeof preview !== 'boolean')
			|| !Number.isSafeInteger(version) || version < 1 || !LANGUAGES.has(language)) return false
		return this.serial(id, () => this.track(id, active, {
			activityId,
			sessionId: isGlobal ? GLOBAL_SESSION_ID : sessionId,
			mode: isGlobal ? 'global' : 'session',
			managedByPhone: phoneManaged,
			token,
			version,
			language,
			preview: preview === true,
		}))
	}

	serial(id, operation) {
		const previous = this.operations.get(id) ?? Promise.resolve()
		const next = previous.then(operation).catch(() => false)
		this.operations.set(id, next)
		return next.finally(() => { if (this.operations.get(id) === next) this.operations.delete(id) })
	}

	async track(id, active, { activityId, sessionId, mode, managedByPhone, token, version, language, preview }) {
		if (this.isClosed() || !this.paired(id)) return false
		const previous = this.binding(id)?.activity
		const sameActivity = previous?.activityId === activityId
		if (sameActivity && (previous.sessionId !== sessionId || previous.version > version || previous.expiresAt <= Date.now())) return false
		if (!sameActivity && !active) return false
		if (!managedByPhone) {
			const initial = mode === 'global'
				? (await this.globalStatus(false, preview, language)).status
				: await this.status(sessionId, false, preview)
			if (!sameActivity && !isActive(initial)) return false
			if (!sameActivity && !await this.provision(id)) return false
			if (this.isClosed() || !this.paired(id)) return false
			const accepted = await this.request(id, '/activity', 'PUT', 'phone', { activityId, token, version, language }, this.controller.signal)
			if (accepted !== 204 || this.isClosed() || !this.paired(id)) return false
		} else {
			if (!sameActivity && !await this.provision(id)) return false
			if (this.isClosed() || !this.paired(id)) return false
		}
		const watch = sameActivity && previous.version === version && previous.preview === preview && previous.mode === mode
			? previous
			: {
				activityId,
				sessionId,
				mode,
				managedByPhone,
				version,
				language,
				preview,
				expiresAt: sameActivity ? previous.expiresAt : Date.now() + MAX_ACTIVITY_AGE,
			}
		this.set(id, watch)
		this.schedule(id, watch, managedByPhone ? true : undefined)
		this.recover()
		const current = mode === 'global'
			? (await this.globalStatus(false, preview, language)).status
			: await this.status(sessionId, false, preview)
		if (this.isClosed() || !this.paired(id)) return false
		if (managedByPhone) return current ?? { state: 'stopped', pending: 0 }
		return isActive(current) ? current : false
	}

	async stop(id, activityId) {
		if (this.isClosed() || !this.paired(id)) return false
		if (!this.binding(id)) return true
		const previous = this.binding(id)?.activity
		if (previous?.activityId === activityId) this.clear(id)
		if (previous?.managedByPhone) return true
		const accepted = await this.request(id, '/activity/' + activityId, 'DELETE', 'phone', undefined, this.controller.signal)
		return accepted === 204 || accepted === 404 || accepted === 409 || accepted === 410
	}

	clear(id) {
		this.set(id, undefined)
		this.forget(id)
	}

	forget(id) {
		clearTimeout(this.watches.get(id)?.timer)
		this.watches.delete(id)
		this.recover()
	}

	close() {
		this.controller.abort()
		clearInterval(this.heartbeat)
		for (const entry of this.watches.values()) clearTimeout(entry.timer)
		this.watches.clear()
		this.requests.clear()
	}

	install(listen) {
		if (!this.enabled) return
		const options = { global: true }
		listen('agent/status', ({ agent }) => this.changed(agent?.id), options)
		listen('api-session/removed', sessionId => this.changed(sessionId), options)
		listen('session/event', (session, event) => {
			const type = event?.type
			if (type === 'assistant/message' && session.header?.origin !== 'subagent' &&
				[...this.watches.values()].some(entry => (entry.activity.mode === 'global' || entry.activity.sessionId === session.id) && entry.activity.preview === true)) {
				const reply = publicAssistantReply(event)
				if (reply) this.replies.set(session, reply)
			} else if (type === 'turn/start') {
				this.replies.delete(session)
				this.changed(session.id, true)
			} else if (type === 'turn/end') {
				const reply = this.replies.get(session)
				this.replies.delete(session)
				const state = terminalState(event)
				const turn = event.data?.turn
				const summary = state === 'completed' && reply && reply.turn === turn ? lockScreenSummary(reply.preview) : undefined
				this.changed(session.id, { state, turn, summary })
			} else if (type === 'agent/inbox/spliced' || type?.startsWith('user-question')) this.changed(session.id)
		}, options)
		listen('user-questions/request', async (request, next) => {
			const sessionId = request.agent?.session?.id
			if (!validSession(sessionId) || !safeQuestionCount(request.questions)) return next()
			let current = this.requests.get(sessionId)
			if (!current) this.requests.set(sessionId, current = new Set())
			current.add(request)
			this.changed(sessionId)
			try { return await next() } finally {
				current.delete(request)
				if (!current.size) this.requests.delete(sessionId)
				this.changed(sessionId)
			}
		}, { ...options, prepend: true })
		this.changed()
		this.recover()
	}

	recover() {
		const watching = !this.isClosed() && [...this.bindings()].some(([, binding]) => binding.activity != null)
		if (watching && !this.heartbeat) {
			this.heartbeat = setInterval(() => this.changed(), RECOVERY_INTERVAL)
			this.heartbeat.unref()
		} else if (!watching && this.heartbeat) {
			clearInterval(this.heartbeat)
			this.heartbeat = undefined
		}
	}

	changed(sessionId, ending) {
		if (this.isClosed()) return
		for (const [id, { activity, revoked }] of this.bindings()) {
			const isGlobal = activity?.mode === 'global'
			if (!activity || (!isGlobal && sessionId !== undefined && activity.sessionId !== sessionId)) continue
			if (revoked || !this.paired(id) || typeof activity.activityId !== 'string' || !ACTIVITY_ID.test(activity.activityId)
				|| !validSession(activity.sessionId) || !Number.isSafeInteger(activity.expiresAt) || activity.expiresAt <= Date.now()) this.clear(id)
			else this.schedule(id, activity, ending)
		}
	}

	schedule(id, activity, ending) {
		if (this.isClosed()) return
		let entry = this.watches.get(id)
		if (entry?.activity !== activity) {
			clearTimeout(entry?.timer)
			entry = { activity, failures: 0, when: 0, ending: true }
			this.watches.set(id, entry)
		}
		if (ending !== undefined) entry.ending = ending
		if (entry.inFlight) { entry.changed = true; return }
		if (entry.timer) return
		entry.timer = setTimeout(() => {
			entry.timer = undefined
			entry.inFlight = true
			void this.refresh(id, entry).catch(() => {}).finally(() => {
				entry.inFlight = false
				if (entry.changed && this.watches.get(id) === entry) {
					entry.changed = false
					this.schedule(id, activity)
				}
			})
		}, CHANGE_DELAY)
		entry.timer.unref()
	}

	current(id, entry) {
		return !this.isClosed() && this.watches.get(id) === entry && this.binding(id)?.activity === entry.activity
			&& this.paired(id) && entry.activity.expiresAt > Date.now()
	}

	async refresh(id, entry) {
		if (!this.current(id, entry)) return
		const observedEnding = entry.ending
		const preview = entry.activity.preview === true && (entry.previewRetryAt ?? 0) <= Date.now()
		let status
		if (entry.activity.mode === 'global') {
			const res = await this.globalStatus(observedEnding, preview, entry.activity.language, entry.lastFocus)
			status = res?.status
			if (res?.focus) entry.lastFocus = res.focus
		} else {
			status = await this.status(entry.activity.sessionId, observedEnding, preview)
		}
		if (!status || !this.current(id, entry)) return
		if (observedEnding !== entry.ending) return
		const key = JSON.stringify(status)
		const time = Date.now()
		if (key !== entry.key) {
			entry.key = key
			entry.failures = 0
			entry.when = 0
		}
		if (entry.when > time) return
		let accepted
		try {
			const deliver = (state) => this.request(id, '/activity/deliveries', 'POST', 'desktop', {
				activityId: entry.activity.activityId, ...state,
			}, this.controller.signal)
			accepted = await deliver(status)
			if (accepted === 422 && preview && (status.workspace || status.title || status.summary) && this.current(id, entry)) {
				// Older gateways reject the extra fields before admitting the update.
				entry.previewRetryAt = Date.now() + PREVIEW_RETRY_INTERVAL
				if (observedEnding !== entry.ending) return
				const legacy = { state: status.state, pending: status.pending }
				entry.key = JSON.stringify(legacy)
				accepted = await deliver(legacy)
			}
		} catch { /* Reconcile the newest state on a later heartbeat. */ }
		if (!this.current(id, entry)) return
		if (DROPPED.has(accepted) || (accepted === 204 && TERMINAL.has(status.state))) {
			this.clear(id)
			return
		}
		if (accepted === 204) {
			entry.failures = 0
			entry.when = Date.now() + REFRESH_INTERVAL
			return
		}
		entry.failures += 1
		entry.when = Date.now() + Math.min(60_000, 1_000 * 2 ** Math.min(entry.failures - 1, 6))
	}
}
