// Watch companion channel (Issue #35 Stage 3):
// - Provisions/rotates/revokes a scoped Watch companion sub-identity on Relay:
//   PUT / DELETE /v3/routes/{parentRouteId}/watch-companion (desktop Bearer).
// - Runs a dedicated Noise_KK_25519_ChaChaPoly_SHA256 responder WebSocket on
//   GET /v3/ws/host with X-Narwal-Route-Id: <companionRouteId>, started ONLY
//   while a Watch companion is provisioned and strictly isolated from the phone WS.
// - Delegates least-privilege RPC dispatch to watch-companion-rpc.js.
import { createHash, randomBytes } from 'node:crypto'

import { QuickReplyHandler } from './quick-reply.js'
import { canonicalOrigin, isPairId, isToken } from './relay-access-schema.js'
import { relaySocketUrl } from './relay-dialer.js'
import {
	WATCH_ALLOWED_ACTIONS,
	WATCH_ALLOWED_SCOPES,
	handleWatchAction,
	normalizeWatchScopes,
} from './watch-companion-rpc.js'

export { WATCH_ALLOWED_ACTIONS, WATCH_ALLOWED_SCOPES, handleWatchAction, normalizeWatchScopes }
export const WATCH_COMPANION_METHODS = new Set(['watchCompanion', 'revokeWatchCompanion'])
export const WATCH_PROLOGUE_PREFIX = 'narwal-watch-v1:'

const HEX_32 = /^[0-9a-f]{32}$/
const HEX_64 = /^[0-9a-f]{64}$/
const MAX_NOISE_CIPHERTEXT = 65_535
const MAX_WATCH_PLAINTEXT = 48 * 1024
const HANDSHAKE_MSG_BYTES = 48
const HANDSHAKE_TIMEOUT_MS = 5_000
const HTTP_TIMEOUT_MS = 10_000
const BASE_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000

const watchErr = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })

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
		this.revocationEpochs = new Map()
		this.stopGeneration = 0
		this.closed = false
	}

	#relayV2() { return this.relayV2Override ?? this.bridge?.relayV2 ?? null }
	#noise() { return this.noiseOverride ?? this.#relayV2()?.noise ?? null }
	#log(msg, ...args) { try { this.bridge?.log?.warn?.(msg, ...args) } catch { /* nop */ } }
	#revEpoch(pairId) { return this.revocationEpochs.get(pairId) ?? 0 }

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
		const paired = relayV2.pairings?.paired?.(pairId)
		if (!paired || !isToken(paired.phoneKey ?? '')) {
			throw watchErr('narwal/watch-companion-unpaired', 'Pairing is no longer active.')
		}
		const access = relayV2.access?.verify?.()
		if (access?.policy?.enabled !== true) {
			throw watchErr('narwal/watch-companion-disabled', 'Relay policy is disabled.')
		}
		const device = access.devices?.[pairId]
		if (!device || device.allowRelay !== true || device.phoneKey !== paired.phoneKey) {
			throw watchErr('narwal/watch-companion-disabled', 'Relay is disabled for this pairing.')
		}
		const selected = device.selectedRoute
		if (selected?.kind !== 'access' || !selected.routeId) {
			throw watchErr('narwal/watch-companion-no-route', 'No active Relay route for this pairing.')
		}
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
		return {
			origin: canonicalOrigin(route.origin, this.originOptions),
			parentRouteId: route.routeId,
			desktopToken: account.desktopToken,
			phoneKey: paired.phoneKey,
			expiresAt: route.expiresAt,
		}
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

	#stillAuthorized(pairId, parent, revEpoch, stopGen) {
		if (this.closed || this.stopGeneration !== stopGen || this.#revEpoch(pairId) !== revEpoch) return null
		try {
			const latest = this.#resolveParentRoute(pairId)
			if (latest.origin !== parent.origin || latest.parentRouteId !== parent.parentRouteId ||
				latest.desktopToken !== parent.desktopToken || latest.phoneKey !== parent.phoneKey) {
				return null
			}
			return latest
		} catch {
			return null
		}
	}

	async provision(pairId, args = {}) {
		// Capture epochs BEFORE awaiting the per-pair queue so a queued pre-revoke call aborts after teardown.
		const startRevEpoch = this.#revEpoch(pairId)
		const startStopGen = this.stopGeneration
		return this.#serialize(pairId, async () => {
			if (this.closed) throw watchErr('narwal/watch-companion-unavailable', 'Watch companion manager is stopped.')
			if (this.stopGeneration !== startStopGen || this.#revEpoch(pairId) !== startRevEpoch) {
				throw watchErr('narwal/watch-companion-revoked', 'Watch companion request was superseded by teardown or revocation.')
			}
			const parent = this.#resolveParentRoute(pairId)
			const noise = this.#noise()
			const identity = this.#relayV2()?.pairings?.identity
			if (!noise || typeof noise.generateKeypair !== 'function' || !HEX_64.test(identity?.privateKey ?? '') || !HEX_64.test(identity?.publicKey ?? '')) {
				throw watchErr('narwal/watch-companion-noise-unavailable', 'Noise runtime is unavailable.')
			}
			const scopes = normalizeWatchScopes(args?.scopes)
			const existing = this.entries.get(pairId)
			const sameScopes = existing && existing.scopes.length === scopes.length && existing.scopes.every((s, i) => s === scopes[i])
			const reusable = args?.rotate !== true && existing && !existing.stopped && !existing.terminal &&
				existing.parentRouteId === parent.parentRouteId && existing.origin === parent.origin &&
				existing.desktopPublicKey === identity.publicKey && existing.expiresAt > this.now() && sameScopes
			if (reusable) {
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
			// Re-verify authorization/revocation/shutdown after awaiting the Relay PUT (TOCTOU guard).
			const confirmed = this.#stillAuthorized(pairId, parent, startRevEpoch, startStopGen)
			if (!confirmed) {
				await this.#callRelay({
					origin: parent.origin,
					path: `/v3/routes/${parent.parentRouteId}/watch-companion`,
					method: 'DELETE',
					desktopToken: parent.desktopToken,
				}).catch(() => {})
				throw watchErr('narwal/watch-companion-revoked', 'Watch companion authorization changed while provisioning.')
			}
			this.#teardownEntry(pairId)
			const entry = {
				pairId, origin: confirmed.origin, parentRouteId: confirmed.parentRouteId, desktopToken: confirmed.desktopToken,
				companionRouteId, watchToken, resumeToken, watchPrivateKey: watchKeypair.privateKey,
				watchPublicKey: watchKeypair.publicKey, desktopPrivateKey: identity.privateKey,
				desktopPublicKey: identity.publicKey, prologue, scopes, expiresAt: confirmed.expiresAt,
				attempts: 0, socket: null, timer: null, noiseSession: null, stopped: false, terminal: false,
			}
			this.entries.set(pairId, entry)
			this.#dial(entry)
			return this.#bundleOf(entry)
		})
	}

	async revoke(pairId, { skipRemote = false } = {}) {
		this.stopCompanionSocket(pairId)
		return this.#serialize(pairId, async () => {
			let remoteRevoked = false
			if (!skipRemote) {
				let target = null
				try {
					target = this.#resolveParentRoute(pairId)
				} catch {
					const relayV2 = this.#relayV2()
					const access = relayV2?.access?.verify?.()
					const selected = access?.devices?.[pairId]?.selectedRoute
					const route = selected?.kind === 'access' ? access.accessRoutes?.[selected.routeId] : null
					const account = route ? access.accountsByOrigin?.[route.origin] : null
					if (route && account && isToken(account.desktopToken ?? '')) {
						target = { origin: canonicalOrigin(route.origin, this.originOptions), parentRouteId: route.routeId, desktopToken: account.desktopToken }
					}
				}
				if (target) {
					try {
						await this.#callRelay({
							origin: target.origin,
							path: `/v3/routes/${target.parentRouteId}/watch-companion`,
							method: 'DELETE',
							desktopToken: target.desktopToken,
						})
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

	#teardownEntry(pairId) {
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

	stopCompanionSocket(pairId) {
		this.revocationEpochs.set(pairId, this.#revEpoch(pairId) + 1)
		this.#teardownEntry(pairId)
	}

	/** Stops all active companion sockets without permanently wedging the manager (safe on Relay disable). */
	stopAll() {
		this.stopGeneration += 1
		for (const pairId of [...this.entries.keys()]) this.#teardownEntry(pairId)
	}

	/** Permanently closes the manager during bridge shutdown. */
	dispose() {
		this.closed = true
		this.stopAll()
	}
}
