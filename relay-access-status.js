// 中继设置面板的脱敏投影（#9 D2-B）。
//
// 这里只读已校验的 access 状态：绝不输出 token/resume/邀请码。`availableBytes:null`
// 原样保留（面板显示「暂不可读」），而不是伪造 0。
import { defined } from './relay-access-schema.js'
import { routeForDevice } from './relay-access-operations.js'

export const redactAccount = account => account === null ? null : defined({
	origin: account.origin, ownerId: account.ownerId, relayDesktopId: account.relayDesktopId,
	accountEpoch: account.accountEpoch, desktopEpoch: account.desktopEpoch, verificationState: account.verificationState,
})

const QUOTA_STATES = new Set(['provisioning', 'waiting', 'reachable', 'unavailable', 'role_in_use', 'rate_limited', 'quota_exhausted', 'expired'])
const QUOTA_MAP = { active: 'reachable', reachable: 'reachable', quota_exhausted: 'quota_exhausted', expired: 'expired',
	provisioning: 'provisioning', waiting: 'waiting', role_in_use: 'role_in_use', rate_limited: 'rate_limited', unavailable: 'unavailable' }

/** R3 桌面状态 → 本地白名单配额；未知/缺字段一律不可用，绝不透传上游自由文本。 */
export function quotaFromStatus(status, now = Date.now()) {
	const raw = status?.state
	const state = typeof raw === 'string' && Object.hasOwn(QUOTA_MAP, raw) ? QUOTA_MAP[raw] : (QUOTA_STATES.has(raw) ? raw : 'unavailable')
	return {
		state,
		availableBytes: Number.isSafeInteger(status?.availableBytes) && status.availableBytes >= 0 ? status.availableBytes : null,
		totalBytes: Number.isSafeInteger(status?.totalBytes) && status.totalBytes >= 0 ? status.totalBytes : null,
		// R3 秒级 expiresAt → 本地毫秒；毫秒值原样通过。
		expiresAt: Number.isSafeInteger(status?.expiresAt) && status.expiresAt > 0
			? (status.expiresAt < 100_000_000_000 ? status.expiresAt * 1_000 : status.expiresAt) : null,
		sampledAt: Number.isSafeInteger(status?.sampledAt) && status.sampledAt > 0 ? status.sampledAt : now,
	}
}

/** 单台已配对设备的脱敏状态：路线只给 kind/origin/期限/代际，不带任何秘密。 */
export function deviceStatus(state, pairId, { record, reachability } = {}) {
	const device = state.devices[pairId]
	if (!record && !device) return null
	const route = routeForDevice(state, pairId)
	const selected = device?.selectedRoute
	return defined({
		id: pairId, label: record?.label ?? pairId, allowRelay: device?.allowRelay === true,
		authorityState: device?.authorityState ?? 'unconfigured', revision: device?.revision ?? 0,
		reachability: reachability?.state ?? null,
		route: route ? defined({ kind: 'access', routeId: route.routeId, origin: route.origin,
			remoteState: route.remoteState, expiresAt: route.expiresAt, routeEpoch: route.routeEpoch }) : undefined,
		legacy: device?.legacy ? { origin: device.legacy.origin, expiresAt: device.legacy.expiresAt } : undefined,
		selectedKind: selected === 'none' || selected === undefined ? 'none' : selected.kind,
	})
}

/** 面板只允许回显本地确实存在的待办/撤销 ID。 */
export const knownOperationIds = state => new Set([...state.pendingOps, ...(state.revocations ?? [])].map(item => item.operationId))

/** 面板状态：账户/设备/待办/配额都是脱敏视图。 */
export function buildStatus(state, { records = [], quota = null, reachability = new Map() } = {}) {
	const ids = new Set(records.map(record => record.id))
	for (const id of Object.keys(state.devices)) ids.add(id)
	const labels = new Map(records.map(record => [record.id, record]))
	const origin = state.targetOrigin ?? Object.keys(state.accountsByOrigin ?? {})[0] ?? null
	const account = origin ? state.accountsByOrigin[origin] : null
	return {
		ok: true, enabled: state.policy.enabled === true, defaultAllowRelay: state.policy.defaultAllowRelay === true,
		targetOrigin: state.targetOrigin, account: account ? redactAccount({ origin, ...account }) : null,
		// 只投影白名单字段：上游 reason 等自由文本不进入面板。
		quota: quota ? defined({ state: quota.state, availableBytes: quota.availableBytes,
			totalBytes: quota.totalBytes, expiresAt: quota.expiresAt, sampledAt: quota.sampledAt }) : null,
		pending: [
			...state.pendingOps.map(op => defined({ operationId: op.operationId, kind: op.kind, origin: op.opOrigin,
				routeId: op.routeId, state: op.state, expectedEpoch: op.expectedEpoch })),
			...(state.revocations ?? []).map(item => ({ operationId: item.operationId, kind: 'revoke',
				origin: item.origin, routeId: item.routeId, state: 'revoked' })),
		],
		devices: [...ids].map(id => deviceStatus(state, id, { record: labels.get(id), reachability: reachability.get(id) })).filter(Boolean),
	}
}
