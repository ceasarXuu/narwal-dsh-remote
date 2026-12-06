// 中继拨号器（从 relay-v2.js 抽出的重连逻辑）。
//
// D2-A 的选路不再看配对记录：format 3 的 `pairings.json` 只有身份与设备白名单字段，
// 任何 host token/resume 都在独立的 access-v1 记录里。拨号前必须逐次读取并校验 access，
// 缺记录、水位不符或损坏一律视为「该设备的中继不可用」，只保留 Noise 直连。
//
// 这里只承接旧 v2 的 legacy 归档（origin + host 凭据 + 到期时间）。现代 access
// 路线（v3 HTTP 客户端、route 下发）属于 D2-B，届时在此增加 route 分支即可，而不是
// 在配对记录里重新塞回凭据。
import { PAIR_ID } from './relay-pairing-store.js'

const TOKEN = /^[0-9a-f]{64}$/
const HEALTHY_MS = 20_000

/** 持久 origin（https/http）→ 拨号 origin（wss/ws），路径固定 /v2/ws/host。 */
export function relaySocketUrl(origin) {
	const url = new URL(origin)
	url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:'
	const socket = new URL(url.origin)
	socket.pathname = '/v2/ws/host'
	return socket
}

/**
 * 按独立 access 记录选出这次拨号的目标。
 *
 * 返回 null 表示「没有可用路线」：access 缺失/损坏、设备未绑定同一 phoneKey、
 * 开关关闭、凭据不完整或已过期。绝不回退到配对记录里的旧 `relay` 字段。
 */
export function selectDialTarget(access, record, now = Date.now()) {
	if (!access || !record || !PAIR_ID.test(record.id ?? '') || !TOKEN.test(record.phoneKey ?? '')) return null
	const device = access.devices?.[record.id]
	// 设备身份必须以持久绑定为准：领取流程先写 access 再交付历史凭据。
	if (!device || device.phoneKey !== record.phoneKey) return null
	if (device.allowRelay !== true) return null
	const legacy = device.legacy
	if (!legacy || !TOKEN.test(legacy.hostToken) || !TOKEN.test(legacy.hostResume)) return null
	if (!Number.isSafeInteger(legacy.expiresAt) || legacy.expiresAt <= now) return null
	return {
		kind: 'legacy', origin: legacy.origin, url: relaySocketUrl(legacy.origin),
		token: legacy.hostToken, resume: legacy.hostResume, expiresAt: legacy.expiresAt,
	}
}

/**
 * 每个配对一条重连链：指数退避 + Retry-After，鉴权失败（401/403/4003/4005）即终止。
 * 目标逐次从 access 现读，access 在他处被修复/轮换后下一次尝试自然换路。
 */
export class RelayDialer {
	/** `readAccess()` 返回已校验的 access 状态或 null（缺失/损坏一律视为中继暂停）。 */
	constructor({ bridge, pairings, readAccess, accept, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
		this.bridge = bridge
		this.pairings = pairings
		this.readAccess = readAccess
		this.accept = accept
		// 可控时钟/调度：测试要断言「第二次拨号实际发生在 Retry-After 之后」，不能用等待。
		this.now = now
		this.schedule = schedule
		this.cancel = cancel
		this.entries = new Map()
		this.closed = false
	}

	#pairings() {
		return typeof this.pairings === 'function' ? this.pairings() : this.pairings
	}

	#target(record) {
		try {
			return selectDialTarget(this.readAccess(), record, this.now())
		} catch {
			// access 损坏 = 中继暂停，不是进程错误：只让这条重连链停在这里。
			return null
		}
	}

	start(record) {
		if (this.closed || !record?.id) return
		const existing = this.entries.get(record.id)
		// 终态条目（鉴权失败/已吊销）必须允许重新起链：否则一次 401 会把这台设备
		// 永久钉在「不再拨号」，即使授权后来被修好。
		if (existing && !existing.terminal) return
		if (existing) this.stop(record.id)
		if (!this.#target(record)) return
		const entry = { attempts: 0, socket: null, timer: null, healthy: null, terminal: false }
		this.entries.set(record.id, entry)
		const retry = ({ quick = false, retryAfterMs = 0 } = {}) => {
			if (this.closed || entry.terminal || entry.timer) return
			if (!this.#target(record)) return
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
			if (!target || target.expiresAt <= this.now()) return
			let socket
			try {
				socket = new this.bridge.deps.WS(target.url, {
					headers: { authorization: `Bearer ${target.token}`, 'x-narwal-relay-resume': target.resume },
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
			// 握手成功的回执只用于「立刻重连」判定；健康计时在 open 时已挂上。
			socket.once('open', () => {
				entry.healthy = this.schedule(() => { entry.attempts = 0 }, HEALTHY_MS)
				entry.healthy?.unref?.()
				try {
					this.accept(socket, 'session', record, 'relay', () => {
						activated = true
						entry.attempts = 0
					})
				} catch { socket.terminate() }
			})
			socket.once('close', (code, reason) => {
				if (entry.healthy) this.cancel(entry.healthy)
				entry.socket = null
				if (code === 4003 || code === 4005) entry.terminal = true
				retry({ quick: activated || code === 1000 || (code === 4000 && reason?.toString() === 'peer_left'), retryAfterMs })
			})
		}
		dial()
	}

	/** 停止单个设备的拨号链并清掉已排队的重试（`stopAll()` 只是遍历它）。 */
	stop(id) {
		const entry = this.entries.get(id)
		if (!entry) return
		this.entries.delete(id)
		entry.terminal = true
		entry.delay = undefined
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
