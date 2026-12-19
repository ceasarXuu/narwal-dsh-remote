// 加密授权下发（#9 D2-B / P0 §4.1）。
//
// 只做纯投影：从已校验的 access 状态与策略算出这次 `activated.relayAccess`。真正的
// 「胜出候选、能力回显、同一 phoneKey」条件由 relay-v2 在发送前复核；这里不碰 socket。
//
// 状态语义：
// - `granted` 才携带拨号材料（v3 access 带 phoneToken/expiresAt；旧 v2 只给指针）；
// - `paused` 最多带原路线指针，绝不含 token/resume/expiresAt；
// - `revoked`/`unconfigured` 没有拨号材料；
// - reachability 是独立观测，额度耗尽/限速/断网不推进授权 revision。
import { quickReplyCapability } from './quick-reply.js'
import { refreshCapability } from './refresh-read.js'
import { routeForDevice } from './relay-access-operations.js'

export const RELAY_ACCESS_CAPABILITY = 'relayAccessV1'
export const RELAY_BILLING_CAPABILITY = 'relayBillingV1'
export const WIRE_COMPRESSION_CAPABILITY = 'wireCompressionV1'

/** 已认证 session 的能力合并：relayAccessV1/relayBillingV1/wireCompressionV1 恒开，refreshRead/quickReply 按各自规则。 */
export function offerCapabilities(mode, transport) {
	if (mode !== 'session') return undefined
	return { [RELAY_ACCESS_CAPABILITY]: true, [RELAY_BILLING_CAPABILITY]: true,
		[WIRE_COMPRESSION_CAPABILITY]: true,
		...(refreshCapability(mode, transport) ? { refreshRead: true } : {}),
		...(quickReplyCapability(mode, transport) ? { quickReply: true } : {}) }
}

/** 规范能力位优先；无 capabilities 时才兼容旧过渡字段 relayAccess。 */
export const echoedRelayAccess = control => control?.capabilities !== undefined && control.capabilities !== null
	? control.capabilities?.relayAccessV1 === true
	: control?.relayAccess === true

/** 旧手机不识别 billing 时不下发快照；识别后每个 activated 都带该路由权益。 */
export const echoedRelayBilling = control => control?.capabilities !== undefined && control.capabilities !== null
	? control.capabilities?.relayBillingV1 === true
	: control?.relayBilling === true

/** 只有在 activate.capabilities.wireCompressionV1 严格为 true 时才开启 Noise 预加密压缩。 */
export const echoedWireCompression = control => control?.capabilities?.wireCompressionV1 === true

const KEY = /^[0-9a-f]{64}$/
const ROUTE = /^[0-9a-f]{32}$/

function legacyPointer(device) {
	const legacy = device?.legacy
	if (!legacy || typeof legacy.origin !== 'string') return null
	return { kind: 'legacy', origin: legacy.origin }
}

/** 设备当前选中的路由实体与账户（只按显式指针，不猜测同源其它路线）。 */
export function selectedRoute(access, pairId) {
	const device = access?.devices?.[pairId]
	const selected = device?.selectedRoute
	if (selected?.kind !== 'access' || !ROUTE.test(selected.routeId)) return { device, route: null, account: null }
	const route = access.accessRoutes?.[selected.routeId]
	if (!route || route.origin !== selected.origin) return { device, route: null, account: null }
	return { device, route, account: access.accountsByOrigin?.[route.origin] ?? null }
}

/** granted 的 v3 拨号材料；归属/期限/秘密任一不满足即不可交付。 */
export function grantedAccessDial(route, account) {
	if (!route || !account) return null
	// 同一 revision 的授权本体不随时钟漂移；期限由手机/dialer 读取 expiresAt 自行处理。
	if (route.remoteState !== 'active' || !Number.isSafeInteger(route.expiresAt)) return null
	if (account.ownerId !== route.ownerId || account.relayDesktopId !== route.relayDesktopId) return null
	if (account.verificationState !== 'verified' || !KEY.test(account.desktopToken ?? '')) return null
	if (!KEY.test(route.phoneToken ?? '')) return null
	return { kind: 'access', origin: route.origin, routeId: route.routeId, phoneToken: route.phoneToken,
		...(KEY.test(route.resume ?? '') ? { resume: route.resume } : {}), expiresAt: route.expiresAt }
}

/**
 * 当前设备的授权投影（P0 `RelayAccessAuthority`）。
 *
 * `policy.enabled` 是桌面总开关，`device.allowRelay` 是这台设备的开关；两者同时打开才
 * 可能 granted。关闭时保留指针便于手机展示「已暂停」，但绝不携带任何秘密。
 */
export function readRelayAuthority(access, pairId, { now = Date.now(), reachability, phoneKey } = {}) {
	const device = access?.devices?.[pairId]
	if (!device || typeof device.authorityId !== 'string' || !/^[0-9a-f]{32}$/.test(device.authorityId)) return null
	// 下发前同一快照内核对 access 设备仍绑定候选 phoneKey；不符时 caller 省略授权。
	if (phoneKey !== undefined && device.phoneKey !== phoneKey) return null
	const revision = Number.isSafeInteger(device.revision) && device.revision > 0 ? device.revision : 1
	const base = { authorityId: device.authorityId, revision }
	const { route, account } = selectedRoute(access, pairId)
	const legacy = legacyPointer(device)
	const open = access?.policy?.enabled === true && device.allowRelay === true
	const authority = (state, extra = {}) => ({ ...base, state, ...extra })
	if (device.authorityState === 'revoked' || route?.remoteState === 'revoked') {
		return withReachability(authority('revoked'), reachability)
	}
	if (open) {
		const dial = grantedAccessDial(route, account)
		if (dial) return withReachability(authority('granted', { dial }), reachability)
		// 旧 v2 路线仍有效：只交付指针，手机用配对时已保存的 legacy 材料拨号。
		if (legacy) {
			return withReachability(authority('granted', { dial: { kind: 'legacy-retained', origin: legacy.origin } }), reachability)
		}
	}
	// paused：有路线就给指针（不含 token/期限），没有就只报状态。
	if (route) {
		return withReachability(authority('paused', { dial: { kind: 'access', origin: route.origin, routeId: route.routeId } }), reachability)
	}
	if (legacy) return withReachability(authority('paused', { dial: legacy }), reachability)
	const state = device.authorityState === 'paused' ? 'paused' : device.authorityState === 'granted' ? 'paused' : 'unconfigured'
	return withReachability(authority(state), reachability)
}

function withReachability(authority, reachability) {
	if (!reachability || !Number.isSafeInteger(reachability.sampledAt)) return { authority }
	return { authority, reachability: { state: reachability.state, sampledAt: reachability.sampledAt } }
}

/** 拼出加密 `activated` 的 relayAccess；拿不到 authorityId 时不冒充已授权。 */
export function relayAccessActivation(access, pairId, options = {}) {
	const relayAccess = readRelayAuthority(access, pairId, options)
	return relayAccess ? relayAccess : null
}

/**
 * 业务失败（额度/限速/断网）只更新 reachability，不写 access、不推进 revision。
 * 这里返回的采样对象供 `activated` 使用；授权 revision 仍来自设备记录。
 */
export function reachabilitySnapshot(state, now = Date.now(), reason) {
	const allowed = ['provisioning', 'waiting', 'reachable', 'unavailable', 'role_in_use', 'rate_limited', 'quota_exhausted', 'expired']
	return { state: allowed.includes(state) ? state : 'unavailable', sampledAt: now, ...(reason ? { reason } : {}) }
}

/** 仅补建尚未登记的配对设备条目，保留已保存的总开关和单设备开关。 */
export function seedMissingDevicesState(current, missingDevices) {
	const devices = { ...current.devices }
	const allowDefault = current.policy.defaultAllowRelay === true
	for (const record of missingDevices) {
		if (devices[record.id]) continue
		devices[record.id] = {
			phoneKey: record.phoneKey,
			allowRelay: allowDefault,
			authorityState: 'unconfigured',
			revision: 1,
			selectedRoute: 'none',
		}
	}
	return { ...current, devices }
}

/** 仅识别 0.6.5→0.6.6 迁移后已激活商业路由却误保留 allowRelay=false 的设备（绝不误伤历史显式关闭）。 */
export function isStuckCommercialDevice(state, device) {
	if (!device || device.allowRelay === true || device.allowRelayExplicit === true) return false
	if (device.authorityState === 'revoked' || device.selectedRoute?.kind !== 'access') return false
	const route = state?.accessRoutes?.[device.selectedRoute.routeId]
	if (!route || route.remoteState !== 'active') return false
	const account = state?.accountsByOrigin?.[route.origin]
	if (!account || account.accountToken) return false
	return device.authorityState === 'granted'
		|| device.authorityState === 'unconfigured'
		|| (device.authorityState === 'paused' && isLegacyDefaultOffPolicy(state))
}

/** 仅识别 0.6.5 未显式配置、无旧邀请账本/回执的默认关闭策略。 */
export function isLegacyDefaultOffPolicy(state) {
	const p = state?.policy
	if (!p || p.explicit === true || p.defaultAllowRelay !== false) return false
	if ((state.receipts?.length ?? 0) > 0) return false
	return Object.values(state.accountsByOrigin ?? {}).every(account => !account?.accountToken)
}

/** 启动/对账时修复已缓存商业路由的卡死状态（R11-01），不覆盖任何显式关闭或历史 opt-out。 */
export function repairStuckCommercialAccessState(current) {
	if (!current?.devices) return null
	const devices = { ...current.devices }
	let hasStuck = false
	for (const [pairId, device] of Object.entries(devices)) {
		if (isStuckCommercialDevice(current, device)) {
			hasStuck = true
			devices[pairId] = { ...device, allowRelay: true, authorityState: 'granted' }
		}
	}
	if (!hasStuck) return null
	const nextPolicy = isLegacyDefaultOffPolicy(current) ? { enabled: true, defaultAllowRelay: true } : current.policy
	return { ...current, policy: nextPolicy, devices }
}

/** 总开关切换：仅在有效授权投影发生变化时推进设备 revision。 */
export function applyPolicyEnabledState(current, enabled, now) {
	const value = enabled === true
	const nextPolicy = { ...current.policy, enabled: value, explicit: true }
	const devices = { ...current.devices }
	if (current.policy.enabled !== value) {
		const afterState = { ...current, policy: nextPolicy }
		for (const [pairId, device] of Object.entries(devices)) {
			const before = readRelayAuthority(current, pairId, { now })?.authority
			const after = readRelayAuthority(afterState, pairId, { now })?.authority
			if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
				devices[pairId] = { ...device, revision: (device.revision ?? 1) + 1 }
			}
		}
	}
	return { ...current, policy: nextPolicy, devices }
}

/** 商业 Free 路由在未确认付费权益（canRelay !== true）前保持 paused，避免启动反复撞 403。 */
export function isBillingPausedBlocked(bridge, pairId, route) {
	if (route?.remoteState !== 'paused') return false
	const billing = bridge?.billing
	if (!billing || typeof billing.snapshot !== 'function' || billing.isLegacy?.(pairId) === true) return false
	return billing.snapshot(pairId)?.canRelay !== true
}

/** 判断设备在当前总开关、设备开关和路线有效期内是否应保持拨号。 */
export function isEffectiveRelayRoute(state, pairId, now) {
	const device = state.devices?.[pairId]
	if (!device?.allowRelay || state.policy.enabled !== true) return false
	const route = routeForDevice(state, pairId)
	if (route) return route.remoteState === 'active' && route.expiresAt > now
	const selected = device.selectedRoute
	return selected?.kind === 'legacy' && Number.isSafeInteger(device.legacy?.expiresAt) && device.legacy.expiresAt > now
}
