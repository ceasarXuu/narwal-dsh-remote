// 加密配对（format 3）桌面侧：创建、领取与拨号入口。
//
// D2-A 的边界：
// - 新配对**只**创建纯直连邀请：format 3 的配对记录不含任何中继凭据，`create()` 也不再
//   接受邀请码；旧的一次性邀请环境变量与 `/tokens` 的 `relay` 参数都不再能兑换
//   凭据（邀请码入口已切断）。
// - 旧配对（format 2 → 3 迁移）的中继材料保存在独立 access 存储里，由 `relay-dialer.js`
//   按 access 记录拨号；配对记录里不再有 `relay` 字段。
// - 已发出但未扫码的旧待领码是唯一交付例外：领取成功后，先把 `phoneKey` 持久绑定到
//   access，再通过加密 `paired` 交付一次历史 phone 凭据；交付成功后清除 pendingPhone。
// - access 写失败不影响直连配对：领取照常完成，只是这次不交付中继材料。
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { MAX_PAIRINGS } from './token-store.js?device-pairing'
import { PAIR_ID, PairingFrozenError, RelayPairingStore, anchorProfile } from './relay-pairing-store.js'
import { RelayAccessStore } from './relay-access-store.js'
import {
	bindAndTakeLegacyPendingPhone, commitPairingUpgrade, isConverged, preparePairingUpgrade,
} from './relay-pairing-migration.js'
import { RelayDialer } from './relay-dialer.js'
import { RelayAccessController } from './relay-access-controller.js'
import { RelayAccessHttp } from './relay-access-http.js'
import { echoedRelayAccess, echoedRelayBilling, echoedWireCompression, offerCapabilities, relayAccessActivation } from './relay-access-session.js'
import { createRelayBilling, pushBillingActivation } from './relay-billing-sync.js'
import { preflightAccess, readPairingFormat, safeAccessPhase } from './relay-access-upgrade.js'
import { handshakeStep, readControl, RelaySecureSocket, sendControl } from './relay-secure-socket.js'
import {
	QUICK_REPLY_MAX_FRAME_BYTES, QUICK_REPLY_TIMEOUT_MS, QUICK_REPLY_TYPE,
	QuickReplyHandler, quickReplyCapability, quickReplyError, quickReplyTimeout,
} from './quick-reply.js'
import { REFRESH_READ_TYPE, RefreshReader, refreshCapability, refreshError, refreshTimeout } from './refresh-read.js'

const HANDSHAKE_TIMEOUT_MS = 8_000

// 中继 origin 解析拆到 relay-origin.js；按原导出名再导出。
export { DEFAULT_RELAY_URL, configuredRelayUrl, strictRelayOrigin } from './relay-origin.js'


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
const MAX_CLIENT_LABEL_LENGTH = 64
const DEFAULT_PAIRING_LABEL = /^(?:device-\d+|(?:device|设备|裝置|デバイス|기기)\(\d+\))$/i

export function isDefaultPairingLabel(label) {
	const trimmed = typeof label === 'string' ? label.trim() : ''
	return !trimmed || DEFAULT_PAIRING_LABEL.test(trimmed)
}

export function sanitizeClientDeviceName(value) {
	if (typeof value !== 'string') return null
	const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim()
	if (!cleaned) return null
	const chars = Array.from(cleaned)
	return (chars.length > MAX_CLIENT_LABEL_LENGTH ? chars.slice(0, MAX_CLIENT_LABEL_LENGTH).join('').trim() : cleaned) || null
}

/**
 * `options` 只用于测试注入（写点钩子、只读装配）；生产路径不传，行为完全一致。
 */
export async function loadRelayV2(bridge, bundledDirectory, requireNative = false, options = {}) {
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
		return await RelayV2.open(bridge, await loadNodeNoise(), options)
	} catch (cause) {
		if (requireNative || explicit || config?.requireNative === true) {
			throw new Error('Encrypted transport requires a working Narwal Noise runtime', { cause })
		}
		bridge.log.info('v2 pairing requires the Narwal Noise runtime')
		return null
	}
}

export class RelayV2 {
	/**
	 * `options.format` 只影响**新建**配对：启动顺序（impl.js）保证旧 profile 先完成
	 * format 2 → 3 迁移并重开 store，因此这里拿到已经存在的旧文件时一律沿用其格式。
	 */
	constructor(bridge, noise, options = {}) {
		this.bridge = bridge
		this.noise = noise
		this.pairings = new RelayPairingStore(bridge.store.dir, noise, {
			format: options.format ?? 3,
			// 只读装配：已发布水位但配对文件丢失时，连初始快照都不能写。
			...(options.readonly ? { readonly: true } : {}),
		})
		// 允许启动流程传入已打开的 access store，避免同一 profile 出现两个实例。
		this.access = options.accessStore ?? new RelayAccessStore(bridge.store.dir, options)
		this.active = new Map()
		this.highest = new Map()
		this.candidates = new Set()
		this.refreshReader = new RefreshReader(bridge)
		this.quickReplyHandler = new QuickReplyHandler(bridge, options.quickReplyOptions)
		this.dialer = new RelayDialer({
			// 用取值函数而不是快照：测试与迁移会替换 store 实例，拨号必须看到最新那份。
			bridge, pairings: () => this.pairings, readAccess: () => this.access.verify(),
			accept: (socket, mode, record, transport, onReady) => this.accept(socket, mode, record, transport, onReady),
			canDial: () => this.converged,
			canRelay: pairId => this.billing?.snapshot?.(pairId)?.canRelay === true,
		})
		this.http = options.http ?? new RelayAccessHttp(options.httpOptions)
		this.billing = options.billing ?? createRelayBilling(this)
		if (this.bridge) this.bridge.billing = this.billing
		this.controller = options.controller ?? new RelayAccessController({
			store: this.access, http: this.http, pairings: () => this.pairings, dialer: () => this.dialer,
			defaultOrigin: () => configuredRelayUrl(bridge), bridge, now: options.now,
			terminate: id => this.active.get(id)?.terminate(), converged: () => this.converged,
		})
		// 装配层（open()）在迁移未收敛时改写这两项；默认按全新 profile 视为可写。
		this.upgrade = { state: 'converged', reason: null }
		// 是否曾有已发布的中继授权：决定「access 缺失」是暂停还是从未使用过。
		this.everPublished = false
		this.generation = 0
		this.creating = 0
		this.closed = false
		this.revoking = new Set()
	}

	/**
	 * 启动入口（impl.js 调用）：先完成旧 profile 的 format 2 → 3 迁移并**重开** store，
	 * 再允许任何配对写入和拨号，避免旧实例拿着 format 2 快照继续写。
	 *
	 * - 全新 profile：不跑迁移，`RelayPairingStore` 直接创建 format 3；
	 * - 旧 profile：prepare → commit（提交点原子替换 pairings.json）→ 新 store 读 format 3；
	 * - 迁移中断：两步都幂等可重入，崩溃窗口按备份/journal 收敛后才继续。
	 * - 迁移未能收敛（access 不可读、备份不可写、还停在 prepared）：**不**拦启动，但必须
	 *   进入冻结模式：只做既有设备的 Noise 直连，关闭拨号、旧码中继交付与归档展示，
	 *   并且**禁止改写配对快照**——下一次启动要用原始字节做精确快照校验，此刻写入会让
	 *   迁移永久拒绝恢复。
	 */
	static async open(bridge, noise, options = {}) {
		const profile = bridge.store.dir
		// 迁移与随后的运行时共用同一份 access store（同一 profile、同一把锁）。
		const accessStore = options.accessStore ?? new RelayAccessStore(profile, options)
		/*
		 * **先看磁盘、且先核验水位，再构造可写 store**。
		 *
		 * `RelayPairingStore` 对空目录会立刻写一份初始快照；构造之后再判断「文件是否存在」
		 * 就永远为真，全新 profile 会被误判成待迁移。更关键的是：如果 `pairings.json` 与
		 * access 一起丢了、但水位已经发布过，那说明**已发布的授权丢失**，绝不能重建一个新
		 * 身份并允许写配对把证据覆盖掉——必须先冻结。
		 */
		const pairingFile = join(anchorProfile(profile), 'relay-v2', 'pairings.json')
		const firstRun = !existsSync(pairingFile)
		const preflight = firstRun ? preflightAccess(accessStore) : null
		if (firstRun && !preflight?.neverPublished) {
			// 已发布过水位却没有配对文件：冻结，且**不**构造可写 store（构造会写初始快照）。
			const blocked = new RelayV2(bridge, noise, { ...options, accessStore, format: options.format ?? 3, readonly: true })
			blocked.upgrade = { state: 'blocked', reason: preflight?.reason ?? 'pairing-missing' }
			blocked.everPublished = true
			blocked.pairings.freeze(blocked.upgrade.reason)
			bridge.log.warn('relay upgrade not converged (%s); direct pairing only and pairing writes are frozen', blocked.upgrade.reason)
			return blocked
		}
		const relay = new RelayV2(bridge, noise, { ...options, accessStore })
		const freeze = reason => {
			relay.upgrade = { state: 'blocked', reason }
			relay.dialer.stopAll()
			relay.pairings.freeze(reason)
			bridge.log.warn('relay upgrade not converged (%s); direct pairing only and pairing writes are frozen', reason)
		}
		if (firstRun) {
			/*
			 * 全新 / 纯直连 profile：没有任何 access 是**正常**状态（从未发布过中继授权），
			 * 不是「已发布 access 丢失」。允许配对写入，但零拨号——没有 access 就没有路线。
			 */
			relay.upgrade = { state: 'converged', reason: 'access-unpublished' }
			relay.everPublished = false
			try { await relay.controller.boot() } catch (error) { freeze(error?.code ?? 'access-boot-failed') }
			return relay
		}
		try {
			await preparePairingUpgrade(profile, { ...options, accessStore })
			await commitPairingUpgrade(profile, { ...options, accessStore })
		} catch (error) {
			const reason = error?.code ?? 'upgrade-failed'
			// 成功提交后才允许改写快照；此前的部分写入（新码/改名）会让恢复校验永远失败。
			freeze(reason)
			return relay
		}
		/*
		 * 提交之后按磁盘实况重开：迁移与运行时必须是同一份状态。
		 */
		let reopened
		try {
			reopened = new RelayPairingStore(profile, noise, { format: options.format ?? 3 })
		} catch (error) {
			freeze(error?.code ?? 'pairing-reopen-failed')
			return relay
		}
		relay.pairings = reopened
		const disk = readPairingFormat(reopened)
		if (disk !== 3) {
			freeze('pairing-not-migrated')
			return relay
		}
		// v3 前把 D1 旧形一次性迁到 P0 路由实体形状（同一 profile 锁/水位）。
		try { await accessStore.migrate?.() } catch (error) {
			freeze(error?.code ?? 'access-migration-failed')
			return relay
		}
		const access = safeAccessPhase(accessStore)
		// 迁移已提交但 access 不可用：区分「从未发布」与「发布后丢失」。
		if (!access.converged) {
			if (access.neverPublished) {
				relay.upgrade = { state: 'converged', reason: 'access-unpublished' }
				relay.everPublished = false
				return relay
			}
			freeze(access.reason)
			return relay
		}
		relay.upgrade = { state: 'converged', reason: null }
		relay.everPublished = true
		// v3 状态必须在拨号前迁到 P0 路由实体形状；失败只停中继，直连照常。
		try { await relay.controller.boot() } catch (error) { freeze(error?.code ?? 'access-boot-failed') }
		return relay
	}

	/** 只创建纯直连配对；任何 relay/邀请参数都不再被受理（由面板显式拒绝）。 */
	async create(label) {
		// 迁移未收敛时配对快照必须保持原样：新码会破坏下次启动的精确快照校验。
		if (!this.converged) throw new PairingFrozenError(this.upgrade.reason ?? 'migration-incomplete')
		if (this.bridge.store.list().length + this.pairings.list().length + this.creating >= MAX_PAIRINGS) return null
		this.creating++
		try {
			if (this.closed || this.bridge.stopping) throw new Error('Relay bridge is stopping')
			return this.pairings.create(label)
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
		// 冻结时旧码仍可完成**直连**领取（不写 access、不交付中继、不拨号）。
		const deliveryMode = this.converged ? 'relay' : 'direct'
		this.candidates.add(socket)
		const noise = this.noise
		// 只读冻结装配可能没有身份（绝不凭空生成）：此时无法完成握手，直接拒绝。
		const identity = this.pairings.identity
		if (!identity?.privateKey) return socket.terminate()
		const { privateKey } = identity
		const { id } = record
		let session
		let adapter
		let offered = 0
		let timer
		let handshakeFinished = false
		// 只读/单发候选：处理中禁止转 activate；处理完永久失去 activate 资格。
		let refreshing = false
		let refreshed = false
		let quickReplying = false
		let quickReplied = false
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
					// `enroll` 现在要落盘 access：拒绝必须收敛成断线，不能变成未处理的 rejection。
					if (mode === 'pair') return void this.enroll(record, noise.remotePublicKey(session), session, socket, deliveryMode)
						.catch(() => { try { socket.terminate() } catch { /* already gone */ } })
					offered = ++this.generation
					// 只对已认证直连 session 候选公布：手机无需向旧桥试探未知帧。
					const capabilities = offerCapabilities(mode, transport)
					sendControl(noise, session, socket, {
						type: 'offer',
						...(offersCompactReplies ? { compactReplies: true } : {}),
						...(capabilities ? { capabilities } : {}),
					})
					return
				}
				const current = this.pairings.paired(id)
				if (!current || current.phoneKey !== record.phoneKey || !offered || offered <= (this.highest.get(id) ?? 0) ||
					data.length > QUICK_REPLY_MAX_FRAME_BYTES) throw new Error('Invalid activation')
				const control = readControl(noise, session, data, QUICK_REPLY_MAX_FRAME_BYTES)
				if (control?.type !== QUICK_REPLY_TYPE && data.length > 4112) throw new Error('Invalid activation')
				if (control?.type === QUICK_REPLY_TYPE) {
					if (refreshing || refreshed || quickReplying || quickReplied || !quickReplyCapability(mode, transport)) {
						throw new Error('Invalid quick reply')
					}
					if (this.revoking.has(id)) throw new Error('Invalid quick reply')
					try {
						const accessState = this.access?.verify?.()
						if (accessState?.devices?.[id]?.authorityState === 'revoked'
							|| (accessState?.revocations ?? []).some(entry => entry.pairId === id)) {
							throw new Error('Invalid quick reply')
						}
					} catch (error) {
						if (error?.message === 'Invalid quick reply') throw error
					}
					quickReplying = true
					const replyId = typeof control.replyId === 'string' ? control.replyId : undefined
					const stillPaired = () => {
						if (this.revoking.has(id)) return false
						const latest = this.pairings.paired(id)
						if (!latest || latest.phoneKey !== record.phoneKey) return false
						try {
							const accessState = this.access?.verify?.()
							if (accessState?.devices?.[id]?.authorityState === 'revoked'
								|| (accessState?.revocations ?? []).some(entry => entry.pairId === id)) {
								return false
							}
						} catch { /* unreadable access falls back to pairing record */ }
						return true
					}
					let replied = false
					const reply = value => {
						if (replied) return
						replied = true
						try {
							clearTimeout(timer)
							if (socket.readyState !== 1) return
							sendControl(noise, session, socket, value, () => {
								try { socket.close(1000) } catch { socket.terminate() }
							})
						} catch { try { socket.terminate() } catch { /* already gone */ } }
					}
					arm(QUICK_REPLY_TIMEOUT_MS, () => reply(quickReplyError(quickReplyTimeout(), replyId)))
					void this.quickReplyHandler.handle({
						payload: control,
						pairId: id,
						stillPaired,
						isOpen: () => socket.readyState === 1,
					})
						.then(reply, error => reply(quickReplyError(error, replyId)))
						.catch(() => {})
						.finally(() => { quickReplying = false; quickReplied = true })
					return
				}
				if (control?.type === REFRESH_READ_TYPE) {
					// 单请求原子占位：读取中或已读过都拒绝再读，也拒绝转 activate。
					if (refreshing || refreshed || quickReplying || quickReplied || !refreshCapability(mode, transport)) {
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
				// 只读/单发候选一旦受理就永久失去 activate 资格：处理中或已处理的 activate 直接踢线，
				// 既不 attach 也不 setActive，避免半开连接与歧义。
				if (refreshing || refreshed || quickReplying || quickReplied) throw new Error('Invalid activation')
				if (control?.type !== 'activate') throw new Error('Invalid activation')
				const activation = control
				const compactReplies = offersCompactReplies && activation.compactReplies === true
				const wireCompression = echoedWireCompression(activation)
				const previous = this.active.get(id)
				adapter = new RelaySecureSocket(socket, noise, session, transport, () => this.active.get(id) === adapter, compactReplies, { wireCompression })
				this.highest.set(id, offered)
				this.active.set(id, adapter)
				this.candidates.delete(socket)
				previous?.terminate()
				clearTimeout(timer)
				// 授权只发给回显严格 true、且 Noise 候选/配对/access 三方仍是同一 phoneKey 的胜出候选。
				const latest = this.pairings.paired(id)
				const candidateKey = noise.remotePublicKey(session)
				if (!latest || latest.phoneKey !== record.phoneKey || candidateKey !== record.phoneKey) throw new Error('Pairing changed during activation')
				// 本地正在撤销或已冻结撤销的配对立即禁止激活（覆盖排队入锁前的窗口，含直连重连）。
				if (this.revoking.has(id)) throw new Error('Pairing is revoked')
				try {
					const accessState = this.access?.verify?.()
					if (accessState?.devices?.[id]?.authorityState === 'revoked'
						|| (accessState?.revocations ?? []).some(entry => entry.pairId === id)) {
						throw new Error('Pairing is revoked')
					}
				} catch (error) {
					if (error?.message === 'Pairing is revoked') throw error
				}
				let effectiveLabel = latest.label
				const clientDeviceName = sanitizeClientDeviceName(activation.deviceName)
				if (clientDeviceName && isDefaultPairingLabel(latest.label) && this.converged) {
					try {
						const relabeled = this.pairings.relabel(id, clientDeviceName)
						if (relabeled?.label) effectiveLabel = relabeled.label
					} catch { /* frozen/readonly store: keep existing label */ }
				}
				const relayAccess = echoedRelayAccess(activation) ? this.authorization(id, candidateKey) : null
				if (transport === 'relay') this.billing?.beginConnection(id, { connectionGen: offered })
				const relayBilling = transport === 'relay' && echoedRelayBilling(activation) ? this.billing?.activation(id) : null
				sendControl(noise, session, socket, { type: 'activated', ...(compactReplies ? { compactReplies: true } : {}),
					...(wireCompression ? { wireCompression: true } : {}),
					...(relayAccess ? { relayAccess } : {}), ...(relayBilling ? { billing: relayBilling } : {}) })
				pushBillingActivation(this.billing, id, adapter, echoedRelayBilling(activation), transport, offered)
				if (transport === 'relay') this.controller?.markReachable(id)
				onReady?.()
				void this.bridge.attach(adapter, {
					id, label: effectiveLabel, transport,
					pushForeground: activation.pushForeground, pushTaskActions: activation.pushTaskActions,
				}, false)
					.catch(() => adapter.terminate())
			} catch {
				socket.terminate()
			}
		})
	}

	/**
	 * 领取：先持久绑定 access（同一 phoneKey），再通过加密 `paired` 交付历史凭据。
	 *
	 * 顺序是安全的：access 已绑定并**已消费** pendingPhone 才交付，因此同一份材料最多
	 * 交付一次；交付后崩溃也不会把凭据再发给另一台手机。access 写失败只失去中继，
	 * 不影响直连配对。
	 *
	 * `deliveryMode`：`relay` = 迁移已收敛，可绑定/消费/交付中继材料；`direct` = 未收敛，
	 * 只完成直连领取，不碰 access，也不摘掉记录里唯一一份旧 phone 材料。
	 */
	async enroll(pending, phoneKey, session, socket, deliveryMode = 'relay') {
		const desktopId = this.bridge.store.getDesktopId()
		if (!desktopId) throw new Error('Desktop identity store unavailable')
		const enrolled = this.pairings.claim(pending, phoneKey, { allowLegacyPhoneConsumption: deliveryMode === 'relay' })
		if (!enrolled) throw new Error('Pairing invitation expired or already consumed')
		const { record } = enrolled
		// 交付只在这一步之后：绑定与消费同一事务，access 不可用时仍继续直连配对。
		const delivered = deliveryMode === 'relay' ? await this.bindAndTakePendingPhone(record) : null
		// 本地设备策略只同步写盘（只抢本地锁，不等待排队的云端 HTTP 操作 R7-01/R6-04），确保 4s 内返回 `paired`；
		// 云端路由补齐与拨号链在后台串行执行。
		await (this.controller?.registerLocalDevice
			? this.controller.registerLocalDevice(record)
			: this.controller?.registerDevice(record, { deliveryMode, ensureRoute: false }))?.catch(() => {})
		this.startDialer(record)
		sendControl(this.noise, session, socket, {
			type: 'paired', desktopId, hostname: hostname(), ...(delivered ? { relay: delivered } : {}),
		}, () => {
			// 只有 `paired` 真的交给 socket 之后才关：否则手机只看到断线，拿不到它的凭据。
			try { socket.close(1000) } catch { socket.terminate() }
		})
		if (deliveryMode === 'relay') {
			void this.controller?.registerDevice(record, { deliveryMode, ensureRoute: true })
				.then(() => this.startDialer(record))
				.catch(() => {})
		}
	}

	/**
	 * 绑定 access 并一次性取出历史 pendingPhone。
	 *
	 * 只有「迁移保留的旧待领材料 + 配对已绑定同一 phoneKey」才交付。任何失败（access 不可
	 * 读/不可写、身份不匹配）都返回 null：这只失去中继，配对本身照常完成。
	 */
	async bindAndTakePendingPhone(record, { now } = {}) {
		if (!this.converged) return null
		try {
			return await bindAndTakeLegacyPendingPhone(this.access, record, now === undefined ? {} : { now })
		} catch {
			return null
		}
	}

	/** 迁移未收敛时一律不拨号：access 的任何记录都还没有被确认发布过。 */
	get converged() {
		return this.upgrade?.state === 'converged'
	}

	/**
	 * 何时允许拨号：迁移已收敛；全新 profile 只有 billing 已落盘商业路由时才放行。
	 */
	startDialer(record) {
		if (this.closed || !this.converged || !record?.id) return
		// Free 首次 Claim 形成的商业路由也要能起链：是否真的解锁由 billing.canRelay 决定。
		if (this.everPublished === false && !this.billing?.connection?.(record.id)?.routeId) return
		this.dialer.start(record)
	}

	stopDialer(id) {
		this.dialer.stop(id)
	}

	/** 启动时逐个恢复已配对设备的中继连接（access 不可用即静默只直连）。 */
	resumeDialers() {
		for (const record of this.pairings.list()) if (record.phoneKey) {
			this.startDialer(record)
			// 重启后先刷新一次权益，购买解锁的 paused 商业路由才能重新起拨。
			void Promise.resolve(this.billing?.sync?.(record.id, { attach: true })).catch(() => {})
		}
	}

	/** 系统唤醒后立即重连所有非终态拨号链并探测可能半开的活跃会话。 */
	reconnectDialers() {
		if (this.closed || !this.converged) {
			return { ok: true, reconnected: 0, probed: 0, started: 0 }
		}
		return this.dialer?.reconnectAll?.() ?? { ok: true, reconnected: 0, probed: 0, started: 0 }
	}

	async revoke(id) {
		// 入口立即进入内存撤销闸门并持续到配对删除完毕，消除入队前直连重连窗口。
		this.revoking.add(id)
		this.stopDialer(id)
		this.active.get(id)?.terminate()
		try {
			// 撤销持久化失败、冻结或控制器已停止必须阻断后续删除副作用；绝不吞错继续删本地记录。
			if (this.controller) {
				const status = await this.controller.revokePairing(id)
				if (status === undefined) throw new Error('Relay controller stopped before revocation could be persisted')
			}
			this.bridge.push?.revoke(id)
			this.pairings.revoke(id)
			this.bridge.attachmentUploads.revoke(id)
			this.bridge.push?.flushRevocations()
			this.stopDialer(id)
			this.active.get(id)?.terminate()
			this.highest.delete(id)
		} finally {
			this.revoking.delete(id)
		}
	}

	/** 本次激活的 P0 授权投影；迁移未收敛/access 不可读时不下发。 */
	authorization(pairId, phoneKey) {
		if (!this.converged) return null
		try {
			// 一次 verify 快照同时用于 access.phoneKey 核对与授权投影。
			return relayAccessActivation(this.access.verify(), pairId, { now: Date.now(),
				reachability: this.controller?.reachabilityFor(pairId), phoneKey })
		} catch { return null }
	}

	async stop() {
		this.closed = true
		const controllerStop = this.controller?.stop?.()
		this.dialer.stopAll()
		for (const socket of this.candidates) socket.terminate()
		for (const socket of this.active.values()) socket.terminate()
		try { await controllerStop } catch { /* shutdown best effort */ }
		this.billing?.close?.()
	}
}
