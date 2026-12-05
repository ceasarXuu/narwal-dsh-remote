/**
 * 自动**检查**的排程。
 *
 * 插件不再自动安装任何东西：排程只调用 `controller.check()`，把「有新版本」写进
 * 状态供面板展示；是否热切换、是否去 DSH 插件管理更新，都由用户决定。
 *
 * 单独成文件是为了能直接测：这里曾经有两个排程入口（启动时一次 + 面板开关
 * `onState` 又一次），而 `checkForUpdate` 的 finally 无条件覆盖句柄，于是开关为
 * true 时每来一次状态通知就多排一条 30s 计时器，检查链越叠越多、关掉开关也停不下来。
 *
 * 现在的契约：**全局只有一个定时器句柄**，并且
 * - `arm()` 在「已停止 / 已排程 / 正在检查 / 开关关着 / 没有控制器」时一律拒绝；
 * - `run()` 开跑先交出句柄，结束后只在「仍在运行」时补**一个**长周期句柄；
 * - `disarm()` 立刻生效，不必等这一轮走完。
 */
export const FIRST_CHECK_DELAY = 30_000
export const UPDATE_INTERVAL = 6 * 60 * 60_000

export function createUpdateScheduler(options) {
	const {
		controller, log = () => {}, isStopped = () => false,
		setTimer = (fn, ms) => setTimeout(fn, ms),
		clearTimer = handle => clearTimeout(handle),
		unref = timer => { timer?.unref?.(); return timer },
		firstDelay = FIRST_CHECK_DELAY, interval = UPDATE_INTERVAL,
	} = options
	let timer
	let checking = false

	const disarm = () => {
		if (timer !== undefined) clearTimer(timer)
		timer = undefined
	}

	/** @returns 是否真的排上了。 */
	const arm = () => {
		if (isStopped() || timer !== undefined || checking || !controller) return false
		if (!controller.snapshot().autoUpdate) return false
		timer = unref(setTimer(() => { void run() }, firstDelay))
		return true
	}

	/** 开关按「当下」读：面板可能在排程与开跑之间把它关掉。 */
	function enabled() {
		try {
			return controller.snapshot().autoUpdate === true
		} catch {
			/* 快照读不到时按关闭处理：宁可少查一次，也不要在用户关掉后还去请求发布渠道。 */
			return false
		}
	}

	/**
	 * 按**当下**的生效值对齐排程：开着就补排，关着就立刻取消。
	 *
	 * `onState` 背后的开关值来自一次状态通知；Cordis 的 volatile 配置变化不会先产生
	 * 一条状态通知，所以那条路径必须显式调用这里。`arm()` 自己会拒绝重复排程，
	 * 因此这里反复调用也不会叠出第二条检查链。
	 */
	const sync = () => {
		if (enabled()) return arm()
		disarm()
		return false
	}

	async function run() {
		disarm()
		if (isStopped() || checking || !controller) return
		if (!enabled()) {
			/* 运行期被面板关掉：保持静默，等它再打开时由 `arm()` 重新排程。 */
			log('automatic Narwal update checks are off')
			return
		}
		checking = true
		try {
			await controller.check(false, undefined, () => !isStopped() && enabled())
		} catch (error) {
			log('runtime update check failed', error)
		} finally {
			checking = false
			/*
			 * 结算时按**当下**生效的开关决定要不要重挂长周期句柄。
			 *
			 * 以前这里无条件挂 6h：检查等待期间用户关掉开关并 `sync()`，`sync()` 看见
			 * `checking` 就什么都没做；结算却照样把 6h 句柄装回去。结果是「开关已关，
			 * 但排程里有句柄」，用户再打开时 `arm()` 被这个旧句柄挡住，30 秒首检丢失，
			 * 只能等 6 小时后的那一轮。开关关着就什么都不挂，交给 `arm()`/`sync()` 重排。
			 */
			if (isStopped() || !enabled()) {
				if (!isStopped()) log('automatic Narwal update checks are off')
				return
			}
			disarm()
			timer = unref(setTimer(() => { void run() }, interval))
		}
	}

	return {
		arm,
		disarm,
		run,
		sync,
		/**
		 * 面板状态变化：按**生效**值对齐。
		 *
		 * 契约里有两条容易踩的线：
		 * - 传进来的是生效值（显式 Cordis > 持久值 > 默认开）。调用方可以直接给
		 *   `autoUpdateEffective`，也可以把它包成 `autoUpdate`；两者都在时**只认**
		 *   `autoUpdateEffective`。拿持久原始值判「关」会让「持久 false + 配置 true」
		 *   的启动永远排不上检查；
		 * - 两条字段都没有时按当下快照对齐，绝不用缺失的字段去取消定时器。
		 */
		onState(state) {
			const effective = typeof state?.autoUpdateEffective === 'boolean'
				? state.autoUpdateEffective
				: typeof state?.autoUpdate === 'boolean' ? state.autoUpdate : undefined
			if (effective === undefined) {
				sync()
				return
			}
			if (!effective) {
				disarm()
				return
			}
			arm()
		},
		/** 测试观察用。 */
		pending() {
			return timer !== undefined
		},
		busy() {
			return checking
		},
	}
}
