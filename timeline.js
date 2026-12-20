export const TIMELINE_METHODS = ['timelineStatus', 'timelineEdit']

const VALID_INTENTS = new Set(['pause', 'resume'])
const VALID_DELIVERIES = new Set(['accepted', 'unknown'])
const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2', 'P3'])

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

function timelineError(code, message, details = {}) {
	return Object.assign(new Error(message), { code, details })
}

function requireNonEmptyString(value, field) {
	if (typeof value !== 'string' || value.trim() === '') {
		throw timelineError('narwal/bad-request', `缺少有效的 ${field}。`, { field })
	}
	return value
}

function requireString(value, field) {
	if (typeof value !== 'string') {
		throw timelineError('narwal/bad-request', `${field} 必须是字符串。`, { field })
	}
	return value
}

function requireOptionalBoolean(value, field) {
	if (value === undefined) return undefined
	if (typeof value !== 'boolean') {
		throw timelineError('narwal/bad-request', `${field} 必须是布尔值。`, { field })
	}
	return value
}

function validateControlTarget(target) {
	if (!target || typeof target !== 'object') {
		throw timelineError('narwal/bad-request', '缺少有效的 target。', { field: 'target' })
	}
	if (target.kind === 'tree') {
		return { kind: 'tree', tree: requireNonEmptyString(target.tree, 'target.tree') }
	}
	if (target.kind === 'task') {
		return {
			kind: 'task',
			tree: requireNonEmptyString(target.tree, 'target.tree'),
			task: requireNonEmptyString(target.task, 'target.task'),
		}
	}
	throw timelineError('narwal/bad-request', '无效的 control target.kind。', { field: 'target.kind' })
}

function validateAnnotateTarget(target) {
	if (!target || typeof target !== 'object') {
		throw timelineError('narwal/bad-request', '缺少有效的 target。', { field: 'target' })
	}
	if (target.kind === 'tree') {
		return { kind: 'tree', tree: requireNonEmptyString(target.tree, 'target.tree') }
	}
	if (target.kind === 'task') {
		return {
			kind: 'task',
			tree: requireNonEmptyString(target.tree, 'target.tree'),
			task: requireNonEmptyString(target.task, 'target.task'),
		}
	}
	if (target.kind === 'report') {
		return { kind: 'report', report: requireNonEmptyString(target.report, 'target.report') }
	}
	throw timelineError('narwal/bad-request', '无效的 annotate target.kind。', { field: 'target.kind' })
}

function normalizeTimelineEdit(args) {
	if (!args || typeof args !== 'object') {
		throw timelineError('narwal/bad-request', '无效的 timelineEdit 参数。', { field: 'args' })
	}
	const action = args.action
	switch (action) {
		case 'import': {
			const payload = {
				action: 'import',
				sessionId: requireNonEmptyString(args.sessionId, 'sessionId'),
				id: requireNonEmptyString(args.id, 'id'),
				content: requireNonEmptyString(args.content, 'content'),
			}
			const copy = requireOptionalBoolean(args.copy, 'copy')
			const cont = requireOptionalBoolean(args.continue, 'continue')
			if (copy !== undefined) payload.copy = copy
			if (cont !== undefined) payload.continue = cont
			return payload
		}
		case 'remove': {
			const payload = {
				action: 'remove',
				sessionId: requireNonEmptyString(args.sessionId, 'sessionId'),
				tree: requireNonEmptyString(args.tree, 'tree'),
			}
			const draft = requireOptionalBoolean(args.draft, 'draft')
			if (draft !== undefined) payload.draft = draft
			return payload
		}
		case 'control': {
			if (!VALID_INTENTS.has(args.intent)) {
				throw timelineError('narwal/bad-request', '无效的 control intent。', { field: 'intent' })
			}
			return {
				action: 'control',
				sessionId: requireNonEmptyString(args.sessionId, 'sessionId'),
				target: validateControlTarget(args.target),
				id: requireNonEmptyString(args.id, 'id'),
				intent: args.intent,
				text: requireString(args.text, 'text'),
			}
		}
		case 'delivery': {
			if (!VALID_DELIVERIES.has(args.delivery)) {
				throw timelineError('narwal/bad-request', '无效的 delivery 状态。', { field: 'delivery' })
			}
			return {
				action: 'delivery',
				sessionId: requireNonEmptyString(args.sessionId, 'sessionId'),
				id: requireNonEmptyString(args.id, 'id'),
				delivery: args.delivery,
			}
		}
		case 'annotate': {
			return {
				action: 'annotate',
				sessionId: requireNonEmptyString(args.sessionId, 'sessionId'),
				target: validateAnnotateTarget(args.target),
				id: requireNonEmptyString(args.id, 'id'),
				text: requireString(args.text, 'text'),
			}
		}
		case 'priority': {
			if (args.priority !== null && !VALID_PRIORITIES.has(args.priority)) {
				throw timelineError('narwal/bad-request', '无效的 priority 值。', { field: 'priority' })
			}
			return {
				action: 'priority',
				sessionId: requireNonEmptyString(args.sessionId, 'sessionId'),
				tree: requireNonEmptyString(args.tree, 'tree'),
				task: requireNonEmptyString(args.task, 'task'),
				priority: args.priority,
			}
		}
		default:
			throw timelineError('narwal/bad-request', `未知的 timelineEdit action：${String(action)}`, { field: 'action' })
	}
}

export function hasTimelineCapability(ctx) {
	return typeof safeService(ctx, 'timeline')?.edit === 'function'
}

export async function handleTimelineRpc({ ctx, device, method, args = {} }) {
	if (!TIMELINE_METHODS.includes(method)) {
		throw timelineError('narwal/bad-request', `未知 Timeline 方法：${String(method)}`, { method })
	}
	if (!device?.peer) {
		return { kind: 'unavailable', reason: 'not-supported' }
	}
	if (method === 'timelineStatus') {
		return { kind: 'ok', available: hasTimelineCapability(ctx) }
	}
	const timeline = safeService(ctx, 'timeline')
	if (typeof timeline?.edit !== 'function') {
		return { kind: 'unavailable', reason: 'not-enabled' }
	}
	const payload = normalizeTimelineEdit(args)
	const result = await timeline.edit(payload)
	return { kind: 'ok', result }
}
