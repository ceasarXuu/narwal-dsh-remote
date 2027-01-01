// 中继拨号器（从 relay-v2.js 抽出的重连逻辑）。
//
// 选路只看独立 access-v1 记录：format 3 的 `pairings.json` 没有 host 凭据。
// - v3（D2-B）：`selectedRoute=access` + 独立路由实体，用 `desktopToken` 与
//   `X-Narwal-Route-Id` 拨 `/v3/ws/host`，**省略** resume 头；
// - 旧 v2：设备 `legacy` 归档，用 host token + resume 头拨 `/v2/ws/host`。
// 缺记录、损坏、总开关关闭、设备开关关闭、路线过期/非 active 一律视为「这条设备暂不
// 拨中继」，只保留 Noise 直连，绝不回退到配对记录里的旧 `relay` 字段。
import { PAIR_ID } from './relay-pairing-store.js'

const TOKEN = /^[0-9a-f]{64}$/
const ROUTE_ID = /^[0-9a-f]{32}$/
const HEALTHY_MS = 20_000
const dialTargetKey = t => t ? (t.kind === 'access' ? `access:${t.origin}:${t.routeId}:${t.token}` : `legacy:${t.origin}:${t.token}`) : null

/** 持久 origin（https/http）→ 拨号 origin（wss/ws）；路径默认旧 v2 host。 */
export function relaySocketUrl(origin, path = '/v2/ws/host') {
	const url = new URL(origin)
	url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:'
	const socket = new URL(url.origin)
	socket.pathname = path
	return socket
}

/** 账户桌面凭据 + 路由归属齐全才允许 v3 拨号（任一项不满足都只直连）。 */
function accessTarget(access, record, device, now, canRelay) {
	if (access?.policy?.enabled !== true || device.allowRelay !== true) return null
	const selected = device.selectedRoute
	if (selected?.kind !== 'access') return null
	const route = access.accessRoutes?.[selected.routeId]
	if (!route || route.routeId !== selected.routeId || route.origin !== selected.origin) return null
	// Free 首次 Claim 落盘是 paused；购买解锁后（canRelay）同一路由必须可起拨。
	const pendingUnlock = route.remoteState === 'paused' && canRelay === true
	if (route.remoteState !== 'active' && !pendingUnlock) return null
	if (!Number.isSafeInteger(route.expiresAt) || route.expiresAt <= now) return null
	const account = access.accountsByOrigin?.[route.origin]
	if (!account || account.ownerId !== route.ownerId || account.relayDesktopId !== route.relayDesktopId) return null
	if (account.verificationState !== 'verified' || !TOKEN.test(account.desktopToken ?? '')) return null
	return {
		kind: 'access', origin: route.origin, url: relaySocketUrl(route.origin, '/v3/ws/host'),
		token: account.desktopToken, routeId: route.routeId, expiresAt: route.expiresAt, pendingUnlock,
	}
}

/** 旧 v2 归档：总开关与设备开关同时打开才拨号，凭据仍来自 access 而不是配对记录。 */
function legacyTarget(access, device, now) {
	if (access?.policy?.enabled !== true || device.allowRelay !== true) return null
	const legacy = device.legacy
	if (!legacy || !TOKEN.test(legacy.hostToken) || !TOKEN.test(legacy.hostResume)) return null
	if (!Number.isSafeInteger(legacy.expiresAt) || legacy.expiresAt <= now) return null
	return {
		kind: 'legacy', origin: legacy.origin, url: relaySocketUrl(legacy.origin),
		token: legacy.hostToken, resume: legacy.hostResume, expiresAt: legacy.expiresAt,
	}
}

/**
 * 按独立 access 记录选出这次拨号的目标。
 *
 * 返回 null 表示「没有可用路线」：access 缺失/损坏、设备未绑定同一 phoneKey、
 * 总开关或设备开关关闭、凭据不完整或已过期。
 */
export function selectDialTarget(access, record, now = Date.now(), { canRelay = false } = {}) {
	if (!access || !record || !PAIR_ID.test(record.id ?? '') || !TOKEN.test(record.phoneKey ?? '')) return null
	const device = access.devices?.[record.id]
	// 设备身份必须以持久绑定为准：领取流程先写 access 再交付历史凭据。
	if (!device || device.phoneKey !== record.phoneKey) return null
	const selected = device.selectedRoute
	// 选中 v3 后即使路线 revoked/过期也绝不回退旧 v2；只有显式选中 legacy 才拨 v2。
	if (selected?.kind === 'access') return accessTarget(access, record, device, now, canRelay)
	if (selected?.kind === 'legacy') return legacyTarget(access, device, now)
	return null
}

/** 只给面板/诊断用的脱敏视图：绝不返回 token/resume。 */
export function describeDialTarget(target) {
	if (!target) return null
	return { kind: target.kind, origin: target.origin, expiresAt: target.expiresAt,
		...(target.routeId ? { routeId: target.routeId } : {}) }
}

/**
 * 每个配对一条重连链：指数退避 + Retry-After，鉴权失败（401/403/4003/4005）即终止。
 * 目标逐次从 access 现读，access 在他处被修复/轮换后下一次尝试自然换路。
 */
export class RelayDialer {
	/** `readAccess()` 返回已校验的 access 状态或 null（缺失/损坏一律视为中继暂停）。 */
	constructor({ bridge, pairings, readAccess, accept, now = Date.now, schedule = setTimeout, cancel = clearTimeout,
		canDial = () => true, canRelay = () => false }) {
		this.bridge = bridge
		this.pairings = pairings
		this.readAccess = readAccess
		this.accept = accept
		// 可控时钟/调度：测试要断言「第二次拨号实际发生在 Retry-After 之后」，不能用等待。
		this.now = now
		this.schedule = schedule
		this.cancel = cancel
		this.canDial = canDial
		this.canRelay = canRelay
		this.entries = new Map()
		this.closed = false
	}

	#pairings() {
		return typeof this.pairings === 'function' ? this.pairings() : this.pairings
	}

	#allowed() { try { return this.canDial() === true } catch { return false } }

	#target(record) {
		// 每次重试/实际拨号都复查收敛闸门；冻结后不再建立新连接。
		if (!this.#allowed()) return null
		try {
			let canRelay = false
			try { canRelay = this.canRelay(record.id) === true } catch { canRelay = false }
			return selectDialTarget(this.readAccess(), record, this.now(), { canRelay })
		} catch {
			// access 损坏 = 中继暂停，不是进程错误：只让这条重连链停在这里。
			return null
		}
	}

	start(record) {
		if (this.closed || !record?.id) return
		const target = this.#target(record)
		const nextKey = dialTargetKey(target)
		const existing = this.entries.get(record.id)
		// 终态条目或拨号路由/凭据已切换（如跨账号恢复轮换出新 route_B）时必须停止旧链重拨，
		// 防止桌面端继续停留在旧 route_A 等待队列长达 2 分钟（R6-03）。
		if (existing && !existing.terminal && nextKey && existing.targetKey === nextKey) return
		if (existing) this.stop(record.id)
		if (!target) return
		const entry = {
			attempts: 0,
			socket: null,
			timer: null,
			healthy: null,
			terminal: false,
			targetKey: nextKey,
			activated: false,
			quickReconnect: false,
			dialNow: null,
			cancelProbe: null,
		}
		this.entries.set(record.id, entry)
		const retry = ({ quick = false, retryAfterMs = 0 } = {}) => {
			if (this.closed || entry.terminal || entry.timer) return
			if (!this.#target(record)) {
				entry.terminal = true
				if (this.entries.get(record.id) === entry) this.entries.delete(record.id)
				return
			}
			const ceiling = quick ? 250 : Math.min(1_000 * 2 ** Math.min(entry.attempts++, 6), 60_000)
			const backoff = Math.random() * ceiling
			const delay = retryAfterMs ? Math.max(backoff, retryAfterMs + Math.random() * 150) : backoff
			entry.delay = Math.max(25, delay)
			const handle = this.schedule(() => {
				entry.timer = null
				dial()
			}, Math.max(25, delay))
			handle?.unref?.()
			entry.timer = handle
		}
		const dial = () => {
			const pairings = this.#pairings()
			if (this.closed || entry.terminal || !pairings?.paired(record.id)) return
			const target = this.#target(record)
			if (!target || target.expiresAt <= this.now()) {
				entry.terminal = true
				if (this.entries.get(record.id) === entry) this.entries.delete(record.id)
				return
			}
			entry.targetKey = dialTargetKey(target)
			entry.activated = false
			entry.quickReconnect = false
			let socket
			try {
				socket = new this.bridge.deps.WS(target.url, {
					// v3 Host 用桌面凭据 + 路线头；resume 只属于旧 v2 phone 角色，绝不能带上。
					headers: target.kind === 'access'
						? { authorization: `Bearer ${target.token}`, 'x-narwal-route-id': target.routeId }
						: { authorization: `Bearer ${target.token}`, 'x-narwal-relay-resume': target.resume },
					maxPayload: 65535, maxFragments: 8, maxBufferedChunks: 128, maxPendingAutoPongs: 8,
					perMessageDeflate: false, handshakeTimeout: 5_000,
				})
			} catch { return retry() }
			entry.socket = socket
			let activated = false
			let retryAfterMs = 0
			socket.on('error', () => { /* close schedules retry */ })
			socket.on('unexpected-response', (_request, response) => {
				// 已准备但尚未解锁的商业路由：403/401 只表示 Relay 还没解锁，不能永久停链。
				if ((response.statusCode === 401 || response.statusCode === 403) && !target.pendingUnlock) entry.terminal = true
				const retryAfter = response.headers['retry-after']
				if (response.statusCode === 429 && typeof retryAfter === 'string' && /^[0-9]{1,5}$/.test(retryAfter)) {
					retryAfterMs = Number(retryAfter) * 1_000
				}
				response.resume()
				socket.terminate()
			})
			// 握手成功的回执只用于「立刻重连」判定；健康计时在 open 时已挂上。
			socket.once('open', () => {
				entry.healthy = this.schedule(() => { entry.attempts = 0 }, HEALTHY_MS)
				entry.healthy?.unref?.()
				try {
					this.accept(socket, 'session', record, 'relay', () => {
						activated = true
						entry.activated = true
						entry.attempts = 0
					})
				} catch { socket.terminate() }
			})
			socket.once('close', (code, reason) => {
				if (entry.healthy) this.cancel(entry.healthy)
				entry.healthy = null
				const quickWake = entry.quickReconnect
				if (entry.socket === socket) {
					entry.cancelProbe?.()
					entry.socket = null
					entry.activated = false
					entry.quickReconnect = false
				}
				if ((code === 4003 || code === 4005) && !target.pendingUnlock) entry.terminal = true
				retry({ quick: activated || quickWake || code === 1000 || (code === 4000 && reason?.toString() === 'peer_left'), retryAfterMs })
			})
		}
		entry.dialNow = dial
		dial()
	}

	/**
	 * 系统唤醒后立即恢复所有非终态拨号链：
	 * - 正在退避等待的链：取消退避计时器并立刻重拨；
	 * - 尚未完成激活（waiting/connecting）的 socket：直接断开以触发快速重连；
	 * - 已激活的活跃会话：发送单次 WS ping 探测，收到 pong/message/close 则保留，超时则断开重连；
	 * - 尚未建立拨号链的已配对设备：补齐启动。
	 */
	reconnectAll({ probeTimeoutMs = 3_000 } = {}) {
		if (this.closed || !this.#allowed()) {
			return { ok: true, reconnected: 0, probed: 0, started: 0 }
		}
		let reconnected = 0
		let probed = 0
		let started = 0
		for (const entry of [...this.entries.values()]) {
			if (entry.terminal) continue
			entry.attempts = 0
			if (entry.timer !== null) {
				this.cancel(entry.timer)
				entry.timer = null
				entry.cancelProbe?.()
				entry.dialNow?.()
				reconnected += 1
				continue
			}
			const socket = entry.socket
			if (!socket) continue
			if (!entry.activated) {
				entry.cancelProbe?.()
				entry.quickReconnect = true
				try { socket.terminate() } catch { /* already gone */ }
				reconnected += 1
				continue
			}
			if (typeof socket.ping === 'function' && socket.readyState === 1) {
				entry.cancelProbe?.()
				let settled = false
				let timer = null
				const off = (event, handler) => {
					if (typeof socket.off === 'function') socket.off(event, handler)
					else if (typeof socket.removeListener === 'function') socket.removeListener(event, handler)
				}
				const onAlive = () => cleanup()
				const cleanup = () => {
					if (settled) return
					settled = true
					if (timer !== null) {
						this.cancel(timer)
						timer = null
					}
					off('pong', onAlive)
					off('message', onAlive)
					off('close', onAlive)
					if (entry.cancelProbe === cleanup) entry.cancelProbe = null
				}
				entry.cancelProbe = cleanup
				socket.on('pong', onAlive)
				socket.on('message', onAlive)
				socket.once('close', onAlive)
				timer = this.schedule(() => {
					if (settled) return
					cleanup()
					if (this.closed || entry.terminal || entry.socket !== socket) return
					entry.quickReconnect = true
					try { socket.terminate() } catch { /* already gone */ }
				}, probeTimeoutMs)
				timer?.unref?.()
				try {
					socket.ping()
				} catch {
					cleanup()
					if (!this.closed && !entry.terminal && entry.socket === socket) {
						entry.quickReconnect = true
						try { socket.terminate() } catch { /* already gone */ }
					}
				}
				probed += 1
			}
		}
		for (const record of this.#pairings()?.list?.() ?? []) {
			if (!record?.id || !record.phoneKey || this.entries.has(record.id)) continue
			const before = this.entries.size
			this.start(record)
			if (this.entries.has(record.id) && this.entries.size > before) started += 1
		}
		return { ok: true, reconnected, probed, started }
	}

	/** 停止单个设备的拨号链并清掉已排队的重试（`stopAll()` 只是遍历它）。 */
	stop(id) {
		const entry = this.entries.get(id)
		if (!entry) return
		this.entries.delete(id)
		entry.terminal = true
		entry.delay = undefined
		entry.cancelProbe?.()
		if (entry.timer !== null) this.cancel(entry.timer)
		if (entry.healthy) this.cancel(entry.healthy)
		entry.timer = null
		entry.healthy = null
		entry.socket?.terminate()
	}

	stopAll() {
		this.closed = true
		for (const id of [...this.entries.keys()]) this.stop(id)
	}
}

export { ROUTE_ID }
