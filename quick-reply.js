// 已认证 v2 候选连接上的单发快捷回复协议（#29 Watch / 通知快捷回复）。
//
// 约束来源：v2 激活会接管该配对的前台业务通道（`relay-v2.js` 在收
// `activate` 时 `attach(..., false)` 并 terminate 旧 adapter）。因此 Watch 或
// 后台快捷回复不能用 activate。这里给「已认证、尚未激活的 session 候选」一条
// 单发单收的控制通道：
//
//   客户端 -> { type: 'quickReply', replyId, kind: 'prompt', sessionId, text }
//          -> { type: 'quickReply', replyId, kind: 'question', sessionId, questionId, answers }
//   桌面   -> { type: 'quickReplyResult', ok: true,  replyId }
//          -> { type: 'quickReplyResult', ok: false, replyId?, error: { code, message } }
//
// 只在控制阶段（Noise 握手完成、尚未 activate）受理，回帧后立即关闭 socket，
// 不更新 `highest` 代际，也不碰 `active` 前台连接。
import { answerUserQuestion } from './user-questions.js?event-result-args'

export const QUICK_REPLY_TYPE = 'quickReply'
export const QUICK_REPLY_RESULT_TYPE = 'quickReplyResult'
export const QUICK_REPLY_TIMEOUT_MS = 12_000
export const QUICK_REPLY_MAX_TEXT_LENGTH = 4_000
export const QUICK_REPLY_MAX_ID_LENGTH = 128
export const QUICK_REPLY_MAX_SESSION_ID_LENGTH = 512
export const QUICK_REPLY_MAX_QUESTION_ID_LENGTH = 256
export const QUICK_REPLY_MAX_ANSWERS = 32
export const QUICK_REPLY_MAX_SELECTED = 32
export const QUICK_REPLY_MAX_OPTION_LENGTH = 256
/** Encrypted Noise control frame ceiling for quickReply (4000 CJK chars ~12KB UTF-8 + JSON/AEAD). */
export const QUICK_REPLY_MAX_FRAME_BYTES = 20_480
export const QUICK_REPLY_DEDUPE_TTL_MS = 5 * 60 * 1000
export const QUICK_REPLY_DEDUPE_MAX_ENTRIES = 128

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const TEXT_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/
const MAX_REPLY_TEXT = 72

const PROMPT_KEYS = new Set(['type', 'replyId', 'kind', 'sessionId', 'text'])
const QUESTION_KEYS = new Set(['type', 'replyId', 'kind', 'sessionId', 'questionId', 'answers'])
const ANSWER_KEYS = new Set(['id', 'selected', 'custom'])

/**
 * 已公布的错误码白名单 + 固定短消息。
 * 绝不透传内部 error.message、堆栈或路径。
 */
const ERROR_MESSAGES = new Map([
	['gateway/bad-request', 'Invalid quick reply request'],
	['narwal/quick-reply-unsupported', 'Quick reply is not available'],
	['narwal/quick-reply-timeout', 'Quick reply timed out'],
	['narwal/quick-reply-failed', 'Quick reply failed'],
	['narwal/question-not-found', 'Question is no longer pending'],
	['narwal/question-answer-invalid', 'Answer does not match the question'],
])
const FALLBACK_CODE = 'narwal/quick-reply-failed'

const badRequest = () => Object.assign(new Error('Invalid quick reply request'), { code: 'gateway/bad-request' })
const unsupported = () => Object.assign(new Error('Quick reply is not available'), { code: 'narwal/quick-reply-unsupported' })
const questionNotFound = () => Object.assign(new Error('Question is no longer pending'), { code: 'narwal/question-not-found' })
export const quickReplyTimeout = () => Object.assign(new Error('Quick reply timed out'), { code: 'narwal/quick-reply-timeout' })

/**
 * 快捷回复能力对「已认证 + session 模式 + 直连或中继」的候选公布。
 */
export function quickReplyCapability(mode, transport) {
	return mode === 'session' && (transport === 'wifi' || transport === 'relay')
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(obj, allowed) {
	const keys = Object.keys(obj)
	return keys.every(key => allowed.has(key))
}

function normalizeId(value, maxLen) {
	if (typeof value !== 'string') throw badRequest()
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) throw badRequest()
	return trimmed
}

function safeReplyId(value) {
	if (typeof value !== 'string') return undefined
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > QUICK_REPLY_MAX_ID_LENGTH || CONTROL_CHAR_RE.test(trimmed)) return undefined
	return trimmed
}

function normalizePromptText(value) {
	if (typeof value !== 'string') throw badRequest()
	if (value.length > QUICK_REPLY_MAX_TEXT_LENGTH || TEXT_CONTROL_CHAR_RE.test(value)) throw badRequest()
	const trimmed = value.trim()
	if (!trimmed) throw badRequest()
	return trimmed
}

function normalizeAnswers(raw) {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > QUICK_REPLY_MAX_ANSWERS) throw badRequest()
	const seenIds = new Set()
	return raw.map(item => {
		if (!isPlainObject(item) || !hasOnlyKeys(item, ANSWER_KEYS)) throw badRequest()
		const id = normalizeId(item.id, QUICK_REPLY_MAX_ID_LENGTH)
		if (seenIds.has(id)) throw badRequest()
		seenIds.add(id)
		if (!Array.isArray(item.selected) || item.selected.length > QUICK_REPLY_MAX_SELECTED) throw badRequest()
		const seenSelected = new Set()
		const selected = item.selected.map(label => {
			if (typeof label !== 'string' || label.length === 0 || label.length > QUICK_REPLY_MAX_OPTION_LENGTH || CONTROL_CHAR_RE.test(label)) {
				throw badRequest()
			}
			if (seenSelected.has(label)) throw badRequest()
			seenSelected.add(label)
			return label
		})
		const out = { id, selected }
		if (item.custom !== undefined) {
			if (typeof item.custom !== 'string' || item.custom.length > QUICK_REPLY_MAX_TEXT_LENGTH || TEXT_CONTROL_CHAR_RE.test(item.custom)) {
				throw badRequest()
			}
			if (item.custom.trim() === '') throw badRequest()
			out.custom = item.custom
		}
		return out
	})
}

export function validateQuickReply(payload) {
	if (!isPlainObject(payload)) throw badRequest()
	const replyId = normalizeId(payload.replyId, QUICK_REPLY_MAX_ID_LENGTH)
	const sessionId = normalizeId(payload.sessionId, QUICK_REPLY_MAX_SESSION_ID_LENGTH)
	const kind = payload.kind
	if (kind === 'prompt') {
		if (!hasOnlyKeys(payload, PROMPT_KEYS)) throw badRequest()
		const text = normalizePromptText(payload.text)
		return { replyId, kind, sessionId, text }
	}
	if (kind === 'question') {
		if (!hasOnlyKeys(payload, QUESTION_KEYS)) throw badRequest()
		const questionId = normalizeId(payload.questionId, QUICK_REPLY_MAX_QUESTION_ID_LENGTH)
		const answers = normalizeAnswers(payload.answers)
		return { replyId, kind, sessionId, questionId, answers }
	}
	throw badRequest()
}

export function quickReplyError(error, replyId) {
	const code = typeof error?.code === 'string' && ERROR_MESSAGES.has(error.code) ? error.code : FALLBACK_CODE
	const message = ERROR_MESSAGES.get(code).slice(0, MAX_REPLY_TEXT)
	const normalizedId = safeReplyId(replyId)
	return {
		type: QUICK_REPLY_RESULT_TYPE,
		ok: false,
		...(normalizedId !== undefined ? { replyId: normalizedId } : {}),
		error: { code, message },
	}
}

function findMatchingDevices(bridge, pairId) {
	const devices = bridge?.devices
	if (!devices || typeof devices.values !== 'function') return []
	const matches = []
	for (const device of devices.values()) {
		if (!device || device.disposed) continue
		if (pairId && device.tokenId !== pairId) continue
		matches.push(device)
	}
	return matches
}

function acquirePeer(bridge, pairId) {
	for (const device of findMatchingDevices(bridge, pairId)) {
		if (device.peer) return { peer: device.peer, dispose: null }
	}
	if (typeof bridge?.deps?.createPeer !== 'function') return { peer: null, dispose: null }
	let created = null
	try {
		created = bridge.deps.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' }) ?? null
	} catch {
		created = null
	}
	if (!created) return { peer: null, dispose: null }
	return {
		peer: created,
		dispose: () => {
			try { created.dispose?.() } catch { /* idempotent */ }
		},
	}
}

/**
 * 单发快捷回复处理器：
 * - 严格校验负载与配对状态；
 * - 有界 `replyId` 去重缓存（5 分钟 TTL，最多 128 条，按 pairId 隔离）防止重试双发；
 * - `kind === 'prompt'` 走 `session/prompt`；
 * - `kind === 'question'` 优先走已连接设备的 `answerUserQuestion`，否则回退宿主 `userQuestions/answer`。
 */
export class QuickReplyHandler {
	constructor(bridge, options = {}) {
		this.bridge = bridge
		this.now = options.now ?? (() => Date.now())
		this.dedupeTtlMs = Number.isFinite(options.dedupeTtlMs) && options.dedupeTtlMs > 0
			? options.dedupeTtlMs
			: QUICK_REPLY_DEDUPE_TTL_MS
		this.dedupeMaxEntries = Number.isInteger(options.dedupeMaxEntries) && options.dedupeMaxEntries > 0
			? options.dedupeMaxEntries
			: QUICK_REPLY_DEDUPE_MAX_ENTRIES
		this.cache = new Map()
	}

	prune(nowMs) {
		for (const [key, entry] of this.cache) {
			if (entry.expiresAt <= nowMs && !entry.inFlight) {
				this.cache.delete(key)
			}
		}
	}

	reserveKey(key, nowMs) {
		this.prune(nowMs)
		while (this.cache.size >= this.dedupeMaxEntries) {
			let evicted = false
			for (const [oldestKey, oldestEntry] of this.cache) {
				if (!oldestEntry.inFlight) {
					this.cache.delete(oldestKey)
					evicted = true
					break
				}
			}
			if (!evicted) {
				const oldestKey = this.cache.keys().next().value
				if (oldestKey === undefined) break
				this.cache.delete(oldestKey)
			}
		}
		this.cache.set(key, { expiresAt: nowMs + this.dedupeTtlMs, inFlight: true, result: null, promise: null })
	}

	async execute(req, pairId) {
		if (req.kind === 'prompt') {
			if (typeof this.bridge?.deps?.invoke !== 'function') throw unsupported()
			const { peer, dispose } = acquirePeer(this.bridge, pairId)
			if (!peer) throw unsupported()
			try {
				await this.bridge.deps.invoke({
					namespace: 'session',
					method: 'prompt',
					args: {
						request: {
							requestId: req.replyId,
							sessionId: req.sessionId,
							mode: 'queue',
							content: [{ type: 'text', text: req.text }],
						},
					},
					peer,
				})
				return { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: req.replyId }
			} finally {
				dispose?.()
			}
		}

		// kind === 'question'
		const answer = { answers: req.answers }
		const liveDevices = findMatchingDevices(this.bridge, pairId).filter(device => device.userQuestions?.answer)
		for (const device of liveDevices) {
			const answered = await answerUserQuestion(device, { eventId: req.questionId, answer })
			if (answered === true) {
				return { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: req.replyId }
			}
		}
		if (typeof this.bridge?.deps?.invoke !== 'function') {
			throw liveDevices.length > 0 ? questionNotFound() : unsupported()
		}
		const { peer, dispose } = acquirePeer(this.bridge, pairId)
		if (!peer) {
			throw liveDevices.length > 0 ? questionNotFound() : unsupported()
		}
		try {
			const answered = await this.bridge.deps.invoke({
				namespace: 'userQuestions',
				method: 'answer',
				args: {
					agentId: req.sessionId,
					callId: req.questionId,
					answer,
				},
				peer,
			})
			if (answered === false) throw questionNotFound()
			return { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: req.replyId }
		} finally {
			dispose?.()
		}
	}

	async handle({ payload, pairId = '', stillPaired = () => true, isOpen = () => true }) {
		const req = validateQuickReply(payload)
		if (!stillPaired() || this.bridge?.stopping || this.bridge?.hostIncompatible === true) {
			throw unsupported()
		}
		const key = `${pairId}\0${req.replyId}`
		const nowMs = this.now()
		const existing = this.cache.get(key)
		if (existing && (existing.inFlight || existing.expiresAt > nowMs)) {
			if (existing.result) {
				if (!stillPaired() || !isOpen()) throw unsupported()
				return existing.result
			}
			const result = await existing.promise
			if (!stillPaired() || !isOpen()) throw unsupported()
			return result
		}

		this.reserveKey(key, nowMs)
		const entry = this.cache.get(key)
		const promise = this.execute(req, pairId).then(result => {
			entry.inFlight = false
			entry.result = result
			entry.promise = null
			entry.expiresAt = this.now() + this.dedupeTtlMs
			return result
		}, error => {
			this.cache.delete(key)
			throw error
		})
		entry.promise = promise

		const result = await promise
		if (!stillPaired() || !isOpen()) throw unsupported()
		return result
	}
}
