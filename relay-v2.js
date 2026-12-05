import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { MAX_PAIRINGS } from './token-store.js?device-pairing'
import { PAIR_ID, RelayPairingStore } from './relay-pairing-store.js'
import { handshakeStep, readControl, RelaySecureSocket, sendControl } from './relay-secure-socket.js'
import { REFRESH_READ_TYPE, RefreshReader, refreshCapability, refreshError, refreshTimeout } from './refresh-read.js'

const TOKEN = /^[0-9a-f]{64}$/
const HANDSHAKE_TIMEOUT_MS = 8_000

/**
 * 产品内置的公网 Relay 入口。
 *
 * 桌面插件随产品发布，内测用户不需要配置任何环境变量就能用上加密中继：
 * 面板里填入一次性邀请码，即以这个 origin 兑换凭据。仍是匿名边界（PD4）：
 * 这里只是公开的 origin，不含任何 token/resume/邀请。
 */
export const DEFAULT_RELAY_URL = 'https://astropath.work'

/**
 * 生效的 Relay origin。优先级：显式环境变量 > 桌面配置 > 产品内置默认。
 *
 * 只有 origin 会离开本函数；凭据（host/phone 的 token 与 resume）始终留在
 * 配对记录里，由 `publicPairing` 决定对外可见的脱敏字段。
 */
export function configuredRelayUrl(bridge) {
	return process.env.NARWAL_RELAY_URL || bridge?.config?.relayV2?.url || DEFAULT_RELAY_URL
}

/**
 * 只读读取的独立窗口（受理 `refreshRead` 后替换掉握手表）。
 *
 * 8s 是**握手**期限：读取要扫全部会话日志，实测会比握手慢一个数量级，绝不能继续挂在
 * 握手表上（否则 socket 被静默 terminate，连帧都不发，手机只看到断线，把「桥读取超时」
 * 误判成网络故障）。读取一旦受理就换成这个窗口，到点**先回一帧** `narwal/refresh-timeout`
 * 再关 socket。
 *
 * 取值上下界（两端都是硬约束）：
 * - 必须 > `HANDSHAKE_TIMEOUT_MS`：否则「慢过握手的读取」仍然拿不到结果；
 * - 必须 < 手机侧单次唤醒预算 `REFRESH_BUDGET_MS = 12_000`
 *   （`apps/mobile/src/lib/companion-refresh-glue.ios.ts`），且留出握手与回程余量，
 *   否则手机先按自己的预算放弃，这一帧就没有意义。
 * 因此取 10s：比握手宽 2s，比手机预算早 2s。
 */
const REFRESH_READ_TIMEOUT_MS = 10_000
const MAX_CANDIDATES = 32

export async function loadRelayV2(bridge, bundledDirectory, requireNative = false) {
	const config = bridge.config?.relayV2
	const envPath = process.env.NARWAL_NOISE_DIR
	const configPath = config?.noiseDirectory
	// Presence, not truthiness: an explicitly empty path is a configuration error, not
	// "unconfigured". Environment wins over the desktop config when both are set.
	const explicit = envPath !== undefined || configPath !== undefined
	const configured = (envPath ?? configPath)?.trim()
	try {
		if (explicit && !configured) throw new Error('Narwal Noise runtime path is empty')
		const directory = configured ? resolve(configured) : bundledDirectory
		if (!directory) throw new Error('No bundled Noise runtime directory')
		const { loadNodeNoise } = await import(pathToFileURL(join(directory, 'node.mjs')).href)
		return new RelayV2(bridge, await loadNodeNoise())
	} catch (cause) {
		if (requireNative || explicit || config?.requireNative === true) {
			throw new Error('Encrypted transport requires a working Narwal Noise runtime', { cause })
		}
		bridge.log.info('v2 pairing requires the Narwal Noise runtime')
		return null
	}
}

export class RelayV2 {
	constructor(bridge, noise) {
		this.bridge = bridge
		this.noise = noise
		this.pairings = new RelayPairingStore(bridge.store.dir, noise)
		this.active = new Map()
		this.highest = new Map()
		this.dialers = new Map()
		this.candidates = new Set()
		this.refreshReader = new RefreshReader(bridge)
		this.generation = 0
		this.creating = 0
		this.closed = false
	}

	async create(label, suppliedRelay) {
		if (this.bridge.store.list().length + this.pairings.list().length + this.creating >= MAX_PAIRINGS) return null
		this.creating++
		try {
			// 调用方显式传入 relay（含只给 `{ invite }`）时以调用方为准；
			// 未传入时只接受环境变量里的一次性邀请码；两者都没有就是纯直连配对。
			const relayConfig = suppliedRelay === undefined
				? (process.env.NARWAL_RELAY_INVITE
					? { url: configuredRelayUrl(this.bridge), invite: process.env.NARWAL_RELAY_INVITE }
					: null)
				: suppliedRelay == null
					? null
					: { ...suppliedRelay, url: suppliedRelay.url ? suppliedRelay.url : configuredRelayUrl(this.bridge) }
			const relay = relayConfig == null ? null : await redeem(relayConfig)
			if (this.closed || this.bridge.stopping) throw new Error('Relay bridge is stopping')
			return this.pairings.create(label, relay)
		} finally { this.creating-- }
	}

	handleUpgrade(req, socket, head, url) {
		const id = url.searchParams.get('id')
		const mode = url.pathname === '/v2/pair' ? 'pair' : 'session'
		const record = PAIR_ID.test(id) && (mode === 'pair' ? this.pairings.pending(id) : this.pairings.paired(id))
		if (!record) return this.bridge.rejectUpgrade(socket, 404, 'Unknown v2 pairing')
		if (this.candidates.size >= MAX_CANDIDATES) return this.bridge.rejectUpgrade(socket, 503, 'Busy')
		this.bridge.v2wss.handleUpgrade(req, socket, head, ws => this.accept(ws, mode, record, 'wifi'))
	}

	accept(socket, mode, record, transport, onReady) {
		if (this.closed || this.candidates.size >= MAX_CANDIDATES) return socket.terminate()
		this.candidates.add(socket)
		const noise = this.noise
		const { privateKey } = this.pairings.identity
		const { id } = record
		let session
		let adapter
		let offered = 0
		let timer
		let handshakeFinished = false
		// 只读候选：reading 期间禁止转 activate；refreshed 之后永久失去 activate 资格。
		let refreshing = false
		let refreshed = false
		let waiting = transport === 'relay'
		const offersCompactReplies = waiting
		const arm = (ms, expire = () => socket.terminate()) => {
			clearTimeout(timer)
			timer = setTimeout(expire, ms).unref()
		}
		const begin = () => {
			session = noise.createSession({
				pattern: mode, initiator: false, privateKey, prologue: `narwal/v2/${mode}/${id}`,
				...(mode === 'pair' ? { psk: record.secret } : { remotePublicKey: record.phoneKey }),
			})
			arm(HANDSHAKE_TIMEOUT_MS)
		}
		socket.on('pong', (...args) => adapter?.emit('pong', ...args))
		socket.on('error', () => socket.terminate())
		socket.once('close', () => {
			clearTimeout(timer)
			this.candidates.delete(socket)
			if (adapter && this.active.get(id) === adapter) this.active.delete(id)
			adapter?.finish()
			if (session) {
				try { noise.close(session) } catch { /* already closed */ }
			}
		})
		if (waiting) arm(130_000)
		else {
			try { begin() } catch { return socket.terminate() }
		}
		socket.on('message', (data, isBinary) => {
			try {
				if (!isBinary && transport === 'relay') {
					if (data.length > 256) throw new Error('Oversized relay control')
					const status = JSON.parse(data.toString('utf8'))?.type
					if (status === 'waiting' && waiting) return
					if (status === 'peer_left') return socket.close(1000)
					if (status === 'ready' && waiting) {
						waiting = false
						begin()
						return
					}
				}
				if (!isBinary || !session || !data.length) throw new Error('Expected Noise record')
				if (adapter) return adapter.receive(data)
				if (!handshakeFinished) {
					if (data.length > 256) throw new Error('Oversized Noise handshake')
					if (!handshakeStep(noise, session, data, socket)) return
					handshakeFinished = true
					if (mode === 'pair') return this.enroll(record, noise.remotePublicKey(session), session, socket)
					offered = ++this.generation
					// 只对已认证直连 session 候选公布：手机无需向旧桥试探未知帧。
					sendControl(noise, session, socket, {
						type: 'offer',
						...(offersCompactReplies ? { compactReplies: true } : {}),
						...(refreshCapability(mode, transport) ? { capabilities: { refreshRead: true } } : {}),
					})
					return
				}
				const current = this.pairings.paired(id)
				if (!current || current.phoneKey !== record.phoneKey || !offered || offered <= (this.highest.get(id) ?? 0) ||
					data.length > 4112) throw new Error('Invalid activation')
				const control = readControl(noise, session, data)
				if (control?.type === REFRESH_READ_TYPE) {
					// 单请求原子占位：读取中或已读过都拒绝再读，也拒绝转 activate。
					if (refreshing || refreshed || !refreshCapability(mode, transport)) {
						throw new Error('Invalid refresh read')
					}
					refreshing = true
					const stillPaired = () => {
						const latest = this.pairings.paired(id)
						return Boolean(latest && latest.phoneKey === record.phoneKey)
					}
					let replied = false
					const reply = value => {
						// 单发单收：超时帧与迟到的读取结果之间只允许一帧。
						if (replied) return
						replied = true
						// 版本/状态不支持时回帧说明原因，而不是静默断开；发送失败也要回收候选。
						try {
							clearTimeout(timer)
							if (socket.readyState !== 1) return
							sendControl(noise, session, socket, value, () => {
								try { socket.close(1000) } catch { socket.terminate() }
							})
						} catch { try { socket.terminate() } catch { /* already gone */ } }
					}
					// 受理读取即脱离握手期限：读取比握手慢得多，继续挂在握手表上会静默断线。
					// 换成与读取等长的独立窗口，且到点**先回帧再断**，让手机能区分桥超时与网络故障。
					arm(REFRESH_READ_TIMEOUT_MS, () => reply(refreshError(refreshTimeout())))
					void this.refreshReader.read({ day: control.day, stillPaired, isOpen: () => socket.readyState === 1 })
						.then(reply, error => reply(refreshError(error)))
						.catch(() => {})
						.finally(() => { refreshing = false; refreshed = true })
					return
				}
				// 只读候选一旦受理就永久失去 activate 资格：读取中或已读过的 activate 直接踢线，
				// 既不 attach 也不 setActive，避免半开连接与歧义。
				if (refreshing || refreshed) throw new Error('Invalid activation')
				if (control?.type !== 'activate') throw new Error('Invalid activation')
				const activation = control
				const compactReplies = offersCompactReplies && activation.compactReplies === true
				const previous = this.active.get(id)
				adapter = new RelaySecureSocket(socket, noise, session, transport, () => this.active.get(id) === adapter, compactReplies)
				this.highest.set(id, offered)
				this.active.set(id, adapter)
				this.candidates.delete(socket)
				previous?.terminate()
				clearTimeout(timer)
				sendControl(noise, session, socket, { type: 'activated', ...(compactReplies ? { compactReplies: true } : {}) })
				onReady?.()
				void this.bridge.attach(adapter, {
					id, label: current.label, transport,
					pushForeground: activation.pushForeground, pushTaskActions: activation.pushTaskActions,
				}, false)
					.catch(() => adapter.terminate())
			} catch {
				socket.terminate()
			}
		})
	}

	enroll(pending, phoneKey, session, socket) {
		const desktopId = this.bridge.store.getDesktopId()
		if (!desktopId) throw new Error('Desktop identity store unavailable')
		const enrolled = this.pairings.claim(pending, phoneKey)
		if (!enrolled) throw new Error('Pairing invitation expired or already consumed')
		const { record, phoneRelay } = enrolled
		sendControl(this.noise, session, socket, {
			type: 'paired', desktopId, hostname: hostname(), ...(phoneRelay ? { relay: phoneRelay } : {}),
		})
		socket.close(1000)
		this.startDialer(record)
	}

	startDialer(record) {
		if (!record.relay || this.dialers.has(record.id) || this.closed) return
		const { url, host, expiresAt } = record.relay
		if (expiresAt <= Date.now()) return
		const entry = { attempts: 0, socket: null, timer: null, healthy: null, terminal: false }
		this.dialers.set(record.id, entry)
		const retry = ({ quick = false, retryAfterMs = 0 } = {}) => {
			if (this.closed || entry.terminal || expiresAt <= Date.now() || entry.timer) return
			const ceiling = quick ? 250 : Math.min(1_000 * 2 ** Math.min(entry.attempts++, 6), 60_000)
			const backoff = Math.random() * ceiling
			const delay = retryAfterMs ? Math.max(backoff, retryAfterMs + Math.random() * 150) : backoff
			entry.timer = setTimeout(() => {
				entry.timer = null
				dial()
			}, Math.max(25, delay)).unref()
		}
		const dial = () => {
			if (this.closed || entry.terminal || expiresAt <= Date.now() || !this.pairings.paired(record.id)) return
			let socket
			try {
				socket = new this.bridge.deps.WS(new URL('/v2/ws/host', url), {
					headers: { authorization: `Bearer ${host.token}`, 'x-narwal-relay-resume': host.resume },
					maxPayload: 65535, maxFragments: 8, maxBufferedChunks: 128, maxPendingAutoPongs: 8,
					perMessageDeflate: false, handshakeTimeout: 5_000,
				})
			} catch { return retry() }
			entry.socket = socket
			let activated = false
			let retryAfterMs = 0
			socket.on('error', () => { /* close schedules retry */ })
			socket.on('unexpected-response', (_request, response) => {
				if (response.statusCode === 401 || response.statusCode === 403) entry.terminal = true
				const retryAfter = response.headers['retry-after']
				if (response.statusCode === 429 && typeof retryAfter === 'string' && /^[0-9]{1,5}$/.test(retryAfter)) {
					retryAfterMs = Number(retryAfter) * 1_000
				}
				response.resume()
				socket.terminate()
			})
			socket.once('open', () => {
				entry.healthy = setTimeout(() => { entry.attempts = 0 }, 20_000).unref()
				this.accept(socket, 'session', record, 'relay', () => {
					activated = true
					entry.attempts = 0
				})
			})
			socket.once('close', (code, reason) => {
				clearTimeout(entry.healthy)
				entry.socket = null
				if (code === 4003 || code === 4005) entry.terminal = true
				retry({ quick: activated || code === 1000 || (code === 4000 && reason.toString() === 'peer_left'), retryAfterMs })
			})
		}
		dial()
	}

	stopDialer(id) {
		const entry = this.dialers.get(id)
		if (!entry) return
		this.dialers.delete(id)
		entry.terminal = true
		clearTimeout(entry.timer)
		clearTimeout(entry.healthy)
		entry.socket?.terminate()
	}

	revoke(id) {
		this.bridge.push?.revoke(id)
		this.pairings.revoke(id)
		this.bridge.attachmentUploads.revoke(id)
		this.bridge.push?.flushRevocations()
		this.stopDialer(id)
		this.active.get(id)?.terminate()
		this.highest.delete(id)
	}

	stop() {
		this.closed = true
		for (const id of this.dialers.keys()) this.stopDialer(id)
		for (const socket of this.candidates) socket.terminate()
		for (const socket of this.active.values()) socket.terminate()
	}
}

async function redeem(config) {
	if (!TOKEN.test(config?.invite)) throw new Error('Invalid relay invite')
	const url = new URL(config.url)
	const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
	if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
		(!['https:', 'wss:'].includes(url.protocol) && !(loopback && ['http:', 'ws:'].includes(url.protocol)))) {
		throw new Error('Relay requires a trusted WSS origin')
	}
	const secure = ['https:', 'wss:'].includes(url.protocol)
	url.protocol = secure ? 'https:' : 'http:'
	const response = await fetch(new URL('/v2/invites/redeem', url), {
		method: 'POST', headers: { authorization: `Bearer ${config.invite}` },
		redirect: 'error', signal: AbortSignal.timeout(5_000),
	})
	if (response.status !== 201) throw new Error('Relay invite could not be redeemed')
	const text = await response.text()
	if (text.length > 4096) throw new Error('Invalid relay grant')
	const value = JSON.parse(text)
	const expiresAt = value.expires_at * 1_000
	if (![value.host_token, value.host_resume, value.phone_token, value.phone_resume].every(token => TOKEN.test(token)) ||
		!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error('Invalid relay grant')
	url.protocol = secure ? 'wss:' : 'ws:'
	return {
		url: url.origin, expiresAt, host: { token: value.host_token, resume: value.host_resume },
		phone: { token: value.phone_token, resume: value.phone_resume },
	}
}
