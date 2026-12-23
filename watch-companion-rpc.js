// Least-privilege Watch RPC dispatch (Issue #35 Stage 3).
// Matches NarwalWatchApp.swift (Snapshot, WatchMessage, applyRelayMessages, sendReply)
// and DSH session/page address schema ({ kind: 'session', sessionId } / subagent).
import { invokeSessionPageCompat } from './dsh-compat.js'
import { QuickReplyHandler } from './quick-reply.js'
import { projectTranscriptPage } from './session-transcript.js'

export const WATCH_ALLOWED_ACTIONS = new Set(['watch/snapshot', 'watch/messages', 'watch/reply'])
export const WATCH_ALLOWED_SCOPES = Object.freeze(['read', 'reply'])

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const MAX_WATCH_PLAINTEXT = 48 * 1024
const MAX_SNAPSHOT_SESSIONS = 12
const MAX_PENDING_QUESTIONS = 10
const MAX_MESSAGE_LIMIT = 20
const DEFAULT_MESSAGE_LIMIT = 12
const MAX_TITLE_CHARS = 120
const MAX_MESSAGE_TEXT_CHARS = 800
const MAX_LAST_REPLY_CHARS = 240
const MAX_SESSION_ID_LEN = 512

const watchErr = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })
const clampInt = (v, min, max, fallback) => (Number.isSafeInteger(v) ? Math.min(max, Math.max(min, v)) : fallback)
const isValidSessionId = v => typeof v === 'string' && v.length > 0 && v.length <= MAX_SESSION_ID_LEN && !CONTROL_CHAR_RE.test(v)
const clipText = (v, max) => {
	if (typeof v !== 'string') return ''
	const chars = Array.from(v)
	return chars.length <= max ? v : `${chars.slice(0, max - 1).join('')}…`
}

export const watchScopeForPair = pairId => `desktop:${pairId}`

export function normalizeWatchScopes(raw) {
	if (raw === undefined || raw === null) return [...WATCH_ALLOWED_SCOPES]
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > WATCH_ALLOWED_SCOPES.length) {
		throw watchErr('narwal/watch-companion-invalid-scopes', 'Invalid Watch companion scopes.')
	}
	const out = []
	for (const item of raw) {
		const trimmed = typeof item === 'string' ? item.trim() : ''
		if (!WATCH_ALLOWED_SCOPES.includes(trimmed)) {
			throw watchErr('narwal/watch-companion-invalid-scopes', 'Invalid Watch companion scopes.')
		}
		if (!out.includes(trimmed)) out.push(trimmed)
	}
	return out
}

export function buildWatchSessionAddress(sessionId, parentSessionId) {
	if (isValidSessionId(parentSessionId)) {
		return { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }
	}
	return { kind: 'session', sessionId }
}

function acquirePeer(bridge, pairId) {
	for (const device of bridge?.devices?.values?.() ?? []) {
		if (device && !device.disposed && (!pairId || device.tokenId === pairId) && device.peer) {
			return { peer: device.peer, dispose: null }
		}
	}
	if (typeof bridge?.deps?.createPeer !== 'function') return { peer: null, dispose: null }
	let created = null
	try { created = bridge.deps.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' }) ?? null } catch { /* nop */ }
	return created ? { peer: created, dispose: () => { try { created.dispose?.() } catch { /* idempotent */ } } } : { peer: null, dispose: null }
}

function extractText(content) {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return content
		.map(b => (typeof b === 'string' ? b : b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
		.filter(Boolean)
		.join('\n')
}

/** Fail-closed: projection errors propagate instead of leaking raw unfiltered records. */
export function normalizeWatchMessages(page, maxItems) {
	if (!page || typeof page !== 'object' || !Array.isArray(page.records)) {
		throw new Error('Invalid transcript page')
	}
	const projected = projectTranscriptPage(page, { mode: 'summary', questionStrict: true })
	const records = Array.isArray(projected?.records) ? projected.records : []
	const messages = []
	let lastReply
	let updatedAt
	for (const record of records) {
		const ev = record?.event
		if (!ev || ev.ignorable === true || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue
		const role = ev.type === 'user/message' ? 'user' : 'assistant'
		const content = role === 'assistant'
			? ev.data?.message?.content
			: (ev.data?.message?.content ?? ev.data?.content)
		const text = extractText(content)
		if (!text) continue
		const time = Number.isFinite(ev.time) ? ev.time : (Number.isFinite(ev.ts) ? ev.ts : undefined)
		const clipped = clipText(text, MAX_MESSAGE_TEXT_CHARS)
		messages.push({
			role,
			text: clipped,
			...(time !== undefined ? { time } : {}),
		})
		if (role === 'assistant') lastReply = clipText(text, MAX_LAST_REPLY_CHARS)
		if (time !== undefined) updatedAt = Math.max(updatedAt ?? 0, time)
	}
	const bounded = messages.length > maxItems ? messages.slice(-maxItems) : messages
	while (bounded.length > 0 && Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_WATCH_PLAINTEXT - 2048) {
		bounded.shift()
	}
	return {
		messages: bounded,
		...(lastReply ? { lastReply } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		hasMore: Boolean(projected?.hasMore || messages.length > bounded.length),
	}
}

function collectSessionQuestions(item) {
	const values = item?.projections?.values
	const answered = new Set()
	for (const target of ['next-step', 'next-turn']) {
		for (const msg of values?.inbox?.[target] ?? []) {
			if (msg?.source?.kind === 'user-question-reply' && typeof msg.source.callId === 'string') {
				answered.add(msg.source.callId)
			}
		}
	}
	const sessionTitle = clipText(values?.title ?? '', MAX_TITLE_CHARS)
	const out = []
	for (const entry of values?.userQuestions?.active ?? []) {
		const callId = typeof entry?.callId === 'string' ? entry.callId : ''
		if (!callId || (entry.state !== 'open' && entry.state !== 'continued') || answered.has(callId)) continue
		for (const q of Array.isArray(entry.questions) ? entry.questions : []) {
			if (!q || typeof q.id !== 'string' || typeof q.question !== 'string' || q.intent?.kind === 'approval') continue
			const options = Array.isArray(q.options)
				? q.options.filter(o => typeof o?.label === 'string').slice(0, 8).map(o => ({
					label: clipText(o.label, 80),
					...(typeof o.description === 'string' && o.description ? { description: clipText(o.description, 120) } : {}),
				}))
				: undefined
			out.push({
				id: q.id,
				callId,
				sessionId: item.sessionId,
				...(sessionTitle ? { sessionTitle } : {}),
				prompt: clipText(q.question, 200),
				...(options?.length ? { options } : {}),
				...(q.multiSelect === true ? { multiSelect: true } : {}),
			})
		}
	}
	return out
}

async function resolveQuestionCallId(bridge, peer, sessionId, questionId) {
	if (!bridge?.deps?.invoke || !peer || !sessionId || !questionId) return null
	try {
		const list = await bridge.deps.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, peer })
		const item = (Array.isArray(list?.items) ? list.items : []).find(s => s?.sessionId === sessionId)
		if (!item) return null
		const match = collectSessionQuestions(item).find(q => q.id === questionId || q.callId === questionId)
		return match?.callId ?? null
	} catch { return null }
}

const nonEmptyTrimmed = v => (typeof v === 'string' && v.trim() ? v.trim() : '')

export function buildWatchReplyPayload(request, reqId, resolvedCallId) {
	const replyId = nonEmptyTrimmed(request.replyId) || reqId
	if (request.kind === 'prompt') {
		return { type: 'quickReply', replyId, kind: 'prompt', sessionId: request.sessionId, text: request.text }
	}
	if (request.kind === 'question') {
		const targetCallId = nonEmptyTrimmed(request.eventId) || nonEmptyTrimmed(request.callId) || nonEmptyTrimmed(resolvedCallId)
		if (!targetCallId) return null
		if (Array.isArray(request.answers)) {
			return {
				type: 'quickReply', replyId, kind: 'question',
				sessionId: request.sessionId, questionId: targetCallId, answers: request.answers,
			}
		}
		const selected = Array.isArray(request.selectedOptions) ? request.selectedOptions : []
		const trimmedText = typeof request.text === 'string' ? request.text.trim() : ''
		// Omit custom when selectedOptions is present so single-select answers pass user-questions.js validation.
		const answer = selected.length > 0
			? { id: request.questionId, selected }
			: { id: request.questionId, selected: [], ...(trimmedText ? { custom: trimmedText } : {}) }
		return {
			type: 'quickReply', replyId, kind: 'question',
			sessionId: request.sessionId, questionId: targetCallId, answers: [answer],
		}
	}
	return { type: 'quickReply', replyId, kind: request.kind }
}

function resolveLanguage(request, bridge) {
	const raw = typeof request.language === 'string' ? request.language
		: (typeof bridge?.config?.language === 'string' ? bridge.config.language : 'en')
	return raw.trim().slice(0, 16) || 'en'
}

/**
 * Least-privilege Watch RPC handler executed inside the Noise_KK companion channel.
 * Allows ONLY watch/snapshot, watch/messages, and watch/reply.
 */
export async function handleWatchAction({
	bridge, quickReplyHandler, pairId, scopes, request, now = Date.now,
	stillPaired = () => true, isOpen = () => true,
}) {
	if (!request || typeof request !== 'object' || Array.isArray(request)) return { ok: false, error: 'forbidden_scope' }
	const action = typeof request.action === 'string' ? request.action
		: (typeof request.method === 'string' ? request.method : '')
	const reqId = typeof request.requestId === 'string' ? request.requestId
		: (typeof request.id === 'string' ? request.id : undefined)
	const reqTag = reqId ? { requestId: reqId } : {}
	if (!WATCH_ALLOWED_ACTIONS.has(action)) {
		return { ok: false, error: 'forbidden_scope', ...(action ? { action } : {}), ...reqTag }
	}
	const scopeSet = new Set(Array.isArray(scopes) ? scopes : [])
	if (!scopeSet.has(action === 'watch/reply' ? 'reply' : 'read')) {
		return { ok: false, error: 'forbidden_scope', action, ...reqTag }
	}
	if (!stillPaired() || bridge?.stopping || bridge?.hostIncompatible === true) {
		return { action, ok: false, error: 'watch_unavailable', ...reqTag }
	}
	const scope = watchScopeForPair(pairId)

	if (action === 'watch/snapshot') {
		if (typeof bridge?.deps?.invoke !== 'function') return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		const { peer, dispose } = acquirePeer(bridge, pairId)
		if (!peer) return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		try {
			const list = await bridge.deps.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, peer })
			const allSessions = (Array.isArray(list?.items) ? list.items : [])
				.filter(item => item && typeof item.sessionId === 'string' && !item.blank)
				.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
			const runningCount = allSessions.filter(item => item.running === true).length
			const allQuestions = allSessions.flatMap(collectSessionQuestions)
			const waitingCount = allQuestions.length
			const recentSessions = allSessions.slice(0, MAX_SNAPSHOT_SESSIONS).map(item => ({
				sessionId: item.sessionId,
				title: clipText(item.projections?.values?.title ?? '', MAX_TITLE_CHARS),
				running: item.running === true,
				updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
				scope,
			}))
			const snapshot = {
				state: waitingCount > 0 ? 'waiting' : runningCount > 0 ? 'running' : 'idle',
				pending: waitingCount,
				runningCount,
				waitingCount,
				updatedAt: now(),
				language: resolveLanguage(request, bridge),
				questions: allQuestions.slice(0, MAX_PENDING_QUESTIONS),
				recentSessions,
				lockScreenReplyEnabled: scopeSet.has('reply'),
			}
			while (snapshot.recentSessions.length > 0 && Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_WATCH_PLAINTEXT - 2048) {
				snapshot.recentSessions.pop()
			}
			return { action, ok: true, ...reqTag, snapshot }
		} catch {
			return { action, ok: false, error: 'watch_snapshot_failed', ...reqTag }
		} finally { dispose?.() }
	}

	if (action === 'watch/messages') {
		const { sessionId, parentSessionId } = request
		if (!isValidSessionId(sessionId)) return { action, ok: false, error: 'invalid_session_id', ...reqTag }
		if (typeof bridge?.deps?.invoke !== 'function') return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		const maxMessages = clampInt(request.maxMessages ?? request.limit, 1, MAX_MESSAGE_LIMIT, DEFAULT_MESSAGE_LIMIT)
		const { peer, dispose } = acquirePeer(bridge, pairId)
		if (!peer) return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		try {
			const page = await invokeSessionPageCompat(bridge, peer, {
				request: { address: buildWatchSessionAddress(sessionId, parentSessionId), maxMessages },
			})
			const normalized = normalizeWatchMessages(page, maxMessages)
			return { action, ok: true, sessionId, scope, ...normalized, ...reqTag }
		} catch {
			return { action, ok: false, error: 'watch_messages_failed', ...reqTag }
		} finally { dispose?.() }
	}

	let resolvedCallId
	if (request.kind === 'question' && !nonEmptyTrimmed(request.eventId) && !nonEmptyTrimmed(request.callId)) {
		const { peer, dispose } = acquirePeer(bridge, pairId)
		try { resolvedCallId = await resolveQuestionCallId(bridge, peer, request.sessionId, request.questionId) } finally { dispose?.() }
		if (!nonEmptyTrimmed(resolvedCallId)) {
			return { action, ok: false, error: 'question_not_found', ...reqTag }
		}
	}
	const replyPayload = buildWatchReplyPayload(request, reqId, resolvedCallId)
	if (!replyPayload) return { action, ok: false, error: 'question_not_found', ...reqTag }
	const handler = quickReplyHandler ?? new QuickReplyHandler(bridge, { now })
	try {
		const res = await handler.handle({ payload: replyPayload, pairId, stillPaired, isOpen })
		return { action, ok: res.ok === true, requestId: reqId ?? res.replyId, replyId: res.replyId }
	} catch (error) {
		return {
			action,
			ok: false,
			requestId: reqId ?? replyPayload.replyId,
			error: typeof error?.code === 'string' ? error.code : 'narwal/quick-reply-failed',
		}
	}
}
