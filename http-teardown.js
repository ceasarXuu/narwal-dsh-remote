/**
 * 在写响应的收尾门闩。
 *
 * 自更新路径下桥会被卸载，而 `/plugin-update` 的 202 正是在那一刻要发出去的响应体。
 * 旧实现无条件 `closeAllConnections()`，把还没写完的响应一起砍掉，面板只看到网络错误。
 *
 * 正确顺序是：`server.close()`（不再接受新连接）→ `closeIdleConnections()`（只收空闲
 * 的）→ 等未完成的响应真正写完（有兜底超时，绝不能让一次卸载卡死）→ 最后才
 * `closeAllConnections()`。
 *
 * 这里有两个容易写错的细节：
 * 1. **一个响应只结算一次**。`finish` 与 `close` 都会到，两个都减计数就会把「还剩两个
 *    在写」的等待提前放行，第二个响应随后被 `closeAllConnections()` 掐断。
 * 2. **判据是 `writableFinished`，不是 `writableEnded`**。`end()` 只是「不再写」，
 *    内核还没把最后一段刷出去；此时提前放行同样会截断响应体。
 */

const DEFAULT_GRACE = 1_000

/**
 * 跟踪一个 HTTP 服务上未完成的响应。
 * @param options.graceMs 等待在写响应的上限；超时就不再等。
 */
export function createResponseDrain(options = {}) {
	const { graceMs = DEFAULT_GRACE } = options
	/** 已挂上、尚未真正写完的响应。 */
	const inflight = new Set()
	/** 每个响应只允许结算一次：`finish` 与 `close` 会先后到达。 */
	const settled = new WeakSet()
	/** 第一个请求真的到达时 resolve，供测试/诊断同步。 */
	let arrived
	let arrival = new Promise(done => { arrived = done })

	/** 挂到服务上：每个响应用完自动移出集合。 */
	const track = (_req, res) => {
		arrived?.()
		arrived = undefined
		inflight.add(res)
		const settle = () => {
			/* 幂等：重复事件不许重复扣减等待计数。 */
			if (settled.has(res)) return
			settled.add(res)
			inflight.delete(res)
		}
		res.once('finish', settle)
		res.once('close', settle)
		/* 新的一轮请求到来时重置到达信号。 */
		return res
	}

	/** 这个响应是否已经真的写完了（可安全断开）。 */
	const written = res => Boolean(res.writableFinished || res.destroyed)

	/**
	 * 等所有在写响应收尾；没有在写的就立即返回。
	 *
	 * 每轮结算完再看一次集合：`server.close()` 之后已建立的 keep-alive 连接仍可能再发
	 * 一个请求（并发的第二个 `apply` 就是这种形态），它同样必须发完。总时长仍受
	 * `graceMs` 约束，卸载不会被卡死。
	 */
	const drain = () => {
		if (!inflight.size) return Promise.resolve()
		return new Promise((resolve) => {
			let timer
			let done = false
			let cleanups = []
			const finish = () => {
				if (done) return
				done = true
				clearTimeout(timer)
				for (const off of cleanups) off()
				cleanups = []
				resolve()
			}
			timer = setTimeout(finish, graceMs)
			timer.unref?.()

			/* 一轮：等当前这批结算，再决定要不要继续下一轮。 */
			const round = () => {
				const pending = [...inflight]
				if (!pending.length) return finish()
				let left = pending.length
				const one = () => {
					left -= 1
					if (left > 0) return
					if (done) return
					for (const off of cleanups) off()
					cleanups = []
					/* 新的请求可能在这一轮里到达：继续等它们。 */
					round()
				}
				for (const res of pending) {
					/* 已经写完或已断开的响应不必再等。 */
					if (written(res)) { one(); continue }
					const settle = () => { if (!written(res)) return; one() }
					res.once('finish', settle)
					res.once('close', settle)
					cleanups.push(() => {
						res.off('finish', settle)
						res.off('close', settle)
					})
				}
			}
			round()
		})
	}

	return {
		track,
		drain,
		pending: () => inflight.size,
		/** 下一次请求到达（测试用）。 */
		nextArrival: () => arrival,
	}
}
