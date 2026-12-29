import { createRequire } from 'node:module'
import { join } from 'node:path'

import { hasCodeReviewCapability } from './code-review.js'
import { probeSideChatCapabilities } from './side-chat.js'
import { hasTimelineCapability } from './timeline.js'
export const MIN_DSH_VERSION = '0.2.1-rc.1'
export const OFFICIAL_PLUGIN_UPDATES_DSH_VERSION = '0.3.0-rc.1'
export const MAID_SESSION_SERVICES = [
	'sessions', 'sessionController', 'sessionPersistence', 'sessionQuery',
]
export const MAID_REQUIRED_SERVICES = [
	'profileContext', 'webServer', 'agents', 'workspaceRegistry',
	...MAID_SESSION_SERVICES,
]
export const MAID_OPTIONAL_SERVICES = [
	'tools', 'systemPrompt',
]

function readContextMethod(target, name) {
	if (!target) return undefined
	try {
		const fn = target[name]
		return typeof fn === 'function' ? fn : undefined
	} catch {
		// Cordis 4.x Proxy contexts throw when probing undeclared properties without inject.
		return undefined
	}
}

/**
 * Cordis 4.x+ forward-compat plugin mount helper: prefers `target.use(...)` and falls back to `target.plugin(...)`.
 * Safe on Cordis Proxy contexts where accessing an absent `use` (or `plugin`) throws.
 */
export function mountPlugin(target, plugin, config) {
	const hasConfig = config !== undefined
	const useFn = readContextMethod(target, 'use')
	if (useFn) return hasConfig ? useFn.call(target, plugin, config) : useFn.call(target, plugin)
	const pluginFn = readContextMethod(target, 'plugin')
	if (pluginFn) return hasConfig ? pluginFn.call(target, plugin, config) : pluginFn.call(target, plugin)
	throw new TypeError('Cordis context does not support use() or plugin()')
}

export function hasMaidSessionServices(ctx) {
	return MAID_SESSION_SERVICES.every(service => Boolean(safeService(ctx, service)))
}

export function collectMaidInjectServices(ctx) {
	return [
		...MAID_REQUIRED_SERVICES,
		...MAID_OPTIONAL_SERVICES.filter(service => Boolean(safeService(ctx, service))),
	]
}

const FEATURE_LABELS = {
	core: 'Narwal 远程连接',
	remoteTerminal: '远程终端',
	modelCatalog: '模型列表',
	maid: 'Narwal 助手',
	workspaceCreate: '新建工作区',
	userQuestions: '实时提问通知',
}

const FEATURE_MIN_VERSIONS = {
	core: MIN_DSH_VERSION,
	remoteTerminal: MIN_DSH_VERSION,
	modelCatalog: MIN_DSH_VERSION,
	maid: MIN_DSH_VERSION,
	workspaceCreate: MIN_DSH_VERSION,
	userQuestions: '0.2.2-rc.1',
}

const cachedVersions = new WeakMap()
let fallbackVersion

function tryReadDshBaseVersion(basePath) {
	try {
		const req = createRequire(basePath)
		const pkg = req('@deepseek-ai/dsh-base/package.json')
		return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : undefined
	} catch {
		return undefined
	}
}

function safeService(ctx, key) {
	if (!ctx) return undefined
	if (typeof ctx.get === 'function') {
		try {
			const value = ctx.get(key)
			if (value !== undefined) return value
		} catch { /* fall through */ }
		return undefined
	}
	try {
		return ctx[key]
	} catch {
		return undefined
	}
}

/**
 * 安全探测当前运行的 DeepSeek Harness 版本；无法探测时返回 undefined，绝不抛出。
 */
export function detectDshVersion(ctx) {
	for (const candidate of [safeService(ctx, 'dshVersion'), process.env.DSH_CLIENT_VERSION, process.env.DSH_VERSION]) {
		if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
	}
	if (ctx && typeof ctx === 'object' && cachedVersions.has(ctx)) {
		return cachedVersions.get(ctx)
	}
	let version
	const profileDir = safeService(ctx, 'profileContext')?.dir
	if (typeof profileDir === 'string' && profileDir.trim()) {
		version = tryReadDshBaseVersion(join(profileDir, 'package.json'))
	}
	if (!version) {
		if (fallbackVersion === undefined) {
			fallbackVersion = tryReadDshBaseVersion(import.meta.url) ?? null
		}
		version = fallbackVersion ?? undefined
	}
	if (ctx && typeof ctx === 'object') cachedVersions.set(ctx, version)
	return version
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/

function parseSemver(version) {
	if (typeof version !== 'string') return null
	const m = SEMVER_RE.exec(version.trim())
	if (!m) return null
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		prerelease: m[4] ? m[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)) : null,
	}
}

export function compareDshVersion(a, b) {
	const pa = parseSemver(a)
	const pb = parseSemver(b)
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

/** 最低核心能力红线（对应 DSH >= 0.2.1-rc.1）：必须具备 createPeer 与 typertGateway.invoke，且已知版本不得低于底线。 */
export function isHostFloorCompatible(ctx) {
	const connection = safeService(ctx, 'connection')
	const gateway = safeService(ctx, 'typertGateway')
	if (typeof connection?.createPeer !== 'function' || typeof gateway?.invoke !== 'function') {
		return false
	}
	const version = detectDshVersion(ctx)
	const cmp = compareDshVersion(version, MIN_DSH_VERSION)
	if (cmp !== null && cmp < 0) return false
	return true
}

/** 检查 Maid 宿主所需的全部可选服务是否已就绪。 */
export function hasMaidHostServices(ctx, maidDeps) {
	if (!maidDeps || typeof maidDeps !== 'object') return false
	return MAID_REQUIRED_SERVICES.every(service => Boolean(safeService(ctx, service)))
}

function hasGatewayMethod(gateway, names, floorOk) {
	if (typeof gateway?.invoke !== 'function') return false
	if (typeof gateway.hasMethod === 'function') return names.some(name => Boolean(gateway.hasMethod(name)))
	if (gateway.methods instanceof Set) return names.some(name => gateway.methods.has(name))
	if (Array.isArray(gateway.methods)) return names.some(name => gateway.methods.includes(name))
	return floorOk
}

/** 运行时按真实服务探测各项 DSH 能力，不依赖写死版本号。 */
export function probeDshCapabilities(ctx, { transport, maidReady } = {}) {
	const gateway = safeService(ctx, 'typertGateway')
	const connection = safeService(ctx, 'connection')
	const subprocess = safeService(ctx, 'subprocess')
	const modelController = safeService(ctx, 'modelController')
	const workspaceController = safeService(ctx, 'workspaceController')
	const workspaceRegistry = safeService(ctx, 'workspaceRegistry')
	const pluginManager = safeService(ctx, 'pluginManager')
	const pluginMarket = safeService(ctx, 'pluginMarket')
	const pluginRegistryProbe = safeService(ctx, 'pluginRegistryProbe')
	const settings = safeService(ctx, 'settings')
	const floorOk = isHostFloorCompatible(ctx)
	const knownVersion = Boolean(detectDshVersion(ctx))
	const invokeFallbackOk = floorOk && knownVersion
	const maidAvailable = maidReady !== undefined
		? Boolean(maidReady)
		: Boolean(safeService(ctx, 'maidConversation') && hasMaidSessionServices(ctx))
	return {
		remoteTerminal: typeof subprocess?.spawnTerminal === 'function',
		modelCatalog: Boolean(modelController || hasGatewayMethod(gateway, ['models/catalog', 'session/modelCatalog'], invokeFallbackOk)),
		maid: Boolean((transport === undefined ? true : Boolean(transport)) && maidAvailable),
		workspaceCreate: Boolean(workspaceController || workspaceRegistry || hasGatewayMethod(gateway, ['workspace/create'], invokeFallbackOk)),
		userQuestions: Boolean(
			typeof gateway?.getPendingRemoteEvents === 'function'
			|| typeof gateway?.onRemoteEvent === 'function'
			|| typeof connection?.createSharedFetchHandler === 'function',
		),
		readAloud: hasGatewayMethod(gateway, ['readAloud/plan', 'readAloud/synthesize', 'readAloud/follow'], false)
			|| Boolean(safeService(ctx, 'textToSpeech') && safeService(ctx, 'readAloud')),
		sideChat: probeSideChatCapabilities(ctx).coreFork,
		codeReview: hasCodeReviewCapability(ctx),
		pluginManager: hasGatewayMethod(gateway, ['pluginManager/listBundles', 'pluginManager/listPlugins'], false)
			|| typeof pluginManager?.listBundles === 'function',
		pluginMarket: hasGatewayMethod(gateway, ['pluginMarket/listIndexes', 'pluginMarket/search'], false)
			|| typeof pluginMarket?.listIndexes === 'function',
		pluginRegistryProbe: hasGatewayMethod(gateway, ['pluginRegistryProbe/fastest'], false)
			|| typeof pluginRegistryProbe?.fastest === 'function',
		settings: hasGatewayMethod(gateway, ['settings/document', 'settings/update', 'settings/get'], false)
			|| Boolean(settings),
		timeline: hasTimelineCapability(ctx),
		sessionAutoResume: hasGatewayMethod(gateway, ['sessionAutoResume/watch'], false)
			|| Boolean(safeService(ctx, 'sessionAutoResume')),
		sessionReadState: Boolean(safeService(ctx, 'sessionStatus')),
		workspaceMultiDir: hasGatewayMethod(gateway, ['workspace/updateEnvironment'], false)
			|| Boolean(workspaceRegistry?.environments),
		cuaAccess: hasGatewayMethod(gateway, ['cuaAccess/applications', 'cuaAccess/sessionApps'], false)
			|| Boolean(safeService(ctx, 'cuaAccess')),
	}
}

/** 判断当前 DSH 宿主是否已内置官方插件更新体系（DSH >= 0.3.0-rc.1 或提供 pluginManager/updateBundle）。 */
export function hasOfficialPluginUpdates(ctx, { dshVersion, hostManaged } = {}) {
	if (hostManaged === true) return true
	const gateway = safeService(ctx, 'typertGateway')
	const officialMethods = ['pluginManager/updateBundle', 'pluginManager/listVersions']
	if (hasGatewayMethod(gateway, officialMethods, false)) {
		return true
	}
	if (gateway?.methods instanceof Set && officialMethods.some(name => gateway.methods.has(name))) {
		return true
	}
	if (Array.isArray(gateway?.methods) && officialMethods.some(name => gateway.methods.includes(name))) {
		return true
	}
	const cmp = compareDshVersion(dshVersion ?? detectDshVersion(ctx), OFFICIAL_PLUGIN_UPDATES_DSH_VERSION)
	return cmp !== null && cmp >= 0
}

/** 供桌面面板 `/stats` 与诊断使用的兼容性摘要。 */
export function buildCompatSnapshot(bridge) {
	const dshVersion = bridge.dshVersion ?? detectDshVersion(bridge.ctx) ?? null
	const pluginVersion = bridge.pluginVersion ?? null
	const hostIncompatible = bridge.hostIncompatible === true || !isHostFloorCompatible(bridge.ctx)
	const capabilities = probeDshCapabilities(bridge.ctx, {
		maidReady: !bridge.maidIncompatible && Boolean(safeService(bridge.ctx, 'maidConversation') && hasMaidSessionServices(bridge.ctx)),
	})
	const OPTIONAL_EXTENSION_FEATURES = new Set([
		'readAloud', 'sideChat', 'codeReview',
		'pluginManager', 'pluginMarket', 'pluginRegistryProbe', 'settings',
		'timeline', 'sessionAutoResume', 'workspaceMultiDir', 'cuaAccess',
	])
	const degradedFeatures = hostIncompatible
		? ['core']
		: Object.entries(capabilities)
			.filter(([name, ok]) => !ok && !OPTIONAL_EXTENSION_FEATURES.has(name))
			.map(([name]) => name)
	const hostManaged = bridge.hostManagedUpdates === true || bridge.updates?.snapshot?.()?.hostManaged === true
	return {
		dshVersion,
		pluginVersion,
		minDshVersion: MIN_DSH_VERSION,
		hostIncompatible,
		officialPluginUpdates: hasOfficialPluginUpdates(bridge.ctx, { dshVersion, hostManaged }),
		capabilities,
		degradedFeatures,
	}
}

/**
 * 区分「升级 DeepSeek Harness 桌面端」与「升级 Narwal 插件」的结构化错误载荷。
 */
export function dshUpgradeError(feature = 'core', currentDshVersion = null, minDshVersion = FEATURE_MIN_VERSIONS[feature] ?? MIN_DSH_VERSION) {
	const label = FEATURE_LABELS[feature] ?? '此功能'
	const versionNote = currentDshVersion ? `（当前 v${currentDshVersion}）` : ''
	const message = `当前电脑的 DeepSeek Harness${versionNote}暂不支持「${label}」，请升级 DeepSeek Harness 至 v${minDshVersion} 或更高版本。`
	return {
		code: 'narwal/dsh-upgrade-required',
		message,
		details: {
			feature,
			currentDshVersion: currentDshVersion ?? null,
			minDshVersion,
		},
	}
}

/** 判定底层 Gateway 错误是否属于方法/命名空间不存在（用于运行时兼容回退），不误判普通资源 404。 */
export function isMethodNotFoundError(error) {
	const code = typeof error?.code === 'string' ? error.code.trim() : ''
	const message = typeof error?.message === 'string' ? error.message : String(error ?? '')
	if (/^(?:(?:method|procedure|rpc|route|namespace|handler)[-_]?not[-_]?found|unknown[-_]?(?:method|namespace|route|procedure)|unimplemented|method[-_]?unsupported|err[-_]?method[-_]?not[-_]?found|gateway\/(?:invocation|method|definition)-unavailable|gateway\/lookup-not-found)$/i.test(code)) {
		return true
	}
	return /(?:unknown\s+(?:method|namespace|route|procedure)|(?:method|procedure|route)\b[^\n]*\bnot\s+found|no\s+(?:such\s+)?(?:handler|method|route|procedure)|no\s+active\s+remote\s+method|method\s+not\s+implemented)/i.test(message)
}

/**
 * DSH 0.4.0-alpha.1 将 `session/page` 重命名为 `session/events`（请求/响应结构一致）。
 * 自动探测并缓存当前宿主可用的方法名，同时兼容 DSH 0.2.x / 0.3.x / 0.4.x。
 */
export async function invokeSessionPageCompat(bridge, peer, args) {
	const cached = bridge?._sessionPageMethod
	let primary
	if (cached === 'events' || cached === 'page') {
		primary = cached
	} else {
		const cmp = compareDshVersion(bridge?.dshVersion ?? detectDshVersion(bridge?.ctx), '0.4.0-0')
		primary = cmp !== null && cmp >= 0 ? 'events' : 'page'
	}
	const fallback = primary === 'events' ? 'page' : 'events'
	try {
		const value = await bridge.deps.invoke({ namespace: 'session', method: primary, args, peer })
		if (bridge && typeof bridge === 'object') bridge._sessionPageMethod = primary
		return value
	} catch (firstError) {
		if (!isMethodNotFoundError(firstError)) throw firstError
		const value = await bridge.deps.invoke({ namespace: 'session', method: fallback, args, peer })
		if (bridge && typeof bridge === 'object') bridge._sessionPageMethod = fallback
		return value
	}
}

/**
 * DSH 0.4.0-alpha.2 移除了 `session/search` 一元接口，改为流式接口 `session/searchStream`。
 * 自动探测并缓存当前宿主可用的方法名，同时兼容 DSH 0.2.x / 0.3.x / 0.4.0-alpha.1 / 0.4.0-alpha.2+。
 */
export async function invokeSessionSearchCompat(bridge, peer, args) {
	const rawReq = (args?.request && typeof args.request === 'object')
		? args.request
		: (args && typeof args === 'object' ? args : {})
	const streamReq = { ...rawReq, archived: rawReq.archived ?? 'include' }

	const runSearchStream = async () => {
		if (typeof bridge?.deps?.stream !== 'function') {
			const err = new Error('session/searchStream stream() bridge unavailable')
			err.code = 'gateway/method-unavailable'
			throw err
		}
		const handle = await bridge.deps.stream({
			namespace: 'session',
			method: 'searchStream',
			args: { request: streamReq },
			peer,
		})
		const iterator = handle?.[Symbol.asyncIterator]?.()
		if (!iterator) {
			try { handle?.dispose?.() } catch { /* ignore */ }
			throw new Error('session/searchStream returned no async iterator')
		}
		const items = []
		let done = null
		try {
			while (true) {
				const next = await iterator.next()
				if (next?.done) break
				const frame = next?.value
				if (frame?.type === 'matches' && Array.isArray(frame.items)) {
					items.push(...frame.items)
				} else if (frame?.type === 'done') {
					done = frame
					break
				}
			}
		} finally {
			try { await iterator?.return?.() } catch { /* ignore */ }
			try { handle?.dispose?.() } catch { /* ignore */ }
		}
		return {
			items,
			hasMore: done?.hasMore === true,
			available: done?.available !== false,
			complete: done?.complete !== false,
			...(done?.progress !== undefined ? { progress: done.progress } : {}),
		}
	}

	const runUnarySearch = () => bridge.deps.invoke({ namespace: 'session', method: 'search', args, peer })

	const cached = bridge?._sessionSearchMethod
	let primary
	if (cached === 'searchStream' || cached === 'search') {
		primary = cached
	} else {
		const cmp = compareDshVersion(bridge?.dshVersion ?? detectDshVersion(bridge?.ctx), '0.4.0-alpha.2')
		primary = cmp !== null && cmp >= 0 && typeof bridge?.deps?.stream === 'function' ? 'searchStream' : 'search'
	}
	const fallback = primary === 'searchStream' ? 'search' : 'searchStream'

	const invokeByName = name => (name === 'searchStream' ? runSearchStream() : runUnarySearch())

	try {
		const value = await invokeByName(primary)
		if (bridge && typeof bridge === 'object') bridge._sessionSearchMethod = primary
		return value
	} catch (firstError) {
		if (!isMethodNotFoundError(firstError)) throw firstError
		if (fallback === 'searchStream' && typeof bridge?.deps?.stream !== 'function') throw firstError
		const value = await invokeByName(fallback)
		if (bridge && typeof bridge === 'object') bridge._sessionSearchMethod = fallback
		return value
	}
}
