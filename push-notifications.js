import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { notificationPreview, notificationTitles, sendLegacyNotice } from './notification-content.js'
import { LIVE_ACTIVITY_METHODS, LiveActivities } from './live-activities.js'

const hex = (value, size) => typeof value === 'string' && value.length === size && /^[a-f0-9]+$/.test(value)
const derive = (seed, purpose) => createHmac('sha256', Buffer.from(seed, 'hex')).update(purpose).digest('hex')
const expiry = 120
const PREVIEW_DOMAIN = 'narwal/push/preview/v1'
const PREVIEW_MAX_LENGTH = 1_600
const PREVIEW_ENVELOPE_MAX_LENGTH = 3_200
const PREVIEW_SOURCE_MAX_LENGTH = 2_048
const taskKinds = new Set(['task-complete', 'agent-question', 'task-failed', 'tool-approval'])
const APPROVED_PUSH_HOSTS = new Set(['astropath.work', 'relay-us.astropath.work'])

function normalizeSinkOrigin(value) {
	if (typeof value !== 'string' || !value) return null
	try {
		const url = new URL(value)
		if (url.pathname !== '/' || url.search || url.hash) return null
		if (url.protocol === 'https:' && APPROVED_PUSH_HOSTS.has(url.hostname)) return url.origin
		if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port) return url.origin
		return null
	} catch {
		return null
	}
}

function parseSink(raw) {
	if (!raw || typeof raw !== 'object') return null
	const url = normalizeSinkOrigin(raw.url)
	if (!url || !hex(raw.binding, 32) || !hex(raw.token, 64) || !hex(raw.seal, 64)) return null
	if (raw.previewKey !== undefined && !hex(raw.previewKey, 64)) return null
	return {
		url,
		binding: raw.binding,
		token: raw.token,
		seal: raw.seal,
		...(raw.previewKey ? { previewKey: raw.previewKey } : {}),
		...(raw.watchEnabled === true ? { watchEnabled: true } : {}),
	}
}

function sealLink(key, payload) {
	const iv = randomBytes(12)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv)
	const plaintext = JSON.stringify({
		kind: payload.kind, sessionId: payload.sessionId, eventId: payload.eventId,
		...(payload.callId ? { callId: payload.callId } : {}),
	})
	return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString('base64')
}

function sealPreview(key, binding, eventKey, content) {
	const iv = randomBytes(12)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv)
	cipher.setAAD(Buffer.from(`${PREVIEW_DOMAIN}:${binding}:${eventKey}`, 'utf8'))
	return Buffer.concat([
		iv, cipher.update(JSON.stringify(content), 'utf8'), cipher.final(), cipher.getAuthTag(),
	]).toString('base64')
}

function previewContent(payload) {
	const content = notificationPreview({
		workspaceTitle: payload.workspaceTitle,
		sessionTitle: payload.sessionTitle,
		summary: payload.kind === 'task-complete' || payload.kind === 'agent-question' ? payload.preview : undefined,
		isMaid: payload.isMaid,
		senderName: payload.senderName,
		kind: payload.kind,
		sessionId: payload.sessionId,
	})
	const fields = Object.entries(content).filter(([, value]) => (typeof value === 'string' && value.length > 0) || value === true)
	return fields.length ? Object.fromEntries(fields) : undefined
}

const WATCH_ALERT_LIMITS = { title: 160, subtitle: 128, body: 512, maxUtf8Bytes: 2_048 }

function cleanWatchAlertField(value, maxChars, maxBytes) {
	if (typeof value !== 'string') return undefined
	const cleaned = value
		.replace(/[\p{Cc}\p{Cs}\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/gu, ' ')
		.replace(/\s+/gu, ' ')
		.trim()
	if (!cleaned) return undefined
	let chars = Array.from(cleaned)
	if (chars.length > maxChars) chars = [...chars.slice(0, maxChars - 1), '…']
	let out = chars.join('').trim()
	if (typeof maxBytes === 'number' && Buffer.byteLength(out, 'utf8') > maxBytes) {
		if (maxBytes <= 3) return undefined
		const budget = maxBytes - 3
		let kept = ''
		let used = 0
		for (const ch of chars) {
			const size = Buffer.byteLength(ch, 'utf8')
			if (used + size > budget) break
			kept += ch
			used += size
		}
		out = kept.trim() ? `${kept.trimEnd()}…` : undefined
	}
	return out || undefined
}

function buildWatchAlert(content) {
	if (!content) return undefined
	let title = cleanWatchAlertField(
		content.isMaid ? (content.senderName || content.sessionTitle || 'Maid') : content.sessionTitle,
		WATCH_ALERT_LIMITS.title,
		WATCH_ALERT_LIMITS.maxUtf8Bytes,
	)
	let subtitle = content.isMaid
		? undefined
		: cleanWatchAlertField(content.workspaceTitle, WATCH_ALERT_LIMITS.subtitle)
	let body = cleanWatchAlertField(content.summary, WATCH_ALERT_LIMITS.body)

	const totalBytes = () => (title ? Buffer.byteLength(title, 'utf8') : 0)
		+ (subtitle ? Buffer.byteLength(subtitle, 'utf8') : 0)
		+ (body ? Buffer.byteLength(body, 'utf8') : 0)

	if (totalBytes() > WATCH_ALERT_LIMITS.maxUtf8Bytes && subtitle) {
		subtitle = undefined
	}
	if (totalBytes() > WATCH_ALERT_LIMITS.maxUtf8Bytes && body) {
		const remaining = WATCH_ALERT_LIMITS.maxUtf8Bytes - (title ? Buffer.byteLength(title, 'utf8') : 0)
		body = cleanWatchAlertField(body, WATCH_ALERT_LIMITS.body, remaining)
	}
	if (totalBytes() > WATCH_ALERT_LIMITS.maxUtf8Bytes && title) {
		title = cleanWatchAlertField(title, WATCH_ALERT_LIMITS.title, WATCH_ALERT_LIMITS.maxUtf8Bytes)
		body = undefined
	}

	const alert = {
		...(title ? { title } : {}),
		...(subtitle ? { subtitle } : {}),
		...(body ? { body } : {}),
	}
	return Object.keys(alert).length ? alert : undefined
}

function load(file) {
	try {
		const stat = lstatSync(file)
		if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error('Unsafe push state permissions')
		const data = JSON.parse(readFileSync(file, 'utf8'))
		if (data?.format !== 2 || !Array.isArray(data.sinks) || !Array.isArray(data.events)) throw new Error('Invalid push state')
		const sinks = new Map()
		for (const entry of data.sinks) {
			if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
			const parsed = parseSink(entry[1])
			if (parsed) sinks.set(entry[0], parsed)
		}
		return { sinks, events: new Map(data.events) }
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error
		return { sinks: new Map(), events: new Map() }
	}
}

export class PushNotifications {
	constructor({ ctx, directory, pairings, log, presence }) {
		this.pairings = pairings
		this.log = log
		this.presence = typeof presence === 'function' ? presence : null
		this.file = join(directory, 'push-sinks-v2.json')
		Object.assign(this, load(this.file))
		this.activities = new Map()
		this.liveActivities = new LiveActivities(ctx, {
			binding: id => this.sinks.has(id) ? { activity: this.activities.get(id), revoked: false } : undefined,
			bindings: () => new Map([...this.sinks.keys()].map(id => [id, { activity: this.activities.get(id), revoked: false }])),
			set: (id, activity) => {
				if (activity) this.activities.set(id, activity)
				else this.activities.delete(id)
			},
			paired: id => Boolean(this.pairings().paired(id) && this.sinks.has(id)),
			provision: id => Boolean(this.sinks.get(id)),
			request: async (id, suffix, method, role, data, signal) => {
				if (role !== 'desktop') return 403
				const sink = this.sinks.get(id)
				if (!sink) return 403
				const timeout = signal
					? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
					: AbortSignal.timeout(5_000)
				return fetch(sink.url + '/v1/bindings/' + sink.binding + suffix, {
					method, redirect: 'error', signal: timeout,
					headers: { Authorization: 'Bearer ' + sink.token, 'Content-Type': 'application/json' },
					body: data === undefined ? undefined : JSON.stringify(data),
				}).then(r => r.status)
			},
		})
	}

	close() { this.liveActivities.close() }

	save(sinks = this.sinks, events = this.events) {
		const tmp = this.file + '.' + randomBytes(8).toString('hex') + '.tmp'
		try {
			writeFileSync(tmp, JSON.stringify({ format: 2, sinks: [...sinks], events: [...events] }),
				{ mode: 0o600, flag: 'wx', flush: true })
			renameSync(tmp, this.file)
		} finally {
			rmSync(tmp, { force: true })
		}
		this.sinks = sinks
		this.events = events
	}

	request(url, binding, suffix, method, token, data) {
		const timeout = AbortSignal.timeout(5_000)
		return fetch(url + '/v1/bindings/' + binding + suffix, {
			method, redirect: 'error', signal: timeout,
			headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
			body: data === undefined ? undefined : JSON.stringify(data),
		}).then(r => ({ status: r.status, watchPush: r.headers?.get?.('x-narwal-watch-push') ?? null }))
	}

	handle(device, method, args) {
		if (!device.transport || !device.peer || !this.pairings().paired(device.tokenId)) return false
		const id = device.tokenId
		if (LIVE_ACTIVITY_METHODS.has(method)) return this.liveActivities.handle(id, device.active === true, method, args)
		if (method !== 'setPushSink') return false
		if (args?.sink === null) {
			if (this.sinks.has(id)) {
				const next = new Map(this.sinks)
				next.delete(id)
				this.save(next)
			}
			return true
		}
		const sink = parseSink(args?.sink ?? args)
		if (!sink) return false
		this.save(new Map(this.sinks).set(id, sink))
		return true
	}

	publish(payload) {
		if (!payload.eventId || typeof payload.sessionId !== 'string' || payload.sessionId.length > 512
			|| !taskKinds.has(payload.kind)) return
		for (const pair of this.pairings().list()) {
			if (pair.phoneKey && this.sinks.has(pair.id)) {
				void this.deliver(pair.id, payload).catch(() => this.log.warn('Push delivery could not be submitted'))
			}
		}
	}

	async deliver(id, payload) {
		const time = Date.now()
		const sink = this.sinks.get(id)
		if (!sink || !this.pairings().paired(id)) return
		const phone = this.presence?.(id)
		const phoneForeground = phone?.foreground === true
		if (phoneForeground && phone?.focusedSessionId === payload.sessionId) return
		const watchSuppressed = phoneForeground
		const identity = JSON.stringify([payload.kind, payload.sessionId, payload.eventId])
		const eventKey = derive(sink.seal, identity)
		if (this.events.has(eventKey)) return
		const events = new Map([...this.events].filter(([, recorded]) => time - recorded < 86_400_000))
		if (events.size >= 16_384) return
		this.save(this.sinks, events.set(eventKey, time))
		if (!this.pairings().paired(id) || Date.now() >= time + expiry * 1_000) return
		const envelope = sealLink(sink.seal, payload)
		const expiresAt = Math.floor(time / 1_000) + expiry
		let preview
		let watchAlert
		if (sink.previewKey) {
			const content = previewContent(payload)
			if (content) {
				if (sink.watchEnabled === true && !watchSuppressed) {
					watchAlert = buildWatchAlert(content)
				}
				preview = sealPreview(sink.previewKey, sink.binding, eventKey, content)
				if (preview.length > PREVIEW_MAX_LENGTH
					|| preview.length + envelope.length > PREVIEW_ENVELOPE_MAX_LENGTH) {
					preview = undefined
				}
			}
		}
		const baseData = { eventKey, envelope, expiresAt, ...(preview ? { preview } : {}) }
		const data = {
			...baseData,
			...(watchSuppressed ? { watchSuppressed: true } : {}),
			...(watchAlert ? { watchAlert } : {}),
		}
		let response = await this.request(sink.url, sink.binding, '/deliveries', 'POST', sink.token, data)
		if ((response.status === 422 || response.status === 413 || response.status === 400) && (watchAlert || watchSuppressed)) {
			// Older gateways reject watchAlert/watchSuppressed or have a smaller 4 KiB body limit.
			response = await this.request(sink.url, sink.binding, '/deliveries', 'POST', sink.token, baseData)
		}
		if ((response.status === 422 || response.status === 413) && preview) {
			// Older gateways reject the preview field before admitting the delivery.
			response = await this.request(sink.url, sink.binding, '/deliveries', 'POST', sink.token, { eventKey, envelope, expiresAt })
		}
		const { status, watchPush } = response
		if (status === 410 && this.sinks.get(id)?.binding === sink.binding) {
			const next = new Map(this.sinks)
			next.delete(id)
			this.save(next)
			return
		}
		if (sink.watchEnabled === true && watchPush === 'unregistered' && this.sinks.get(id)?.binding === sink.binding) {
			const current = this.sinks.get(id)
			if (current?.watchEnabled === true) {
				const { watchEnabled: _ignored, ...withoutWatch } = current
				this.save(new Map(this.sinks).set(id, withoutWatch))
			}
		}
		if (status !== 202 && status !== 409 && status !== 410) this.log.warn('Push service did not accept a delivery (%d)', status)
	}

	revoke(id) {
		if (this.sinks.has(id)) {
			const next = new Map(this.sinks)
			next.delete(id)
			this.save(next)
		}
		this.activities.delete(id)
		this.liveActivities.forget(id)
	}

	flushRevocations() {}
}

export function listenForPushRequests(bridge, listen) {
	const transient = new WeakMap()
	function publish(request, kind, callId) {
		const session = request.agent?.session
		if (bridge.stopping || typeof session?.id !== 'string' || session.header?.origin === 'subagent' || request.signal?.aborted) return
		const eventId = callId || transient.get(request) || randomBytes(16).toString('hex')
		if (!callId) transient.set(request, eventId)
		const question = kind === 'agent-question' && Array.isArray(request.questions)
			? request.questions.find(item => item?.intent?.kind !== 'approval' && typeof item?.question === 'string' && item.question.trim())
			: undefined
		const payload = {
			kind, sessionId: session.id, callId, eventId,
			...notificationTitles(bridge.ctx, session.id, session),
			...(question ? { preview: question.question.slice(0, PREVIEW_SOURCE_MAX_LENGTH) } : {}),
		}
		sendLegacyNotice(bridge, payload)
		bridge.push?.publish(payload)
	}
	const options = { global: true, prepend: true }
	listen('approval/request', (request, next) => {
		publish(request, 'tool-approval')
		return next()
	}, options)
	listen('user-questions/request', (request, next) => {
		if (Array.isArray(request.questions) && request.questions.length) {
			const approval = request.questions.some(question => question?.intent?.kind === 'approval')
			const callId = request.wait?.callId
			publish(request, approval ? 'tool-approval' : 'agent-question',
				!approval && typeof callId === 'string' && callId.length <= 512 ? callId : undefined)
		}
		return next()
	}, options)
	bridge.push?.liveActivities?.install(listen)
}

export function createPushNotifications(bridge) {
	if (!bridge.relayV2) return
	try {
		return new PushNotifications({
			ctx: bridge.ctx,
			directory: bridge.store.dir,
			log: bridge.log,
			pairings: () => bridge.relayV2.pairings,
			presence: typeof bridge.phonePushPresence === 'function'
				? id => bridge.phonePushPresence(id)
				: undefined,
		})
	} catch { bridge.log.warn('Unable to initialize Narwal Push') }
}
