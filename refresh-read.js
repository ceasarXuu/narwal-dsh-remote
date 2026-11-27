// 已认证直连候选连接上的只读今日用量协议（task-16）。
//
// 约束来源：v2 激活会接管该配对的前台业务通道（`relay-v2.js` 在收
// `activate` 时 `attach(..., false)` 并 terminate 旧 adapter）。所以手机后台
// 唤醒不能用 activate 读用量。这里给「已认证、尚未激活的直连候选」一条
// 单发单收的只读通道：
//
//   手机 -> { type: 'refreshRead', day: { start, end } }
//   桌面 -> { type: 'refreshUsage', ok: true,  value: { totalTokens } }
//        -> { type: 'refreshUsage', ok: false, error: { code, message } }
//
// 只在控制阶段（Noise 握手完成、尚未 activate）受理，读完立即关闭 socket，
// 因此该候选永久失去 activate 资格，前台通道与代际不受影响。

export const REFRESH_READ_TYPE = 'refreshRead'
export const REFRESH_REPLY_TYPE = 'refreshUsage'

/**
 * 已公布的错误码白名单 + 每条码对应的固定短消息。
 * 绝不把内部 error.message 透传给手机：那可能带路径/内部标识且长度无界。
 *
 * `narwal/refresh-timeout` 是读取超时的独立语义：桥超时必须由**一帧错误**表达，
 * 而不是静默断线——否则手机侧只能看到断线，会把「桥读取超时」误判成网络故障。
 */
const ERROR_MESSAGES = new Map([
	['gateway/bad-request', 'Expected today\'s local calendar day'],
	['narwal/token-usage-unavailable', 'Daily token usage is unavailable'],
	['narwal/refresh-unsupported', 'Refresh read is not available'],
	['narwal/refresh-timeout', 'Refresh read timed out'],
])
const FALLBACK_CODE = 'narwal/token-usage-unavailable'
const MAX_REPLY_TEXT = 72

const DAY_KEYS = ['start', 'end']

/**
 * 能力只对「已认证 + session 模式 + 直连」的候选公布。
 * relay 与 pair 阶段都不公布，手机因此无需向旧桥试探未知帧。
 */
export function refreshCapability(mode, transport) {
	return mode === 'session' && transport === 'wifi'
}

const badRequest = () => Object.assign(new Error('Expected today\'s local calendar day'), { code: 'gateway/bad-request' })
const unavailable = () => Object.assign(new Error('Daily token usage is unavailable'), { code: 'narwal/token-usage-unavailable' })
export const unsupported = () => Object.assign(new Error('Refresh read is not available'), { code: 'narwal/refresh-unsupported' })
export const refreshTimeout = () => Object.assign(new Error('Refresh read timed out'), { code: 'narwal/refresh-timeout' })

function localDay(now) {
	const start = new Date(now)
	start.setHours(0, 0, 0, 0)
	const end = new Date(start)
	end.setDate(end.getDate() + 1)
	return { start: start.getTime(), end: end.getTime() }
}

/**
 * 只接受「真正的今天」这一个窗口：本地自然日，按本地日历推进一天，
 * 因此夏令时切换日（23 或 25 小时）自然通过，而任何历史/未来/被平移的
 * 区间都被拒绝。窗口不是数据端点，不能用来取任意历史日期。
 *
 * 跨时区：手机与桌面不在同一本地日时，两边算出的窗口必然不相等，这里一律
 * `gateway/bad-request`。**绝不替手机换算成桌面今天，也不回退到最近的可用
 * 区间**。手机侧据此显示「状态待同步」，而不是把所有指标显示成 0。
 */
export function refreshDay(value, now = Date.now()) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest()
	const keys = Object.keys(value)
	if (keys.length !== DAY_KEYS.length || !DAY_KEYS.every(key => keys.includes(key))) throw badRequest()
	const { start, end } = value
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw badRequest()
	const today = localDay(now)
	if (start !== today.start || end !== today.end) throw badRequest()
	return { start, end }
}

/** 只接受真实的非负安全整数用量；缺失/畸形一律显式失败，绝不解释成 0。 */
export function refreshReply(value) {
	const totalTokens = value?.totalTokens
	if (!Number.isSafeInteger(totalTokens) || totalTokens < 0) throw unavailable()
	return { type: REFRESH_REPLY_TYPE, ok: true, value: { totalTokens } }
}

export function refreshError(error) {
	const code = typeof error?.code === 'string' && ERROR_MESSAGES.has(error.code) ? error.code : FALLBACK_CODE
	// 固定文案：不拼接、不截断任何内部 message（截断后仍会漏出路径/标识前缀）。
	const message = ERROR_MESSAGES.get(code).slice(0, MAX_REPLY_TEXT)
	return { type: REFRESH_REPLY_TYPE, ok: false, error: { code, message } }
}

/**
 * 候选上的单次只读：原子占位 → 校验今天 → 调用既有 TodayTokenUsage → 回复前
 * 重新核对配对身份与 socket。任何一步失败都只给显式错误。
 */
export class RefreshReader {
	constructor(bridge) {
		this.bridge = bridge
	}

	async read({ day, stillPaired, isOpen }) {
		const window = refreshDay(day)
		if (!stillPaired()) throw unsupported()
		const usage = this.bridge.todayTokenUsage
		if (!usage || typeof usage.read !== 'function') throw unsupported()
		const value = await usage.read(window)
		// 读取是异步的：回复前重新核对配对未撤销、身份未变、socket 仍打开。
		if (!stillPaired() || !isOpen()) throw unsupported()
		return refreshReply(value)
	}
}
