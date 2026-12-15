// Relay HTTP 失败 → 桌面结构化商业错误的唯一映射（#10 D / addendum §3）。
//
// 线上错误同时带 HTTP status、`error`（机器原因）和 `code`（narwal/* 分类）。这里保留
// `details` 与重试语义，绝不把「额度永久耗尽」「并发预约占满」「权益版本过期」「能力缺失」
// 混成同一个 billing-unavailable。
import {
	BILLING_CODES, BillingError, billingUnavailable, billingUpdateRequired, businessQuotaExhausted,
	readTimestamp,
} from './relay-billing-snapshot.js'

const CAPABILITY_MISSING = new Set(['not_found', 'method_not_allowed', 'unsupported', 'billing_unsupported',
	'capability_missing', 'unimplemented'])
const DENIED = new Set(['unauthorized', 'invalid_credential', 'route_suspended', 'billing_locked'])

export const isRevisionMismatch = error => error?.code === 'entitlement_revision_mismatch' ||
	error?.code === 'epoch_conflict' || error?.payload?.error === 'entitlement_revision_mismatch' ||
	error?.payload?.error === 'epoch_conflict'

/** HTTP 429 临时限流的有界退避等待（毫秒），优先遵循服务端 Retry-After，非 429 或超出重试上限返回 null（R7-05/R8-04）。 */
export function rateLimitRetryDelayMs(error, attempt) {
	if (error?.status !== 429 || attempt >= 2) return null
	const raw = error?.headers?.get?.('retry-after') ?? error?.headers?.['retry-after'] ?? error?.retryAfter
	const secs = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : NaN
	if (Number.isFinite(secs) && secs >= 0) {
		return secs === 0 ? 0 : Math.min(Math.ceil(secs * 1000) + 50, 2_500)
	}
	return [350, 800][attempt]
}

const payloadOf = error => (error?.payload && typeof error.payload === 'object' ? error.payload : {})
const detailsOf = error => {
	const payload = payloadOf(error)
	return error?.details && typeof error.details === 'object' ? error.details : payload.details ?? {}
}

function quotaFrom(error, snapshot) {
	const details = detailsOf(error)
	const payload = payloadOf(error)
	const usage = payload.usage ?? error?.usage
	const source = {
		windowId: usage?.windowId ?? details.windowId,
		usedBytes: usage?.usedBytes ?? details.usedBytes,
		limitBytes: usage?.limitBytes ?? details.limitBytes,
		resetsAt: details.resetsAt ?? usage?.resetsAt,
		plan: details.plan ?? snapshot?.plan,
		requiredPlan: details.requiredPlan,
	}
	let resetsAt
	try { resetsAt = readTimestamp(source.resetsAt, 'details.resetsAt', { nullable: true }) } catch { resetsAt = undefined }
	return businessQuotaExhausted(snapshot, source.usedBytes, {
		windowId: source.windowId, usedBytes: source.usedBytes, limitBytes: source.limitBytes,
		resetsAt: resetsAt ?? undefined, plan: source.plan, requiredPlan: source.requiredPlan,
	})
}

const busy = error => {
	const details = detailsOf(error)
	let resetsAt
	try { resetsAt = readTimestamp(details.resetsAt, 'details.resetsAt', { nullable: true }) } catch { resetsAt = undefined }
	return billingUnavailable('reservation-busy', error, {
		retryable: true, ...(resetsAt === null || resetsAt === undefined ? {} : { resetsAt }),
	})
}

/**
 * 把任意 HTTP/传输错误收敛为 `BillingError`；已经结构化的错误原样返回。
 * `snapshot` 只用于补全旧服务端 402 响应缺失的额度细节。
 */
export function translateBillingError(error, snapshot) {
	// 只对已经归一化的 BillingError 短路；RelayHttpError 的 code 可能同样是 narwal/*，
	// 但它的 details 尚未按线上契约解析，必须继续走下面的映射。
	if (error instanceof BillingError) return error
	const payload = payloadOf(error)
	const reason = typeof payload.error === 'string' ? payload.error
		: typeof error?.code === 'string' ? error.code : null
	const status = Number(error?.status) || 0
	if (reason === 'billing_quota_exhausted' || reason === BILLING_CODES.BUSINESS_QUOTA_EXHAUSTED ||
		status === 402 || reason === 'quota_exhausted') {
		return quotaFrom(error, snapshot)
	}
	if (reason === 'billing_reservation_busy') return busy(error)
	if (CAPABILITY_MISSING.has(reason) || [404, 405, 410, 501].includes(status)) {
		return billingUpdateRequired(reason === 'billing_unsupported' ? 'capability-missing' : reason || 'capability-missing')
	}
	if (reason === 'billing_locked' || reason === 'route_suspended') {
		return billingUnavailable(reason, error)
	}
	if (DENIED.has(reason) || status === 401 || status === 403) {
		return billingUnavailable('ledger-denied', error)
	}
	if (status === 409) return billingUnavailable('ledger-conflict', error)
	if (status === 429) return billingUnavailable('ledger-rate-limited', error, { retryable: true })
	if (status >= 500 || status === 0) return billingUnavailable('ledger-unreachable', error)
	return billingUnavailable('ledger-rejected', error)
}

export { BillingError }
