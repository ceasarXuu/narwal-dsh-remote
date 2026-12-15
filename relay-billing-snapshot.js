// 桌面端 Relay 商业计量的线上词汇表（#10 D / issue10-wire-addendum §3）。
//
// 这里只有「解析 + 校验 + 结构化错误」：时间同时接受 ISO-8601 UTC 字符串与毫秒数字，
// Free 的 `entitlementEndsAt` 明确为 null；不会把服务端未声明的字段静默带进内存。
import { randomBytes } from 'node:crypto'

export const BILLING_CAPABILITY = 'relayBillingV1'

export const BILLING_CODES = Object.freeze({
	UNAVAILABLE: 'narwal/billing-unavailable',
	UPDATE_REQUIRED: 'narwal/billing-update-required',
	STALE: 'narwal/billing-stale',
	LOCAL_WEB_PRO_REQUIRED: 'narwal/local-web-pro-required',
	BUSINESS_QUOTA_EXHAUSTED: 'narwal/business-quota-exhausted',
})

export const RESERVATION_ID = /^[0-9a-f]{32}$/
export const OPERATION_ID = /^[0-9a-f]{32}$/
const PLANS = new Set(['free', 'plus', 'pro'])
const SUBSCRIPTION_STATES = new Set(['NONE', 'TRIALING', 'ACTIVE', 'GRACE_PERIOD', 'BILLING_RETRY', 'EXPIRED', 'REVOKED'])
const THRESHOLDS = new Set([0, 80, 100])
const PLAIN_LIMIT = 256
const HOST_LIMIT = 64

export class BillingError extends Error {
	constructor(code, message, details = {}, options = {}) {
		super(message, options)
		this.name = 'BillingError'
		this.code = code
		this.details = details
	}
}

/** localWeb / upload 等入口用同一个判定：结构化计费错误不能被降级成通用不可用。 */
export function isBillingError(error) {
	return error instanceof BillingError || (typeof error?.code === 'string' && isBillingCode(error.code))
}

export const isBillingCode = code => typeof code === 'string' && (
	code.startsWith('narwal/billing-') || code === BILLING_CODES.BUSINESS_QUOTA_EXHAUSTED ||
	code === BILLING_CODES.LOCAL_WEB_PRO_REQUIRED)

export function billingUnavailable(reason = 'ledger-unavailable', cause, details = {}) {
	return new BillingError(BILLING_CODES.UNAVAILABLE, '商业计量暂时不可用；文字聊天与直连仍可使用。',
		{ reason, ...details }, cause === undefined ? {} : { cause })
}

export function billingUpdateRequired(reason = 'capability-missing') {
	return new BillingError(BILLING_CODES.UPDATE_REQUIRED, '请更新桌面端后继续使用 Relay 商业传输。', { reason })
}

export function localWebProRequired() {
	return new BillingError(BILLING_CODES.LOCAL_WEB_PRO_REQUIRED,
		'外网远程网页预览需要 Narwal Plus 或 Pro；同 Wi-Fi 或 Tailscale 下可免费直连预览。')
}

const quotaDetails = (details = {}) => {
	const out = {}
	if (typeof details.windowId === 'string' && details.windowId) out.windowId = details.windowId
	for (const key of ['usedBytes', 'limitBytes']) {
		if (Number.isSafeInteger(details[key]) && details[key] >= 0) out[key] = details[key]
	}
	if (Number.isSafeInteger(details.resetsAt) && details.resetsAt > 0) out.resetsAt = details.resetsAt
	if (typeof details.plan === 'string' && PLANS.has(details.plan)) out.plan = details.plan
	if (typeof details.requiredPlan === 'string' && PLANS.has(details.requiredPlan)) out.requiredPlan = details.requiredPlan
	return out
}

export function businessQuotaExhausted(snapshot, usedBytes, details = {}) {
	const usage = snapshot?.usage ?? {}
	const used = Number.isSafeInteger(usedBytes) ? Math.max(usedBytes, usage.usedBytes ?? 0) : (usage.usedBytes ?? 0)
	return new BillingError(BILLING_CODES.BUSINESS_QUOTA_EXHAUSTED,
		'本月远程文件与预览额度已用完；文字聊天与直连仍可使用。', {
			...quotaDetails({
				windowId: usage.windowId, usedBytes: used, limitBytes: usage.limitBytes,
				resetsAt: usage.resetsAt, plan: snapshot?.plan,
			}),
			...quotaDetails(details),
		})
}

const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const fail = (field, reason = 'is invalid') => {
	throw new BillingError(BILLING_CODES.UPDATE_REQUIRED, `relay entitlement ${field} ${reason}`, { field })
}
export const isText = (value, limit = PLAIN_LIMIT) => typeof value === 'string' && value.length > 0 && value.length <= limit
export const isCount = value => Number.isSafeInteger(value) && value >= 0
const isPositive = value => Number.isSafeInteger(value) && value > 0

/** 阈值只由本地水位与上限推导；跨过 80%/100% 时立即变化。 */
export function usageThreshold(usage) {
	if (!Number.isSafeInteger(usage?.limitBytes)) return 0
	if (usage.usedBytes >= usage.limitBytes) return 100
	if (usage.usedBytes * 5 >= usage.limitBytes * 4) return 80
	return 0
}

/** 换代时快照必须独立：旧代际迟到的结算回包绝不能改写新路由的用量对象。 */
export function cloneSnapshot(snapshot) {
	if (!snapshot) return null
	return {
		...snapshot,
		allowedHostIds: [...snapshot.allowedHostIds],
		...(Array.isArray(snapshot.allowedRouteIds) ? { allowedRouteIds: [...snapshot.allowedRouteIds] } : {}),
		usage: { ...snapshot.usage },
	}
}

/** 统一时间：ISO-8601 UTC 字符串（`2026-12-31T23:59:59Z`）、毫秒/秒数字与可空字段。
 * 返回毫秒；可空字段的 null/undefined 返回 null（Free 没有到期时间）。
 */
export function readTimestamp(value, field, { nullable = false } = {}) {
	if (value === null || value === undefined) {
		if (nullable) return null
		fail(field, 'is missing')
	}
	if (typeof value === 'string') {
		if (value.length === 0 || value.length > 64) fail(field)
		const parsed = Date.parse(value)
		if (!Number.isSafeInteger(parsed) || parsed < 0) fail(field)
		return parsed
	}
	if (!isPositive(value)) fail(field)
	// 产品契约是毫秒；兼容旧服务端的秒级 epoch。
	return value < 100_000_000_000 ? value * 1_000 : value
}

function readUsage(raw) {
	if (!plain(raw)) fail('usage')
	if (!isText(raw.windowId)) fail('usage.windowId')
	if (!isCount(raw.usedBytes)) fail('usage.usedBytes')
	if (raw.limitBytes !== null && !isCount(raw.limitBytes)) fail('usage.limitBytes')
	const resetsAt = readTimestamp(raw.resetsAt, 'usage.resetsAt')
	if (!THRESHOLDS.has(raw.threshold)) fail('usage.threshold')
	return {
		windowId: raw.windowId,
		usedBytes: raw.usedBytes,
		limitBytes: raw.limitBytes,
		resetsAt,
		threshold: raw.threshold,
	}
}

/** 权益快照严格按 PD101–PD108/共同接口字段校验；未知字段视作协议升级，不静默接受。 */
export function readEntitlement(payload) {
	const raw = plain(payload?.entitlement) ? payload.entitlement : payload
	if (!plain(raw)) fail('snapshot', 'is missing')
	if (!isText(raw.userId)) fail('userId')
	if (!PLANS.has(raw.plan)) fail('plan')
	if (!SUBSCRIPTION_STATES.has(raw.subscriptionState)) fail('subscriptionState')
	if (!isPositive(raw.entitlementRevision)) fail('entitlementRevision')
	if (typeof raw.canRelay !== 'boolean') fail('canRelay')
	if (typeof raw.canRelayLocalWeb !== 'boolean') fail('canRelayLocalWeb')
	if (!isPositive(raw.maxPairedHosts)) fail('maxPairedHosts')
	if (!Array.isArray(raw.allowedHostIds) || raw.allowedHostIds.length > HOST_LIMIT ||
		!raw.allowedHostIds.every(value => isText(value, 128))) fail('allowedHostIds')
	const allowedRouteIds = Array.isArray(raw.allowedRouteIds)
		? raw.allowedRouteIds.filter(value => isText(value, 128))
		: undefined
	if (typeof raw.willRenew !== 'boolean') fail('willRenew')
	if (raw.nextPlan !== null && !PLANS.has(raw.nextPlan)) fail('nextPlan')
	// Free 的到期时间明确为 null；收费档位必须给出可解析时间。
	const entitlementEndsAt = readTimestamp(raw.entitlementEndsAt, 'entitlementEndsAt', { nullable: true })
	if (entitlementEndsAt === null && raw.plan !== 'free') fail('entitlementEndsAt', 'is required')
	const usage = readUsage(raw.usage ?? payload?.usage)
	return Object.freeze({
		userId: raw.userId,
		plan: raw.plan,
		subscriptionState: raw.subscriptionState,
		entitlementRevision: raw.entitlementRevision,
		entitlementEndsAt,
		willRenew: raw.willRenew,
		nextPlan: raw.nextPlan,
		canRelay: raw.canRelay,
		canRelayLocalWeb: raw.canRelayLocalWeb,
		maxPairedHosts: raw.maxPairedHosts,
		allowedHostIds: Object.freeze([...raw.allowedHostIds]),
		...(allowedRouteIds !== undefined ? { allowedRouteIds: Object.freeze([...allowedRouteIds]) } : {}),
		usage,
	})
}

/** 该快照是否仍在有效期内：Free 的 null 表示没有订阅到期时间。 */
export const entitlementActive = (snapshot, now) =>
	Boolean(snapshot) && (snapshot.entitlementEndsAt === null || snapshot.entitlementEndsAt > now)

/** Noise 内下发给手机的投影：能力位与该路由快照只走加密通道。 */
export function billingActivation(snapshot, { available = true } = {}) {
	if (!snapshot) return null
	const entitlement = {
		userId: snapshot.userId,
		plan: snapshot.plan,
		subscriptionState: snapshot.subscriptionState,
		entitlementRevision: snapshot.entitlementRevision,
		entitlementEndsAt: snapshot.entitlementEndsAt,
		willRenew: snapshot.willRenew,
		nextPlan: snapshot.nextPlan,
		canRelay: snapshot.canRelay,
		canRelayLocalWeb: snapshot.canRelayLocalWeb,
		maxPairedHosts: snapshot.maxPairedHosts,
		allowedHostIds: [...snapshot.allowedHostIds],
		...(Array.isArray(snapshot.allowedRouteIds) ? { allowedRouteIds: [...snapshot.allowedRouteIds] } : {}),
		usage: { ...snapshot.usage },
	}
	// 同时给 `billing.plan` 与 `billing.entitlement.plan` 两种读取方式，移动端可渐进接入。
	return {
		version: 1,
		available,
		...entitlement,
		entitlement,
		capabilities: {
			businessTransfer: snapshot.canRelay === true,
			relayLocalWeb: snapshot.canRelayLocalWeb === true,
			thumbnailsFree: true,
			textChatFree: true,
		},
	}
}

export const newOperationId = () => randomBytes(16).toString('hex')
