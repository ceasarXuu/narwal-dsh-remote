// Watch companion channel (Issue #35 Stage 3):
// - Provisions/rotates/revokes a scoped Watch companion sub-identity on Relay:
//   PUT / DELETE /v3/routes/{parentRouteId}/watch-companion (desktop Bearer).
// - Runs a dedicated Noise_KK_25519_ChaChaPoly_SHA256 responder WebSocket on
//   GET /v3/ws/host with X-Narwal-Route-Id: <companionRouteId>, started ONLY
//   while a Watch companion is provisioned and strictly isolated from the phone WS.
// - Enforces least-privilege RPC dispatch: ONLY watch/snapshot, watch/messages,
//   and watch/reply are permitted; every other method returns forbidden_scope.
import { createHash, randomBytes } from 'node:crypto'

import { QuickReplyHandler } from './quick-reply.js'
import { canonicalOrigin, isPairId, isToken } from './relay-access-schema.js'
import { relaySocketUrl } from './relay-dialer.js'
import { readSessionSummaries } from './session-summaries.js'
import { projectTranscriptPage } from './session-transcript.js'

export const WATCH_COMPANION_METHODS = new Set(['watchCompanion', 'revokeWatchCompanion'])
export const WATCH_ALLOWED_ACTIONS = new Set(['watch/snapshot', 'watch/messages', 'watch/reply'])
export const WATCH_ALLOWED_SCOPES = Object.freeze(['read', 'reply'])
export const WATCH_PROLOGUE_PREFIX = 'narwal-watch-v1:'

const HEX_32 = /^[0-9a-f]{32}$/
const HEX_64 = /^[0-9a-f]{64}$/
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const MAX_NOISE_CIPHERTEXT = 65_535
const MAX_WATCH_PLAINTEXT = 48 * 1024
const HANDSHAKE_MSG_BYTES = 48
const HANDSHAKE_TIMEOUT_MS = 5_000
const HTTP_TIMEOUT_MS = 10_000
const BASE_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
const MAX_SNAPSHOT_SESSIONS = 12
const MAX_PENDING_QUESTIONS = 10
const MAX_MESSAGE_LIMIT = 20
const DEFAULT_MESSAGE_LIMIT = 12
const MAX_TITLE_CHARS = 120
const MAX_MESSAGE_TEXT_CHARS = 800
const MAX_SESSION_ID_LEN = 512

const watchErr = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })
const clampInt = (v, min, max, fallback) => (Number.isSafeInteger(v) ? Math.min(max, Math.max(min, v)) : fallback)
const isValidSessionId = v => typeof v === 'string' && v.length > 0 && v.length <= MAX_SESSION_ID_LEN && !CONTROL_CHAR_RE.test(v)
const clipText = (v, max) => {
	if (typeof v !== 'string') return ''
	const chars = Array.from(v)
	return chars.length <= max ? v : `${chars.slice(0, max - 1).join('')}…`
}

/** Exact Relay digest: SHA256(UTF8("narwal-relay/access/v1/<role>\0") || raw32). */
export function watchAccessDigestHex(role, secretHex) {
	if (role !== 'watch_companion' && role !== 'resume') throw new TypeError(`Unsupported watch access role: ${role}`)
	if (typeof secretHex !== 'string' || !HEX_64.test(secretHex)) throw new TypeError(`Invalid ${role} secret`)
	return createHash('sha256')
		.update(`narwal-relay/access/v1/${role}\0`, 'utf8')
		.update(Buffer.from(secretHex, 'hex'))
		.digest('hex')
}

export function watchCompanionPrologue(companionRouteId) {
	if (typeof companionRouteId !== 'string' || !HEX_32.test(companionRouteId)) throw new TypeError('Invalid companionRouteId')
	return `${WATCH_PROLOGUE_PREFIX}${companionRouteId}`
}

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
	return content.map(b => (typeof b === 'string' ? b : b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
}

function normalizeMessages(page, maxItems) {
	let projected = page
	if (Array.isArray(page?.records)) {
		try { projected = projectTranscriptPage(page, { mode: 'summary' }) } catch { projected = page }
	}
	const records = Array.isArray(projected?.records) ? projected.records : []
	const messages = []
	for (const record of records) {
		const ev = record?.event ?? record
		const type = ev?.type
		const role = type === 'user/message' || ev?.role === 'user' ? 'user'
			: type === 'assistant/message' || ev?.role === 'assistant' ? 'assistant'
				: type === 'turn/text' || type === 'message' ? (ev?.data?.role === 'user' ? 'user' : 'assistant') : null
		const text = role ? extractText(ev?.data?.message?.content ?? ev?.data?.content ?? ev?.data?.text ?? ev?.content ?? ev?.text) : ''
		if (!role || !text) continue
		const seq = Number.isSafeInteger(ev?.seq) ? ev.seq : undefined
		const msgId = typeof ev?.data?.message?.id === 'string' ? ev.data.message.id : (typeof ev?.id === 'string' ? ev.id : undefined)
		const ts = ev?.time ?? ev?.ts ?? ev?.createdAt
		messages.push({
			id: msgId ?? (seq !== undefined ? `seq:${seq}` : `m:${messages.length}`),
			role,
			text: clipText(text, MAX_MESSAGE_TEXT_CHARS),
			...(seq !== undefined ? { seq } : {}),
			...(Number.isFinite(ts) ? { createdAt: ts } : {}),
		})
	}
	const bounded = messages.length > maxItems ? messages.slice(-maxItems) : messages
	while (bounded.length > 0 && Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_WATCH_PLAINTEXT - 2048) bounded.shift()
	return { messages: bounded, hasMore: Boolean(projected?.hasMore || messages.length > bounded.length) }
}

function collectPendingQuestions(bridge, pairId, nowMs) {
	const raw = bridge?.getWatchPendingQuestions?.(pairId)
	if (!Array.isArray(raw)) return []
	return raw.slice(0, MAX_PENDING_QUESTIONS).map(item => ({
		sessionId: isValidSessionId(item?.sessionId) ? item.sessionId : '',
		questionId: typeof item?.questionId === 'string' ? clipText(item.questionId, 256) : '',
		prompt: clipText(item?.prompt ?? item?.text ?? '', 200),
		createdAt: Number.isFinite(item?.createdAt) ? item.createdAt : nowMs,
	})).filter(item => item.sessionId && item.questionId)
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
	const action = typeof request.action === 'string' ? request.action : (typeof request.method === 'string' ? request.method : '')
	const reqId = typeof request.requestId === 'string' ? request.requestId : (typeof request.id === 'string' ? request.id : undefined)
	const reqTag = reqId ? { requestId: reqId } : {}
	if (!WATCH_ALLOWED_ACTIONS.has(action)) return { ok: false, error: 'forbidden_scope', ...(action ? { action } : {}), ...reqTag }
	const scopeSet = new Set(Array.isArray(scopes) ? scopes : [])
	if (!scopeSet.has(action === 'watch/reply' ? 'reply' : 'read')) return { ok: false, error: 'forbidden_scope', action, ...reqTag }
	if (!stillPaired() || bridge?.stopping || bridge?.hostIncompatible === true) return { action, ok: false, error: 'watch_unavailable', ...reqTag }

	if (action === 'watch/snapshot') {
		if (typeof bridge?.deps?.invoke !== 'function') return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		const { peer, dispose } = acquirePeer(bridge, pairId)
		if (!peer) return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		try {
			const result = await readSessionSummaries(() => bridge.deps.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, peer }), undefined, false)
			const sessions = (Array.isArray(result?.items) ? result.items : [])
				.filter(item => item && typeof item.sessionId === 'string' && !item.blank)
				.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
				.slice(0, MAX_SNAPSHOT_SESSIONS)
				.map(item => ({
					sessionId: item.sessionId,
					title: clipText(item.projections?.values?.title ?? '', MAX_TITLE_CHARS),
					running: item.running === true,
					updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
					...(item.origin ? { origin: item.origin } : {}),
					...(item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
				}))
			const pendingQuestions = collectPendingQuestions(bridge, pairId, now())
			while (sessions.length > 0 && Buffer.byteLength(JSON.stringify({ sessions, pendingQuestions }), 'utf8') > MAX_WATCH_PLAINTEXT - 2048) sessions.pop()
			return { action, ok: true, ...reqTag, snapshot: { sessions, pendingQuestions, generatedAt: now() } }
		} catch {
			return { action, ok: false, error: 'watch_snapshot_failed', ...reqTag }
		} finally { dispose?.() }
	}

	if (action === 'watch/messages') {
		const { sessionId } = request
		if (!isValidSessionId(sessionId)) return { action, ok: false, error: 'invalid_session_id', ...reqTag }
		if (typeof bridge?.deps?.invoke !== 'function') return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		const limit = clampInt(request.limit, 1, MAX_MESSAGE_LIMIT, DEFAULT_MESSAGE_LIMIT)
		const { peer, dispose } = acquirePeer(bridge, pairId)
		if (!peer) return { action, ok: false, error: 'watch_unavailable', ...reqTag }
		try {
			const page = await bridge.deps.invoke({ namespace: 'session', method: 'page', args: { request: { sessionId, limit } }, peer })
			const { messages, hasMore } = normalizeMessages(page, limit)
			return { action, ok: true, sessionId, messages, hasMore, ...reqTag }
		} catch {
			return { action, ok: false, error: 'watch_messages_failed', ...reqTag }
		} finally { dispose?.() }
	}

	const replyId = typeof request.replyId === 'string' && request.replyId.trim() ? request.replyId : reqId
	const replyPayload = request.kind === 'prompt'
		? { type: 'quickReply', replyId, kind: 'prompt', sessionId: request.sessionId, text: request.text }
		: request.kind === 'question'
			? { type: 'quickReply', replyId, kind: 'question', sessionId: request.sessionId, questionId: request.questionId, answers: request.answers }
			: { type: 'quickReply', replyId, kind: request.kind }
	const handler = quickReplyHandler ?? new QuickReplyHandler(bridge, { now })
	try {
		const res = await handler.handle({ payload: replyPayload, pairId, stillPaired, isOpen })
		return { action, ok: res.ok === true, requestId: reqId ?? res.replyId, replyId: res.replyId }
	} catch (error) {
		return { action, ok: false, requestId: reqId ?? replyId, error: typeof error?.code === 'string' ? error.code : 'narwal/quick-reply-failed' }
	}
}

export class WatchCompanionManager {
	constructor(bridge, options = {}) {
		this.bridge = bridge
		this.relayV2Override = options.relayV2 ?? null
		this.noiseOverride = options.noise ?? null
		this.fetchImpl = options.fetch ?? globalThis.fetch
		this.wsFactory = options.wsFactory ?? null
		this.now = options.now ?? Date.now
		this.schedule = options.schedule ?? setTimeout
		this.cancel = options.cancel ?? clearTimeout
		this.originOptions = { allowLoopbackPlaintext: options.allowLoopbackPlaintext !== false }
		this.quickReplyHandler = options.quickReplyHandler ?? new QuickReplyHandler(bridge, { now: this.now })
		this.entries = new Map()
		this.queues = new Map()
		this.closed = false
	}

	#relayV2() { return this.relayV2Override ?? this.bridge?.relayV2 ?? null }
	#noise() { return this.noiseOverride ?? this.#relayV2()?.noise ?? null }
	#log(msg, ...args) { try { this.bridge?.log?.warn?.(msg, ...args) } catch { /* nop */ } }

	#serialize(pairId, task) {
		const next = (this.queues.get(pairId) ?? Promise.resolve()).then(task, task)
		const tail = next.catch(() => {})
		this.queues.set(pairId, tail)
		void tail.finally(() => { if (this.queues.get(pairId) === tail) this.queues.delete(pairId) })
		return next
	}

	#resolveParentRoute(pairId) {
		const relayV2 = this.#relayV2()
		if (!relayV2 || relayV2.closed) throw watchErr('narwal/watch-companion-unavailable', 'Relay is unavailable.')
		if (!isPairId(pairId)) throw watchErr('narwal/watch-companion-invalid-pairing', 'Pairing ID is invalid.')
		const access = relayV2.access?.verify?.()
		const selected = access?.devices?.[pairId]?.selectedRoute
		if (selected?.kind !== 'access' || !selected.routeId) throw watchErr('narwal/watch-companion-no-route', 'No active Relay route for this pairing.')
		const route = access.accessRoutes?.[selected.routeId]
		if (!route || route.routeId !== selected.routeId || route.origin !== selected.origin || route.remoteState !== 'active') {
			throw watchErr('narwal/watch-companion-route-inactive', 'Relay route is not active.')
		}
		if (!Number.isSafeInteger(route.expiresAt) || route.expiresAt <= this.now()) {
			throw watchErr('narwal/watch-companion-route-expired', 'Relay route has expired.')
		}
		const account = access.accountsByOrigin?.[route.origin]
		if (!account || account.ownerId !== route.ownerId || account.relayDesktopId !== route.relayDesktopId || !isToken(account.desktopToken ?? '')) {
			throw watchErr('narwal/watch-companion-unavailable', 'Desktop Relay credential is unavailable.')
		}
		return { origin: canonicalOrigin(route.origin, this.originOptions), parentRouteId: route.routeId, desktopToken: account.desktopToken, expiresAt: route.expiresAt }
	}

	async #callRelay({ origin, path, method, desktopToken, body }) {
		if (typeof this.fetchImpl !== 'function') throw watchErr('narwal/watch-companion-unavailable', 'HTTP client unavailable.')
		const base = canonicalOrigin(origin, this.originOptions)
		const controller = typeof AbortController === 'function' ? new AbortController() : null
		const timer = controller ? setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS) : null
		timer?.unref?.()
		try {
			const response = await this.fetchImpl(`${base}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${desktopToken}`,
					accept: 'application/json',
					...(body === undefined ? {} : { 'content-type': 'application/json' }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				redirect: 'error',
				...(controller ? { signal: controller.signal } : {}),
			})
			const text = await response.text().catch(() => '')
			let payload = null
			try { payload = text ? JSON.parse(text) : null } catch { payload = null }
			if (!response.ok) {
				const relayCode = typeof payload?.code === 'string' ? payload.code : (typeof payload?.error === 'string' ? payload.error : 'relay_rejected')
				throw watchErr('narwal/watch-companion-relay-error', `Relay rejected companion request (${response.status}).`, { status: response.status, relayCode })
			}
			return payload
		} finally { if (timer) clearTimeout(timer) }
	}

	#bundleOf(e) {
		return {
			version: 1,
			entry: {
				pairingId: e.pairId, parentRouteId: e.parentRouteId, companionRouteId: e.companionRouteId,
				relayOrigin: e.origin, watchToken: e.watchToken, resumeToken: e.resumeToken,
				watchPrivateKey: e.watchPrivateKey, desktopPublicKey: e.desktopPublicKey,
				prologue: e.prologue, scopes: [...e.scopes], expiresAt: e.expiresAt,
			},
		}
	}

	async provision(pairId, args = {}) {
		return this.#serialize(pairId, async () => {
			if (this.closed) throw watchErr('narwal/watch-companion-unavailable', 'Watch companion manager is stopped.')
			const parent = this.#resolveParentRoute(pairId)
			const noise = this.#noise()
			const identity = this.#relayV2()?.pairings?.identity
			if (!noise || typeof noise.generateKeypair !== 'function' || !HEX_64.test(identity?.privateKey ?? '') || !HEX_64.test(identity?.publicKey ?? '')) {
				throw watchErr('narwal/watch-companion-noise-unavailable', 'Noise runtime is unavailable.')
			}
			const scopes = normalizeWatchScopes(args?.scopes)
			const existing = this.entries.get(pairId)
			const sameScopes = existing && existing.scopes.length === scopes.length && existing.scopes.every((s, i) => s === scopes[i])
			if (args?.rotate !== true && existing && !existing.stopped && existing.parentRouteId === parent.parentRouteId &&
				existing.origin === parent.origin && existing.desktopPublicKey === identity.publicKey &&
				existing.expiresAt > this.now() && sameScopes) {
				if (!existing.socket && !existing.timer) this.#dial(existing)
				return this.#bundleOf(existing)
			}
			let companionRouteId = randomBytes(16).toString('hex')
			while (companionRouteId === parent.parentRouteId) companionRouteId = randomBytes(16).toString('hex')
			const watchToken = randomBytes(32).toString('hex')
			const resumeToken = randomBytes(32).toString('hex')
			const watchDigest = watchAccessDigestHex('watch_companion', watchToken)
			const resumeDigest = watchAccessDigestHex('resume', resumeToken)
			const watchKeypair = noise.generateKeypair()
			const prologue = watchCompanionPrologue(companionRouteId)
			await this.#callRelay({
				origin: parent.origin,
				path: `/v3/routes/${parent.parentRouteId}/watch-companion`,
				method: 'PUT',
				desktopToken: parent.desktopToken,
				body: { companionRouteId, watchDigest, resumeDigest, scopes },
			})
			this.stopCompanionSocket(pairId)
			const entry = {
				pairId, origin: parent.origin, parentRouteId: parent.parentRouteId, desktopToken: parent.desktopToken,
				companionRouteId, watchToken, resumeToken, watchPrivateKey: watchKeypair.privateKey,
				watchPublicKey: watchKeypair.publicKey, desktopPrivateKey: identity.privateKey,
				desktopPublicKey: identity.publicKey, prologue, scopes, expiresAt: parent.expiresAt,
				attempts: 0, socket: null, timer: null, noiseSession: null, stopped: false, terminal: false,
			}
			this.entries.set(pairId, entry)
			this.#dial(entry)
			return this.#bundleOf(entry)
		})
	}

	async revoke(pairId, { skipRemote = false } = {}) {
		return this.#serialize(pairId, async () => {
			const existing = this.entries.get(pairId)
			this.stopCompanionSocket(pairId)
			let remoteRevoked = false
			if (!skipRemote) {
				let target = existing ? { origin: existing.origin, parentRouteId: existing.parentRouteId, desktopToken: existing.desktopToken } : null
				if (!target) { try { target = this.#resolveParentRoute(pairId) } catch { target = null } }
				if (target) {
					try {
						await this.#callRelay({ origin: target.origin, path: `/v3/routes/${target.parentRouteId}/watch-companion`, method: 'DELETE', desktopToken: target.desktopToken })
						remoteRevoked = true
					} catch (error) {
						if (error?.status === 404) remoteRevoked = true
						else throw error
					}
				}
			}
			return { ok: true, revoked: true, remoteRevoked }
		})
	}

	#closeNoise(entry) {
		if (!entry.noiseSession) return
		const session = entry.noiseSession
		entry.noiseSession = null
		try { this.#noise()?.close?.(session) } catch { /* idempotent */ }
	}

	#scheduleRetry(entry) {
		if (this.closed || entry.stopped || entry.terminal || entry.timer || this.entries.get(entry.pairId) !== entry) return
		if (entry.expiresAt <= this.now()) { entry.terminal = true; return }
		const ceiling = Math.min(BASE_BACKOFF_MS * 2 ** Math.min(entry.attempts++, 5), MAX_BACKOFF_MS)
		const handle = this.schedule(() => { entry.timer = null; this.#dial(entry) }, Math.max(25, Math.floor(ceiling * (0.5 + Math.random() * 0.5))))
		handle?.unref?.()
		entry.timer = handle
	}

	#dial(entry) {
		if (this.closed || entry.stopped || entry.terminal || this.entries.get(entry.pairId) !== entry) return
		if (entry.expiresAt <= this.now()) { entry.terminal = true; return }
		const url = relaySocketUrl(entry.origin, '/v3/ws/host')
		const headers = { authorization: `Bearer ${entry.desktopToken}`, 'x-narwal-route-id': entry.companionRouteId }
		let socket
		try {
			socket = this.wsFactory
				? this.wsFactory(url, { headers })
				: new this.bridge.deps.WS(url, { headers, maxPayload: MAX_NOISE_CIPHERTEXT, perMessageDeflate: false, handshakeTimeout: HANDSHAKE_TIMEOUT_MS })
		} catch { this.#scheduleRetry(entry); return }
		entry.socket = socket
		let chain = Promise.resolve()
		socket.on?.('error', () => { /* close schedules retry */ })
		socket.on?.('unexpected-response', (_req, res) => {
			if ([401, 403, 404, 410].includes(res?.statusCode)) entry.terminal = true
			res?.resume?.()
			socket.terminate?.()
		})
		socket.on?.('open', () => { entry.attempts = 0 })
		socket.on?.('message', data => {
			if (entry.stopped || entry.socket !== socket) return
			const raw = Buffer.isBuffer(data) ? data : Buffer.from(data)
			chain = chain.then(() => this.#handleFrame(entry, socket, raw)).catch(err => {
				this.#log('watch companion frame failed: %s', err?.message ?? String(err))
				this.#closeNoise(entry)
			})
		})
		socket.once?.('close', code => {
			if (entry.socket !== socket) return
			entry.socket = null
			this.#closeNoise(entry)
			if (code === 4003 || code === 4005) entry.terminal = true
			this.#scheduleRetry(entry)
		})
	}

	#acceptHandshake(entry, socket, raw) {
		const noise = this.#noise()
		if (!noise) throw new Error('Noise runtime unavailable')
		this.#closeNoise(entry)
		const session = noise.createSession({
			pattern: 'session', initiator: false, privateKey: entry.desktopPrivateKey,
			remotePublicKey: entry.watchPublicKey, prologue: entry.prologue,
		})
		try {
			noise.handshakeRead(session, raw.toString('base64'))
			const msg2B64 = noise.handshakeWrite(session)
			if (!noise.isHandshakeFinished(session)) throw new Error('Noise_KK handshake incomplete')
			entry.noiseSession = session
			socket.send(Buffer.from(msg2B64, 'base64'), { binary: true })
		} catch (error) {
			try { noise.close?.(session) } catch { /* idempotent */ }
			throw error
		}
	}

	async #handleFrame(entry, socket, raw) {
		const noise = this.#noise()
		if (!noise || !raw.length || raw.length > MAX_NOISE_CIPHERTEXT) return
		const isTransport = entry.noiseSession && noise.isHandshakeFinished(entry.noiseSession)
		if (!isTransport) {
			if (raw.length === HANDSHAKE_MSG_BYTES) this.#acceptHandshake(entry, socket, raw)
			return
		}
		let plaintext
		try {
			plaintext = Buffer.from(noise.decrypt(entry.noiseSession, raw.toString('base64')), 'base64')
		} catch {
			// Fail-closed: destroy nonce state; allow a fresh authenticated Noise_KK msg1 on Watch reconnect.
			this.#closeNoise(entry)
			if (raw.length === HANDSHAKE_MSG_BYTES) this.#acceptHandshake(entry, socket, raw)
			return
		}
		let request
		try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) } catch { return }
		const response = await handleWatchAction({
			bridge: this.bridge, quickReplyHandler: this.quickReplyHandler, pairId: entry.pairId, scopes: entry.scopes, request, now: this.now,
			stillPaired: () => !this.closed && !entry.stopped && Boolean(this.#relayV2()?.pairings?.paired?.(entry.pairId)),
			isOpen: () => !entry.stopped && entry.socket === socket && socket.readyState === 1,
		})
		if (entry.stopped || entry.socket !== socket || !entry.noiseSession || socket.readyState !== 1) return
		let encoded = Buffer.from(JSON.stringify(response), 'utf8')
		if (encoded.length > MAX_WATCH_PLAINTEXT) {
			encoded = Buffer.from(JSON.stringify({
				action: response.action, ok: false, error: 'watch_response_too_large',
				...(response.requestId ? { requestId: response.requestId } : {}),
			}), 'utf8')
		}
		socket.send(Buffer.from(noise.encrypt(entry.noiseSession, encoded.toString('base64')), 'base64'), { binary: true })
	}

	stopCompanionSocket(pairId) {
		const entry = this.entries.get(pairId)
		if (!entry) return
		this.entries.delete(pairId)
		entry.stopped = true
		entry.terminal = true
		if (entry.timer !== null) { this.cancel(entry.timer); entry.timer = null }
		this.#closeNoise(entry)
		const { socket } = entry
		entry.socket = null
		try { socket?.terminate?.() } catch { /* idempotent */ }
	}

	stopAll() {
		this.closed = true
		for (const pairId of [...this.entries.keys()]) this.stopCompanionSocket(pairId)
	}
}
