/**
 * 自更新的**判定策略**：纯函数，不碰状态、不碰网络。
 *
 * 与 `plugin-updates.js` 分开是为了让「开关听谁的」「磁盘上到底是哪一版」
 * 「这一轮该展示什么结论」这三条规则单独可读、可测。
 */
import { newerVersion } from './runtime-updates.js'

export const PACKAGE = 'narwal-dsh-remote'
export const OFFICIAL_PLUGIN_UPDATES_DSH_VERSION = '0.3.0-rc.1'

const POLICY_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/

function parsePolicySemver(version) {
	if (typeof version !== 'string') return null
	const m = POLICY_SEMVER_RE.exec(version.trim())
	if (!m) return null
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		prerelease: m[4] ? m[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)) : null,
	}
}

export function comparePolicySemver(a, b) {
	const pa = parsePolicySemver(a)
	const pb = parsePolicySemver(b)
	if (!pa || !pb) return null
	for (const key of ['major', 'minor', 'patch']) {
		if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1
	}
	if (!pa.prerelease && !pb.prerelease) return 0
	if (!pa.prerelease) return 1
	if (!pb.prerelease) return -1
	const len = Math.max(pa.prerelease.length, pb.prerelease.length)
	for (let i = 0; i < len; i += 1) {
		if (i >= pa.prerelease.length) return -1
		if (i >= pb.prerelease.length) return 1
		const left = pa.prerelease[i]
		const right = pb.prerelease[i]
		if (left === right) continue
		if (typeof left === 'number' && typeof right === 'number') return left > right ? 1 : -1
		if (typeof left === 'number') return -1
		if (typeof right === 'number') return 1
		return left > right ? 1 : -1
	}
	return 0
}

/**
 * 新版本 DSH（>= 0.3.0-rc.1 或内置 pluginManager/updateBundle）已由宿主接管插件更新；
 * Narwal 自建更新体系仅保留对旧版 DSH 的兼容维护，不再面向新版本演进或后台轮询。
 */
export function detectHostManagedUpdates({ ctx, dshVersion } = {}) {
	let gateway
	try {
		gateway = typeof ctx?.get === 'function' ? ctx.get('typertGateway') : ctx?.typertGateway
	} catch { gateway = undefined }
	const officialMethods = ['pluginManager/updateBundle', 'pluginManager/listVersions']
	if (gateway) {
		if (typeof gateway.hasMethod === 'function' && officialMethods.some(name => Boolean(gateway.hasMethod(name)))) {
			return true
		}
		if (gateway.methods instanceof Set && officialMethods.some(name => gateway.methods.has(name))) {
			return true
		}
		if (Array.isArray(gateway.methods) && officialMethods.some(name => gateway.methods.includes(name))) {
			return true
		}
	}
	let rawVersion = typeof dshVersion === 'string' && dshVersion.trim() ? dshVersion.trim() : undefined
	if (!rawVersion) {
		try {
			const ctxVersion = typeof ctx?.get === 'function' ? ctx.get('dshVersion') : ctx?.dshVersion
			for (const candidate of [ctxVersion, process.env.DSH_CLIENT_VERSION, process.env.DSH_VERSION]) {
				if (typeof candidate === 'string' && candidate.trim()) {
					rawVersion = candidate.trim()
					break
				}
			}
		} catch {
			for (const candidate of [process.env.DSH_CLIENT_VERSION, process.env.DSH_VERSION]) {
				if (typeof candidate === 'string' && candidate.trim()) {
					rawVersion = candidate.trim()
					break
				}
			}
		}
	}
	const cmp = comparePolicySemver(rawVersion, OFFICIAL_PLUGIN_UPDATES_DSH_VERSION)
	return cmp !== null && cmp >= 0
}

/**
 * 开关优先级：显式 Cordis 布尔 > 面板持久值 > 默认开。
 * 显式配置存在时面板锁定，不允许面板覆盖运维的选择。
 *
 * 开关只控制**自动检查**：插件不再自动安装任何东西，候选的落地方式由用户点击
 * 「立即更新」（运行时热切换）或在 DSH 插件管理里更新（整包）决定。
 * @param configured `config.autoUpdate`（boolean 或 schemastery volatile 引用）
 * @param stored `update.json` 里的面板值
 */
export function resolveAutoUpdate(configured, stored) {
	const explicit = typeof configured === 'boolean' ? configured
		: typeof configured?.get === 'function' ? configured.get() : undefined
	if (typeof explicit === 'boolean') return { autoUpdate: explicit, source: 'cordis', locked: true }
	if (typeof stored === 'boolean') return { autoUpdate: stored, source: 'panel', locked: false }
	return { autoUpdate: true, source: 'default', locked: false }
}

/**
 * 读取磁盘上已安装包的版本；读不到就退回引导时那份。
 *
 * 正常运行中它与 `bundledVersion` 必然相同（同一个 package.json）。只有包在进程运行
 * 期间被换掉时才会不同，这正是「新版已由 DSH 落盘、进程还是旧代码」的信号。
 */
export function installedVersion(fallback, readManifest) {
	try {
		const manifest = JSON.parse(readManifest())
		return typeof manifest.version === 'string' ? manifest.version : fallback
	} catch {
		return fallback
	}
}

/**
 * `stage()` 抛出的业务失败码：下载/网络、完整性、元数据不可信各自可辨，且必须是
 * 稳定的小写串——它会被写进 `update.json`，面板与排障都靠它区分为什么没更新成。
 *
 * 这一层分类是必须的：`runtime-updates.js` 在 registry 404、网络错误、摘要不符时
 * 都会 throw，控制器不能把这种失败留在 `available`，更不能让 Promise 逃出 HTTP 层。
 */
export function stagingErrorCode(error) {
	/*
	 * 本地写不进去（发行版目录或运行标记落不了盘）与 `update.json` 写失败是同一类：
	 * 交给已有的 `state-unwritable` 文案，绝不能落进 `download-failed` 误导排障。
	 */
	if (error?.code === 'release-unwritable' || error?.code === 'runtime-marker-unwritable') return 'state-unwritable'
	if (error?.code === 'untrusted-archive') return 'untrusted-archive'
	const message = String(error?.message ?? '')
	if (/integrity/i.test(message)) return 'integrity'
	if (/metadata|Unexpected|version mismatch|Incomplete|Invalid/i.test(message)) return 'untrusted-archive'
	if (/exceeds size limit/i.test(message)) return 'too-large'
	return 'download-failed'
}

/**
 * 从**事实**推导出应该展示的状态。GET、检查与启动对账共用同一套判据。
 *
 * 只在对账里推导不够：DSH 在进程运行期间把整包落盘（`installed` 领先 `active`）时，
 * 面板下一次轮询就该看到「需要重启」；用户装完包但没重启时，`manual` 也必须自己
 * 过渡过去。否则运行期会停在一条早已过时的指引上，直到下次重启才纠正。
 *
 * 正在进行的 `updating` / `checking` 不参与推导：那是事务自己的状态，由它收敛。
 * @param state `update.json` 的规范化状态。
 * @param facts.active 本进程真的在跑的运行时版本。
 * @param facts.installed 磁盘上包声明的版本。
 * @returns 需要落盘的补丁；`null` 表示当前状态与事实一致。
 */
export function convergeState(state, { active, installed }) {
	const diskAhead = newerVersion(installed, active)
	if (state.status === 'restart-required') {
		/* 重启之后磁盘与运行版本一致：提示必须消失。 */
		const patch = diskAhead ? null : { status: 'updated', errorCode: undefined }
		return patch
	}
	if (state.status === 'manual') {
		if (diskAhead) return { status: 'restart-required', stagedVersion: installed, manualVersion: undefined }
		/* 候选已经追上了运行版本：指引完成，不该继续让用户去装一遍。 */
		if (!state.manualVersion || !newerVersion(state.manualVersion, active)) {
			return { status: 'updated', manualVersion: undefined, candidateVersion: undefined }
		}
		return null
	}
	if (state.status === 'updating' || state.status === 'checking') return null
	/*
	 * 盘上的包已经比正在跑的代码新：无论之前报的是哪条结论，现在都只差一次重启。
	 */
	if (diskAhead) return { status: 'restart-required', stagedVersion: installed }
	/*
	 * 历史 `updated` 只有在「它宣称的那一版真的在跑」时才成立。
	 *
	 * 这一条是必须的：`updated / stagedVersion: 0.6.6` 只是一次成功的记录，之后缓存
	 * 可能被换掉、引导可能重打、overlay 可能被启动预过滤整个滤掉（`active.json` 里的
	 * 记录与实跑版本对不上）。磁盘与运行版本相等时上面两条分支都不动它，于是面板会
	 * 继续宣称一个根本没在跑的版本——把一次回退说成成功，用户既不会重试也不会去装。
	 *
	 * 对不上就如实报回退（`stagedVersion` 留着只作诊断）。这里**不**写
	 * `rejectedVersion`：回退的原因可能是引导换过，重新下载同一版并针对当前引导重新
	 * stage 是合法的，永久拒绝会让用户再也装不上那一版。
	 */
	if (state.status === 'updated' && state.stagedVersion && state.stagedVersion !== active) {
		return { status: 'rolled-back', errorCode: 'rollback', rejectedVersion: undefined }
	}
	return null
}

/**
 * 是否已经存在一个「真的落盘了、但还没生效」的版本：等重启期间不许再开一次
 * 热切换，否则新候选会覆盖待重启的 UX，切换本身也建立在旧代码上。
 *
 * 判据必须与 `convergeState()` 完全一致，只看磁盘与运行版本：
 * - 磁盘上的包比正在跑的运行时更新 → 正在等重启，不许再开事务；
 * - pending 已经落盘（`installed` 就是它）却没在跑 → 同上；
 * - pending 既没落盘也没在跑（overlay 中断）→ 不算等待，允许重开。
 *
 * `installed !== active` 不能直接当判据：overlay 成功后 `active` 本来就领先
 * `installed`，那不该拦下一次更新。
 */
export function restartHeld({ active, installed, pending }) {
	if (newerVersion(installed, active)) return true
	return Boolean(pending && pending !== active && pending === installed)
}
