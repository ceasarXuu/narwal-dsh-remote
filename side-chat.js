import { isMethodNotFoundError } from './dsh-compat.js'

export const SIDE_CHAT_METHODS = new Set([
	'listSideChats',
	'forkSideChat',
	'archiveUnusedSideChats',
	'sideChatCapabilities',
])

const MAX_SESSION_ID_LENGTH = 512

function safeService(ctx, key) {
	if (!ctx) return undefined
	if (typeof ctx.get === 'function') {
		try {
			return ctx.get(key)
		} catch {
			return undefined
		}
	}
	try {
		return ctx[key]
	} catch {
		return undefined
	}
}

function hasGatewayMethod(gateway, methodName) {
	if (typeof gateway?.invoke !== 'function') return false
	if (typeof gateway.hasMethod === 'function') {
		try { return Boolean(gateway.hasMethod(methodName)) } catch { return false }
	}
	if (gateway.methods instanceof Set) return gateway.methods.has(methodName)
	if (Array.isArray(gateway.methods)) return gateway.methods.includes(methodName)
	return false
}

function makeError(code, message, details = {}) {
	const error = new Error(message)
	error.code = code
	error.details = details
	return error
}

function normalizeTimestampMs(value) {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
	return value < 1e12 ? value * 1000 : value
}

function cleanSessionId(value, fieldName = 'sessionId') {
	if (typeof value !== 'string') {
		throw makeError('gateway/bad-request', `缺少有效的 ${fieldName}。`, { field: fieldName })
	}
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH || /[\u0000-\u001f]/.test(trimmed)) {
		throw makeError('gateway/bad-request', `无效的 ${fieldName}。`, { field: fieldName })
	}
	return trimmed
}

function cleanOptionalAtSeq(value) {
	if (value === undefined || value === null) return undefined
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw makeError('gateway/bad-request', 'atSeq 必须为非负整数。', { field: 'atSeq' })
	}
	return value
}

function isPlainRecord(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function safeOrigin(value) {
	return value === 'side' || value === 'subagent' || value === 'rewind' ? value : undefined
}

function summarizeSessionItem(item) {
	const values = isPlainRecord(item?.projections?.values) ? item.projections.values : undefined
	const usage = isPlainRecord(values?.tokenUsage) ? values.tokenUsage : undefined
	const origin = safeOrigin(item?.origin)
	const parentSessionId = typeof item?.parentSessionId === 'string' && item.parentSessionId.trim()
		? item.parentSessionId.trim()
		: (typeof item?.parentSession === 'string' && item.parentSession.trim() ? item.parentSession.trim() : null)
	const createdAt = typeof item?.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : undefined
	const updatedAt = typeof item?.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : undefined
	return {
		sessionId: item.sessionId,
		parentSessionId,
		...(origin ? { origin } : {}),
		...(createdAt !== undefined ? { createdAt } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		running: item?.running === true,
		blank: item?.blank === true,
		...(typeof item?.cwd === 'string' ? { cwd: item.cwd } : {}),
		projections: {
			values: {
				...(values?.title !== undefined ? { title: values.title } : {}),
				...(usage ? {
					tokenUsage: {
						uncachedInputTokens: Number(usage.uncachedInputTokens) || 0,
						cacheReadTokens: Number(usage.cacheReadTokens) || 0,
						cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
						outputTokens: Number(usage.outputTokens) || 0,
					},
				} : {}),
			},
		},
	}
}

/**
 * 确定性排序侧边对话：
 * 1. 若可选 `sidechat` 插件的 `sideConversations` 投影提供了顺序索引，优先遵循其父会话内顺序；
 * 2. 运行中的侧边对话置顶；
 * 3. 再按创建时间（若存在）或更新时间倒序；
 * 4. 最后按 sessionId 字典序打破平局，确保跨端顺序绝不抖动。
 */
export function sortSideChatItems(items, projectionOrder = new Map()) {
	return [...items].sort((left, right) => {
		const leftRank = projectionOrder.has(left.sessionId) ? projectionOrder.get(left.sessionId) : Number.MAX_SAFE_INTEGER
		const rightRank = projectionOrder.has(right.sessionId) ? projectionOrder.get(right.sessionId) : Number.MAX_SAFE_INTEGER
		if (leftRank !== rightRank) return leftRank - rightRank
		const leftRunning = left.running === true ? 1 : 0
		const rightRunning = right.running === true ? 1 : 0
		if (leftRunning !== rightRunning) return rightRunning - leftRunning
		const timeDiff = normalizeTimestampMs(right.updatedAt ?? right.createdAt)
			- normalizeTimestampMs(left.updatedAt ?? left.createdAt)
		if (timeDiff !== 0) return timeDiff
		return String(left.sessionId).localeCompare(String(right.sessionId))
	})
}

function extractSideConversationOrder(projectionsValue) {
	const order = new Map()
	const raw = projectionsValue?.values?.sideConversations ?? projectionsValue?.sideConversations
	const entries = Array.isArray(raw)
		? raw
		: (isPlainRecord(raw) && Array.isArray(raw.items) ? raw.items : [])
	entries.forEach((entry, index) => {
		const id = typeof entry === 'string'
			? entry.trim()
			: (typeof entry?.sessionId === 'string' ? entry.sessionId.trim() : '')
		if (id && !order.has(id)) order.set(id, index)
	})
	return order
}

export function probeSideChatCapabilities(ctx) {
	const gateway = safeService(ctx, 'typertGateway')
	const sidechatService = safeService(ctx, 'sidechat')
	const hasSidechatFork = Boolean(sidechatService?.fork) || hasGatewayMethod(gateway, 'sidechat/fork')
	const hasSidechatArchive = Boolean(sidechatService?.archiveUnused) || hasGatewayMethod(gateway, 'sidechat/archiveUnused')
	const hasCoreFork = typeof gateway?.invoke === 'function' && (
		hasGatewayMethod(gateway, 'session/fork')
		|| (typeof gateway.hasMethod !== 'function' && !(gateway.methods instanceof Set) && !Array.isArray(gateway.methods))
	)
	return {
		coreFork: hasCoreFork,
		sidechatPlugin: hasSidechatFork,
		archiveUnused: hasSidechatArchive,
	}
}

async function readAllListedSessions(bridge, device) {
	const res = await bridge.deps.invoke({
		namespace: 'session',
		method: 'list',
		args: { _request: {} },
		peer: device.peer,
	})
	return Array.isArray(res?.items) ? res.items : []
}

export async function listSideChats(bridge, device, args = {}) {
	const parentFilter = args?.parentSessionId !== undefined && args?.parentSessionId !== null && args?.parentSessionId !== ''
		? cleanSessionId(args.parentSessionId, 'parentSessionId')
		: undefined
	const [rawItems, projectionOrder] = await Promise.all([
		readAllListedSessions(bridge, device),
		parentFilter
			? Promise.resolve()
				.then(() => bridge.deps.invoke({
					namespace: 'session',
					method: 'projections',
					args: { request: { sessionId: parentFilter } },
					peer: device.peer,
				}))
				.then(extractSideConversationOrder)
				.catch(() => new Map())
			: Promise.resolve(new Map()),
	])

	const sideItems = rawItems
		.filter(item => isPlainRecord(item) && typeof item.sessionId === 'string' && item.sessionId.trim() && item.origin === 'side')
		.map(summarizeSessionItem)
		.filter(item => !parentFilter || item.parentSessionId === parentFilter)

	const byParent = Object.create(null)
	const orphanItems = []
	for (const item of sideItems) {
		if (!item.parentSessionId) {
			orphanItems.push(item)
			continue
		}
		if (!byParent[item.parentSessionId]) byParent[item.parentSessionId] = []
		byParent[item.parentSessionId].push(item)
	}

	const sortedByParent = Object.create(null)
	for (const [parentId, group] of Object.entries(byParent)) {
		sortedByParent[parentId] = sortSideChatItems(group, parentId === parentFilter ? projectionOrder : new Map())
	}
	const sortedAll = sortSideChatItems(sideItems, parentFilter ? projectionOrder : new Map())
	const sortedOrphans = sortSideChatItems(orphanItems)

	return {
		items: sortedAll,
		byParent: sortedByParent,
		orphans: sortedOrphans,
		capabilities: probeSideChatCapabilities(bridge.ctx),
	}
}

export async function forkSideChat(bridge, device, args = {}) {
	const sessionId = cleanSessionId(args?.sessionId, 'sessionId')
	const atSeq = cleanOptionalAtSeq(args?.atSeq)
	const allowMigration = typeof args?.allowMigration === 'boolean' ? args.allowMigration : undefined

	const rawItems = await readAllListedSessions(bridge, device).catch(() => [])
	const source = rawItems.find(item => isPlainRecord(item) && item.sessionId === sessionId)
	if (source && (source.origin === 'side' || source.origin === 'subagent')) {
		throw makeError(
			'side-chat/nesting-not-allowed',
			'侧边对话或子智能体会话不能再创建侧边对话。',
			{ sessionId, origin: source.origin },
		)
	}

	const capabilities = probeSideChatCapabilities(bridge.ctx)
	const request = {
		sessionId,
		...(atSeq !== undefined ? { atSeq } : {}),
		...(allowMigration !== undefined ? { allowMigration } : {}),
	}

	if (capabilities.sidechatPlugin) {
		try {
			const pluginValue = await bridge.deps.invoke({
				namespace: 'sidechat',
				method: 'fork',
				args: { request },
				peer: device.peer,
			})
			const childId = typeof pluginValue?.sessionId === 'string' && pluginValue.sessionId.trim()
				? pluginValue.sessionId.trim()
				: (typeof pluginValue?.childSessionId === 'string' && pluginValue.childSessionId.trim()
					? pluginValue.childSessionId.trim()
					: undefined)
			if (childId) {
				return {
					sessionId: childId,
					parentSessionId: sessionId,
					origin: 'side',
					via: 'sidechat-plugin',
				}
			}
		} catch (error) {
			if (!isMethodNotFoundError(error)) throw error
		}
	}

	const forked = await bridge.deps.invoke({
		namespace: 'session',
		method: 'fork',
		args: { request: { ...request, origin: 'side' } },
		peer: device.peer,
	})
	const childId = typeof forked?.sessionId === 'string' && forked.sessionId.trim()
		? forked.sessionId.trim()
		: undefined
	if (!childId) {
		throw makeError('side-chat/fork-failed', '桌面端未返回新建侧边对话的会话 ID。', { sessionId })
	}
	return {
		sessionId: childId,
		parentSessionId: sessionId,
		origin: 'side',
		via: 'session-fork',
	}
}

export async function archiveUnusedSideChats(bridge, device, args = {}) {
	const parentSessionId = cleanSessionId(args?.parentSessionId, 'parentSessionId')
	const capabilities = probeSideChatCapabilities(bridge.ctx)

	if (capabilities.archiveUnused) {
		try {
			const result = await bridge.deps.invoke({
				namespace: 'sidechat',
				method: 'archiveUnused',
				args: { request: { parentSessionId } },
				peer: device.peer,
			})
			return {
				...(isPlainRecord(result) ? result : {}),
				parentSessionId,
				via: 'sidechat-plugin',
			}
		} catch (error) {
			if (!isMethodNotFoundError(error)) throw error
		}
	}

	const { items } = await listSideChats(bridge, device, { parentSessionId })
	const candidates = items.filter(item => item.blank === true && item.running !== true)
	const archivedSessionIds = []
	for (const candidate of candidates) {
		try {
			await bridge.deps.invoke({
				namespace: 'workspace',
				method: 'archiveSession',
				args: { request: { sessionId: candidate.sessionId, stopActivity: false } },
				peer: device.peer,
			})
			archivedSessionIds.push(candidate.sessionId)
		} catch {
			// Skip individual sessions that became active or cannot be archived.
		}
	}
	return {
		parentSessionId,
		archivedSessionIds,
		via: 'workspace-archive',
	}
}

export function invokeSideChatRpc(bridge, device, method, args = {}) {
	switch (method) {
		case 'sideChatCapabilities':
			return Promise.resolve(probeSideChatCapabilities(bridge.ctx))
		case 'listSideChats':
			return listSideChats(bridge, device, args)
		case 'forkSideChat':
			return forkSideChat(bridge, device, args)
		case 'archiveUnusedSideChats':
			return archiveUnusedSideChats(bridge, device, args)
		default:
			return Promise.reject(makeError('narwal/unknown-method', `未知的侧边对话方法：${method}`))
	}
}
