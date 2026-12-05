/**
 * 「先写完 202、再启动热切换」的闸门。
 *
 * 热切换会停掉当前桥：响应还没发出去就换运行时，客户端只会看到一个被截断的请求，
 * 用户也不知道更新到底有没有开始。所以启动必须由**调用方**显式放行，且放行条件只有
 * 一条——那一次响应真的 finish 了。
 *
 * 这个状态机单独成文件，是因为它有两条容易写错的不变式：
 * - `abort()` 之后绝不启动（强行启动 = 截断一条还没写完的响应）；
 * - `abort()` 必须同时**打开闸门**让任务结算，否则 `settled()` 永远挂起、`busy()`
 *   永远为真，桥再也受理不了下一次更新。
 */

/**
 * 放行期限。正常路径下 HTTP 层在响应 finish 时立即放行；到期仍未放行视为响应没发出去。
 */
export const DEFERRED_START_LIMIT = 2_000

/**
 * @param options.limit 放行期限（毫秒）。
 * @param options.onRelease 真正放行时回调（此时才允许启动）。
 * @param options.onAbandon 放弃时回调，参数是原因；调用方据此收敛事务状态。
 * @param options.setTimer / clearTimer 可注入的计时器（测试用假时钟）。
 */
export function createStartGate(options = {}) {
	const {
		limit = DEFERRED_START_LIMIT,
		onRelease = () => {},
		onAbandon = () => {},
		setTimer = (fn, ms) => setTimeout(fn, ms),
		clearTimer = handle => clearTimeout(handle),
	} = options
	let release
	const opened = new Promise((resolve) => { release = resolve })
	let started = false
	let abandoned = false
	let timer
	const settle = () => {
		if (timer === undefined) return
		clearTimer(timer)
		timer = undefined
	}
	/** 调用方确认响应已经写完：这才允许启动。 */
	const start = () => {
		if (started || abandoned) return false
		started = true
		settle()
		release()
		onRelease()
		return true
	}
	/** 响应写不出去了：放弃，并且照样打开闸门让任务结算（任务会看到 released() 为 false）。 */
	const abort = (reason = 'the response was not delivered') => {
		if (started || abandoned) return false
		abandoned = true
		settle()
		release()
		onAbandon(reason)
		return true
	}
	timer = setTimer(() => abort('the response never finished'), limit)
	timer?.unref?.()
	return {
		/** 任务等这一枪再动手；`released()` 决定动手还是直接结算。 */
		opened,
		start,
		abort,
		/** 同步状态：`activate` 入口据此再核一次，绝不启动一个还没发完的响应。 */
		released: () => started && !abandoned,
		abandoned: () => abandoned,
	}
}
