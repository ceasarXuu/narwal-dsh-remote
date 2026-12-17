import { readFileSync } from 'node:fs'

import { createCompatClient } from './plugin-compat.js'
import { newerVersion } from './runtime-updates.js'
import { createStartGate } from './update-gate.js'
import { createUpdateStore } from './update-state.js'
import { applyOverlay } from './update-transaction.js'
import {
	PACKAGE, convergeState, installedVersion, resolveAutoUpdate, restartHeld as heldByFacts, stagingErrorCode,
} from './update-policy.js'

/* 面向调用方的公开判定：从控制器再导出一份，调用方不必知道策略被拆到了哪个文件。 */
export { PACKAGE, resolveAutoUpdate }

/** 面板「检查」的最小间隔：状态轮询不该把发布渠道打爆。 */
const CHECK_COOLDOWN = 5_000
/** 一次热切换可能持续几秒：超过这个时间仍未收敛的 `updating` 视为中断。 */
const CHECKING_STALE = 10 * 60_000
/** 事务因响应没能发出而放弃：不是这一版有问题，下一次仍可重试。 */
const ABORTED = 'start-aborted'

/**
 * 自更新控制器（收敛版：只检查 + 只做运行时热切换）。
 *
 * 三件事：**检查**候选（有效表没有候选就是「已是最新」，绝不回退 npm）、
 * **手动热切换**（只有 `classifyRelease()` 判为 overlay 才就地换运行时）、
 * **展示状态**。**没有**整包安装路径：判为 bundle 的候选只落一个 `manual`，
 * 由面板指引用户去 DSH 插件管理安装；并发与生命周期归 DSH。
 *
 * @param options.currentVersion 进程**真的**跑起来的运行时版本。启动对账必须用它，
 * 不能信状态文件里记住的版本：那份记录可能来自上次启动的缓存、一次回滚或一次整包。
 */
export function createPluginUpdates(options) {
	const {
		config, directory, bundledVersion, currentVersion, log = () => {}, now = Date.now,
		fetcher = fetch, runtimeUpdates,
		hostManaged = false,
		/** 测试钩子：读取当前已安装的 manifest；默认读磁盘上的 package.json。 */
		readManifest = () => readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
		/** 应用一个 overlay 发行版；失败必须抛出（由调用方恢复旧运行时）。 */
		activate = async () => { throw new Error('no runtime activator') },
		/** 失败后恢复旧运行时并改回原端口；恢复本身失败必须抛出。 */
		restore = async () => {},
		onState = () => {},
	} = options
	const store = createUpdateStore(directory, log)
	const compat = createCompatClient({ directory, name: PACKAGE, fetcher, now, log })
	/**
	 * 本进程真正加载的运行时版本。可以传字符串，也可以传读取函数——后者能在启动
	 * 对账时拿到「此刻真的在跑的那一版」，而不是状态文件里记着的旧值。
	 * overlay 成功后由 `running` 顶替。
	 */
	const booted = () => {
		const value = typeof currentVersion === 'function' ? currentVersion() : currentVersion
		return typeof value === 'string' && value ? value : bundledVersion
	}
	let running = undefined
	let checking = undefined
	/** 正在执行的热切换（存在即为 truthy）；单飞锁的可见句柄。 */
	let applying = undefined
	/**
	 * 已受理但任务句柄还没建好：挡住这个窗口里的并发受理。
	 * 值是**受理者的令牌**，这样它自己发起的检查不会被自己的受理挡住。
	 */
	let starting = false

	const read = () => store.read()
	/**
	 * 落盘 + 通知 UI。
	 *
	 * 通知里带上**生效**的自动检查开关（`autoUpdateEffective`）：持久值可能是面板写下的
	 * `false`，而显式 Cordis `true` 优先级更高。排程器只认生效值，所以原始持久值绝不能
	 * 直接传给下游——那会让一次「持久值关闭 + 配置打开」的启动永远排不上检查。
	 *
	 * @returns `{ ok, state }`；写失败时调用方不得对外宣称已生效。
	 */
	const publish = (patch) => {
		const result = store.persist(patch)
		const { autoUpdate } = resolveAutoUpdate(config?.autoUpdate, result.state.autoUpdate)
		/* 写失败时也要把「内存里的最新状态」告诉 UI，否则面板会停在旧文案上。 */
		try { onState({ ...result.state, autoUpdateEffective: autoUpdate }) } catch { /* UI 通知失败不影响事务 */ }
		return result
	}

	/** 当前运行的 Narwal 运行时版本（overlay 成功后会变，切换期间以 `running` 为准）。 */
	const activeVersion = () => running ?? booted()

	/** 磁盘上已安装包的版本：整包被 DSH 换掉后与运行版本不同。 */
	const installed = () => installedVersion(bundledVersion, readManifest)

	/** 事实判定：纯函数在 `update-policy.js`，这里只负责把当下事实喂给它。 */
	const converge = (state) => convergeState(state, { active: activeVersion(), installed: installed() })

	const snapshot = () => {
		if (hostManaged) {
			return {
				bundleVersion: bundledVersion,
				installedVersion: installed(),
				activeVersion: activeVersion(),
				candidateVersion: null,
				manualVersion: null,
				stagedVersion: null,
				autoUpdate: false,
				autoUpdateSource: 'host',
				autoUpdateLocked: true,
				hostManaged: true,
				status: 'host-managed',
				lastCheckedAt: null,
				errorCode: null,
			}
		}
		const state = read()
		const patch = converge(state)
		/* 只读：GET 是轮询入口，不能因为推导就写盘（否则 onState 会自我递归）。 */
		const view = patch ? { ...state, ...patch } : state
		const { autoUpdate, source, locked } = resolveAutoUpdate(config?.autoUpdate, view.autoUpdate)
		return {
			bundleVersion: bundledVersion,
			/* 磁盘上包声明的版本：浏览器拿它和自己的打包版本比对，决定要不要提示刷新界面。 */
			installedVersion: installed(),
			activeVersion: activeVersion(),
			candidateVersion: view.candidateVersion ?? null,
			/* 判为整包的候选：面板只给指引，不提供安装动作。 */
			manualVersion: view.manualVersion ?? null,
			stagedVersion: view.stagedVersion ?? null,
			autoUpdate,
			autoUpdateSource: source,
			autoUpdateLocked: locked,
			hostManaged: false,
			status: view.status,
			lastCheckedAt: view.lastCheckedAt ?? null,
			errorCode: view.errorCode ?? null,
		}
	}

	/**
	 * 启动对账：把上次没做完的状态收敛成一个明确结论。
	 *
	 * 判据只有三条**事实**：`active`（真的在跑的运行时）、`installed`（磁盘上包声明的
	 * 版本）、`pending`（上次事务动手前落盘的待生效版本）。`stagedVersion` 只作展示：
	 * 拿它推断在途事务会让一次中断凭空变成成功。
	 *
	 * 有 `pending` 时：它正在跑 → `updated`；磁盘领先 → `restart-required`（**唯一**
	 * 该提示重启的情况）；两者都没有 → `failed/interrupted`。没有 `pending` 时其余状态
	 * 交给 `converge()`，与运行期轮询共用同一套判据。
	 *
	 * 必须是**幂等**的：对同一份磁盘状态对账两次要得到同一个结论，第二次不得把
	 * `restart-required` 自己升级成 `updated`。`installed !== active` 也不等于「要重启」：
	 * overlay 成功后 `active` 本来就领先 `installed`。
	 */
	const reconcile = () => {
		if (hostManaged) return snapshot()
		const state = read()
		const active = activeVersion()
		/* 磁盘上的包领先正在跑的运行时 = 已落盘、还没生效。overlay 成功时方向相反。 */
		const diskAhead = newerVersion(installed(), active)
		/*
		 * 只有 `pendingVersion` 是**在途事务**的标记：它在动手之前就落盘，成功或失败都会
		 * 被清掉。`stagedVersion` 只是给人看的「上次试图装的是哪一版」，不参与判定——
		 * 否则一次成功的 overlay 会在下一次整包更新之后被误判成「中断」。
		 */
		const pending = state.pendingVersion
		if (pending) {
			const settled = { stagedVersion: pending, pendingVersion: undefined }
			if (pending === active) {
				/* 重启已经发生：这一版正在跑，事务收敛成 updated，别再让用户白重启一次。 */
				return publish({ status: 'updated', ...settled, errorCode: undefined }).state
			}
			if (diskAhead) {
				/* 真的落了盘、进程还是旧代码：这是唯一该提示重启的分支。 */
				return publish({ status: 'restart-required', stagedVersion: installed(), pendingVersion: undefined }).state
			}
			/*
			 * 既没在跑、磁盘也没领先：新版根本没写进去（下载/切换中断），或已经退回旧版。
			 * 报重启只会让用户对着一个不存在的更新白重启，按中断收敛。
			 *
			 * `stagedVersion` 保留下来只作诊断展示——它不再参与「等重启」的判定，
			 * 所以下一轮对账得到的仍是同一个 `failed/interrupted`，不会来回翻转。
			 */
			return publish({ status: 'failed', ...settled, errorCode: 'interrupted' }).state
		}
		/*
		 * 上一次明确停在「界面还是旧的」：沿用即可。判据只看这条状态本身，
		 * 不再读持久化的版本记录——那份记录可能来自缓存或一次已回滚的更新。
		 */
		if (state.status === 'refresh-ui') return publish({ status: 'refresh-ui' }).state
		if (state.status === 'updating') return publish({ status: 'failed', errorCode: 'interrupted' }).state
		/* 其余状态一律由**事实**推导：与运行期轮询共用同一套判据（见 `converge`）。 */
		return publish(converge(state) ?? {}).state
	}

	/**
	 * 是否已经有一个**真实存在**的事务：任务句柄已建立。只有这种重复受理才允许
	 * 对外宣称「已在更新」（幂等 202）。
	 *
	 * 只占着 `starting` 的那个窗口不算：候选还没解析、事务还没落盘，首请求随后完全
	 * 可能因为没有候选、不可写或判成整包而失败。此时给第二个请求回 202 就是假受理。
	 */
	const transaction = () => applying !== undefined
	/**
	 * 正在执行的切换期间，检查不得改写状态。
	 * @param owner 本次受理自己的令牌：它自己要做的检查不能被自己的受理挡住。
	 */
	const busy = (owner) => applying !== undefined || (starting !== false && starting !== owner)

	/**
	 * 解析并记录候选。有效表但没有候选时绝不回退 npm。
	 * 面板会轮询状态，所以 5 秒内重复的「检查」直接复用上一次结论，不打发布渠道。
	 * @param force 手动点「立即检查」时跳过节流。
	 * @param owner 本次受理自己的令牌：它自己要做的检查不能被自己的受理挡住。
	 */
	async function check(force = false, owner, allowNetwork) {
		if (hostManaged) return null
		if (checking) return checking
		/* 热切换正在进行：检查结果不能覆盖 updating，直接回报当前候选。 */
		if (busy(owner)) return read().candidateVersion ?? null
		/*
		 * 先按事实收敛再决定怎么查。
		 *
		 * DSH 可能在两次轮询之间把整包落盘：此时 `manual` 已经过时，必须变成
		 * `restart-required`。不先收敛，这一轮检查会拿旧状态去匹配分支，继续让用户
		 * 去装一个已经装好的版本。
		 */
		const raw = read()
		const patch = converge(raw)
		const state = patch ? { ...raw, ...patch } : raw
		if (patch) publish(patch)
		/* 上一次检查/切换崩溃留下的 updating：超过时限就按中断收敛，允许重新检查。 */
		if (state.status === 'updating' && (!state.lastCheckedAt || now() - state.lastCheckedAt > CHECKING_STALE)) {
			publish({ status: 'failed', errorCode: 'interrupted' })
		}
		if (!force && state.lastCheckedAt && now() - state.lastCheckedAt < CHECK_COOLDOWN && state.status !== 'idle') {
			return state.candidateVersion ?? null
		}
		/* 「需要重启」与「需要去 DSH 更新」都要在改写状态之前记住：下面会覆盖状态。 */
		const held = state.status === 'restart-required' || state.status === 'manual'
		checking = (async () => {
			publish({ status: 'checking', errorCode: undefined })
			try {
				const answer = await compat.resolve(activeVersion(), allowNetwork)
				if (!answer) {
					if (!busy(owner)) publish({ status: state.status, errorCode: state.errorCode })
					return read().candidateVersion ?? null
				}
				/* 检查期间开始了热切换：结果只作参考，不许把 updating 改写成 available。 */
				if (busy(owner)) {
					return answer.status === 'available' && !held ? answer.version : (read().candidateVersion ?? null)
				}
				/*
				 * 「需要重启」与「需要去 DSH 更新」都是还没做完的动作，轮询不能把它们
				 * 抹回 up-to-date：用户会以为更新没发生。
				 */
				if (held) {
					/*
					 * 「需要重启」是事实判定，跟发布渠道说什么无关：只刷新检查时间。
					 */
					if (state.status === 'restart-required') {
						publish({ status: 'restart-required', lastCheckedAt: now() })
						return null
					}
					/*
					 * 「去 DSH 安装」则依赖表里仍列着这个版本：
					 * - 表还列着 → 刷新检查时间与候选；
					 * - 表确定不再列着（`up-to-date`/`not-listed`）→ 指引失效，退回 `up-to-date`；
					 * - 表**没能确认**（`unavailable`，例如 503 且手上无缓存）→ 不许报
					 *   「已是最新」：那是在宣称一个没有来源支撑的结论。按失败收敛。
					 */
					if (answer.status === 'available') {
						publish({ status: 'manual', lastCheckedAt: now(), candidateVersion: answer.version, manualVersion: answer.version })
						return answer.version
					}
					if (answer.status === 'up-to-date' || answer.status === 'not-listed') {
						publish({ status: 'up-to-date', candidateVersion: undefined, manualVersion: undefined, lastCheckedAt: now(), errorCode: undefined })
						return null
					}
					publish({ status: 'failed', candidateVersion: undefined, manualVersion: undefined, lastCheckedAt: now(), errorCode: `source-${answer.source}` })
					return null
				}
				if (answer.status === 'available') {
					publish({ status: 'available', candidateVersion: answer.version, lastCheckedAt: now(), errorCode: undefined })
					return answer.version
				}
				if (answer.status === 'up-to-date' || answer.status === 'not-listed') {
					publish({ status: 'up-to-date', candidateVersion: undefined, lastCheckedAt: now(), errorCode: undefined })
					return null
				}
				/* 这一轮没能确认候选：旧候选已经不可信，必须一起清掉，别留下「可重试」的假象。 */
				publish({ status: 'failed', candidateVersion: undefined, lastCheckedAt: now(), errorCode: `source-${answer.source}` })
				return null
			} catch (error) {
				log(`Narwal update check failed: ${error?.message ?? error}`)
				if (busy(owner)) return null
				publish({ status: 'failed', candidateVersion: undefined, lastCheckedAt: now(), errorCode: 'check-failed' })
				return null
			} finally {
				checking = undefined
			}
		})()
		return checking
	}

	/** 是否正在等重启（判据见 `update-policy.js` 的 `restartHeld()`）。 */
	const restartHeld = () => heldByFacts({
		active: activeVersion(), installed: installed(), pending: read().pendingVersion,
	})

	/**
	 * 真正执行一次热切换。
	 *
	 * 调用方（HTTP）必须等响应写完再放行它：`activate` 会停掉当前桥、换上新运行时。
	 * 事务本身的分支（落盘、回退、拒绝记录）在 `update-transaction.js` 里，那是唯一
	 * 一处「失败必须收敛」的实现。
	 *
	 * `released` 是那一刻放行闸门的**同步**状态：`activate` 入口据此再核一次，避免
	 * 任何一条调用路径绕过闸门直接换运行时（响应没写完就换只会截断客户端请求）。
	 */
	const run = (staged, released) => applyOverlay(staged, {
		publish, activate, restore, log, responseSent: released,
		onApplied: (version) => { running = version },
	})

	return {
		store,
		compat,
		snapshot,
		reconcile,
		check,

		/**
		 * 把首启阶段**已知**的失败/回退事实写进状态，然后再对账。
		 *
		 * 两处只有启动阶段才知道的回退：`bootRuntime()` 试过但起不来的 `rejected`，
		 * 以及 `installed()` 预过滤**整个滤掉**的 `dropped`（`bootRuntime` 没见过它，
		 * 因此什么都不会回报）。回退后磁盘与运行版本相等，对账会把上一次成功写下的
		 * `updated / stagedVersion` 原样保留，面板继续宣称一个没在跑的版本。
		 * @param facts.rejected 启动失败的版本。
		 * @param facts.dropped 被预过滤丢弃的 overlay 版本（可能多条，取最高的）。
		 * @param facts.rolledBack 是否真的发生了回退。
		 */
		reportBoot({ rejected, dropped, rolledBack } = {}) {
			if (hostManaged) return null
			const filtered = Array.isArray(dropped) ? dropped.filter(version => newerVersion(version, activeVersion())) : []
			/*
			 * 被预过滤丢掉的那一版才是用户上次升到的版本：它比随包运行时新，却由于缓存身份、
			 * 引导指纹或清单对不上而无法加载。它比 `bootRuntime.rejected` 更贴近「本该在跑」
			 * 的那一版，所以优先用它来展示。
			 */
			const highest = filtered.reduce((top, version) => (top && !newerVersion(version, top) ? top : version), undefined)
			const cause = highest ?? rejected
			if (!rolledBack && !cause) return null
			/* 与热切换失败路径同一个错误码：面板与排障都按 `rollback` 解释它。 */
			const patch = { status: 'rolled-back', errorCode: 'rollback' }
			if (cause) patch.rejectedVersion = cause
			/*
			 * `stagedVersion` 留着只作诊断：它记录「上次试图装的是哪一版」，
			 * 不再被任何判定读取。`pendingVersion` 必须清掉，否则下一次对账会把它
			 * 当成一个在途事务，把已经结束的回退重新解释成「中断」。
			 */
			patch.pendingVersion = undefined
			if (cause) patch.stagedVersion = cause
			return publish(patch).state
		},
		/** 面板写入自动检查开关；显式 Cordis 配置或新版 DSH 官方接管时拒绝。 */
		setAuto(enabled) {
			if (typeof enabled !== 'boolean') return { ok: false, error: 'invalid-request' }
			if (hostManaged) return { ok: false, error: 'host-managed' }
			if (resolveAutoUpdate(config?.autoUpdate, read().autoUpdate).locked) {
				return { ok: false, error: 'locked-by-config' }
			}
			const result = publish({ autoUpdate: enabled })
			/* 偏好没能落盘就不是「已设置」：面板必须看到失败，而不是下次启动又变回旧值。 */
			if (!result.ok) return { ok: false, error: result.error }
			return { ok: true, state: result.state }
		},

		/**
		 * 受理一次**手动**热切换：先解析候选，只有 overlay 才受理并脱离请求执行。
		 *
		 * @returns 立即结果，调用方据此回 202；只有 `ok: true` 才允许回 202。
		 *
		 * 几条拒绝线都必须回 `ok: false`：
		 * - `in-progress`：已有切换在跑（此时没有可宣称的幂等事务）；
		 * - `restart-required`：待生效版本已经落盘、只差重启；
		 * - `manual`：候选需要整包更新，插件内不安装，只给指引；
		 * - 没候选 / 不可写 / 已被运行时拒绝：见下。
		 */
		async requestApply(options = {}) {
			if (hostManaged) {
				return { ok: false, status: 'host-managed', error: 'host-managed' }
			}
			/*
			 * 已经有一个事务在跑（无论任务是刚建好还是正要建好）：这次点击不是新的受理，
			 * 回 `ok: false / in-progress` 由 HTTP 层给 409。假受理会让用户以为又开了一次
			 * 更新，重启后却只看到第一次的结果。
			 */
			if (transaction() || busy()) {
				return {
					ok: false, status: 'none', error: 'in-progress',
					version: read().pendingVersion ?? read().candidateVersion ?? null,
				}
			}
			const token = {}
			starting = token
			try {
				/*
				 * 重启守卫放在最前面：待生效版本已经落盘、只差重启时，连候选都不该查。
				 * 放到检查之后会让 `check()` 先把状态收敛成 `restart-required` 并返回
				 * `null`，于是面板收到的错误是 `no-candidate`——把一个明确的「去重启」
				 * 说成了「没有可用版本」。
				 */
				if (restartHeld()) return { ok: false, status: 'restart-required', error: 'restart-required' }
				let version = read().candidateVersion ?? await check(false, token)
				/* 先区分「源里没有候选」与「候选不比当前新」：两者都不该开始更新，但文案不同。 */
				if (!version) {
					const status = read().status
					return { ok: false, status: 'none', error: status === 'up-to-date' ? 'up-to-date' : 'no-candidate' }
				}
				if (!newerVersion(version, activeVersion())) return { ok: false, status: 'none', error: 'up-to-date' }
				/* 重启守卫：等重启期间不再开第二个事务（见 restartHeld 的注释）。 */
				if (restartHeld()) return { ok: false, status: 'restart-required', error: 'restart-required' }
				/*
				 * 候选可能来自持久状态（上次检查留下的），必须重新核一遍兼容表：
				 * 陈旧候选不能绕过发布闸门，也不能拿已经不可用的版本去更新。
				 */
				const answer = await compat.resolve(activeVersion())
				if (answer.status !== 'available') {
					const failed = answer.status !== 'up-to-date' && answer.status !== 'not-listed'
					publish({
						status: failed ? 'failed' : 'up-to-date',
						candidateVersion: undefined,
						errorCode: failed ? `source-${answer.source}` : undefined,
					})
					return { ok: false, status: 'none', error: failed ? 'no-candidate' : 'up-to-date' }
				}
				if (!newerVersion(answer.version, activeVersion())) {
					publish({ status: 'up-to-date', candidateVersion: undefined, errorCode: undefined })
					return { ok: false, status: 'none', error: 'up-to-date' }
				}
				/* 兼容表确认之后再看一眼：这期间可能已经落了 pending（等重启）。 */
				if (restartHeld()) return { ok: false, status: 'restart-required', error: 'restart-required' }
				version = answer.version
				/*
				 * 分诊：先下载并判定这一版是 overlay 还是整包。
				 *
				 * 只有 overlay 才由插件动手；判为整包时插件**不安装**——整包更新交给
				 * DSH 插件管理，这里只把版本记下来供面板指引用户。
				 *
				 * `stage()` 在真实路径上会 throw：registry 404、网络错误、归档损坏、
				 * 摘要不符、元数据不可信。控制器必须把它收敛成一条可诊断的失败状态，
				 * 绝不能让 Promise 逃出这里——HTTP 层分流在通用 try/catch 之前，
				 * 无人接住的 rejection 会让请求悬挂（或让 Node 退出），而状态还停在
				 * `available`，用户下一次点击又会重复同一次失败。
				 */
				let staged
				try {
					staged = runtimeUpdates ? await runtimeUpdates.stage(version, read().rejectedVersion) : null
				} catch (error) {
					const errorCode = stagingErrorCode(error)
					log(`Narwal runtime ${version} could not be staged: ${error?.message ?? error}`)
					publish({ status: 'failed', pendingVersion: undefined, candidateVersion: undefined, errorCode })
					return { ok: false, status: 'none', error: errorCode, version }
				}
				if (staged === null) {
					if (read().rejectedVersion === version) {
						publish({ status: 'rolled-back', pendingVersion: undefined, rejectedVersion: version, errorCode: 'rejected' })
						return { ok: false, status: 'none', error: 'rejected', version }
					}
					publish({ status: 'failed', pendingVersion: undefined, errorCode: 'unavailable' })
					return { ok: false, status: 'none', error: 'unavailable', version }
				}
				if (staged.mode === 'bundle') {
					publish({
						status: 'manual', manualVersion: version, candidateVersion: version,
						stagedVersion: undefined, errorCode: undefined,
					})
					return { ok: false, status: 'manual', error: 'manual', version }
				}
				/* 事务先落盘：写不进去就不能回 202，否则用户以为受理了而重启后什么都看不到。 */
				const begun = publish({ status: 'updating', pendingVersion: version, errorCode: undefined, manualVersion: undefined })
				if (!begun.ok) return { ok: false, status: 'none', error: begun.error }
				/*
				 * **先让调用方把响应写完，再动手换运行时。** 任务句柄立刻建立（并发请求
				 * 因此仍被挡），但 `run()` 要等闸门放行。闸门本身在 `update-gate.js`：
				 * 到期或响应写不出去时它**放弃**而不是启动——响应没发出去就换运行时
				 * 只会把客户端那条请求截断，而且用户看不到任何结果。
				 */
				const gate = createStartGate({
					onAbandon: (reason) => {
						/*
						 * 事务必须收敛：否则状态会永远停在 `updating`，重启后对账还会把它
						 * 报成「中断」，而这一版其实一次都没被尝试过。
						 */
						publish({ status: 'failed', pendingVersion: undefined, candidateVersion: undefined, errorCode: ABORTED })
						log(`Narwal runtime ${version} was not started: ${reason}`)
					},
				})
				const task = gate.opened.then(() => (gate.released() ? run(staged, gate.released) : undefined))
				applying = task.finally(() => { applying = undefined })
				if (typeof options?.beforeStart === 'function') {
					try {
						options.beforeStart(gate.start, gate.abort)
					} catch (error) {
						/* 调用方自己的失败不能让事务悬着：既不启动，也不留一个挂着的 updating。 */
						gate.abort('the response hook failed')
						log(`Narwal update response hook failed: ${error?.message ?? error}`)
					}
				} else {
					gate.start()
				}
				/*
				 * 只把 `start` 交出去（兼容旧的直连调用方）：它现在只是一次闸门放行，
				 * 放弃路径由 `beforeStart` 的第二个参数给出。
				 */
				return { ok: true, status: 'updating', version, start: gate.start }
			} finally {
				starting = false
			}
		},

		/** 测试与内部调用：等待本次切换结束。dispose 路径绝不能 await 它。 */
		settled() {
			return applying ?? Promise.resolve(undefined)
		},
	}
}
