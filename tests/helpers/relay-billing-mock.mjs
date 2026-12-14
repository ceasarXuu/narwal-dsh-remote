// #10 D：可控的 Relay v3 商业计量模拟。严格贴合 issue10-wire-addendum §3：
// UTC 字符串时间、Free `entitlementEndsAt: null`、`reservationId`/`grantedBytes`、
// `final` 结算与四类 409/401 错误。记录每个请求的 body，供匿名性断言使用。
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'

const CLAIM = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.)?[0-9a-f]{64}$/i
const ROUTE = /^[0-9a-f]{32}$/
const OPERATION = /^[0-9a-f]{32}$/
const DAY = 86_400_000
const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const id = () => randomBytes(16).toString('hex')

const json = (res, status, body) => {
	res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
	res.end(JSON.stringify(body))
}

const readBody = req => new Promise((resolve, reject) => {
	let text = ''
	req.on('data', chunk => { text += chunk })
	req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}) } catch (error) { reject(error) } })
	req.on('error', reject)
})

/** 契约字段的最小完整快照；真实 Relay 输出 ISO-8601 UTC 字符串，Free 到期时间为 null。 */
export function entitlementSnapshot({
	plan = 'plus', revision = 1, usedBytes = 0, limitBytes = 500_000_000,
	canRelayLocalWeb = plan === 'pro',
	subscriptionState = plan === 'free' ? 'NONE' : 'ACTIVE',
	now = Date.now(),
} = {}) {
	return {
		userId: 'user_1',
		plan,
		subscriptionState,
		entitlementRevision: revision,
		entitlementEndsAt: plan === 'free' ? null : iso(now + DAY),
		willRenew: plan !== 'free',
		nextPlan: null,
		canRelay: plan !== 'free',
		canRelayLocalWeb,
		maxPairedHosts: plan === 'pro' ? 10 : plan === 'plus' ? 2 : 1,
		allowedHostIds: ['desk_1'],
		usage: {
			windowId: '2026-12', usedBytes, limitBytes,
			resetsAt: iso(now + 30 * DAY),
			threshold: limitBytes !== null && usedBytes >= limitBytes ? 100 : 0,
		},
	}
}

export async function startBillingRelay(t, options = {}) {
	const state = {
		snapshot: options.snapshot ?? entitlementSnapshot(),
		routeId: options.routeId ?? '1'.repeat(32),
		claimToken: options.claimToken ?? 'c'.repeat(64),
		desktopToken: options.desktopToken ?? 'd'.repeat(64),
		mobileToken: options.mobileToken ?? 'e'.repeat(64),
		userId: options.userId ?? 'user_1',
		reservations: new Map(),
		attached: new Set(),
		calls: [],
	}
	const control = {
		reject: new Map(),
		maxGrant: null,
		revisionMismatch: 0,
		revisionMismatchError: 'entitlement_revision_mismatch',
		reservationBusy: false,
		onRequest: null,
		setSnapshot(next) { state.snapshot = next },
		usage: () => ({ ...state.snapshot.usage }),
	}
	const thresholdOf = usage => {
		if (usage.limitBytes === null) return 0
		if (usage.usedBytes >= usage.limitBytes) return 100
		return usage.usedBytes * 5 >= usage.limitBytes * 4 ? 80 : 0
	}
	const outstanding = () => [...state.reservations.values()]
		.reduce((sum, reservation) => sum + Math.max(0, reservation.granted - reservation.watermark), 0)
	const usageBody = () => {
		const { windowId, usedBytes, limitBytes, resetsAt } = state.snapshot.usage
		return { windowId, usedBytes, limitBytes, resetsAt, threshold: thresholdOf(state.snapshot.usage) }
	}
	const quota = () => ({
		ok: false, error: 'billing_quota_exhausted', code: 'narwal/business-quota-exhausted',
		details: {
			windowId: state.snapshot.usage.windowId, usedBytes: state.snapshot.usage.usedBytes,
			limitBytes: state.snapshot.usage.limitBytes, resetsAt: state.snapshot.usage.resetsAt,
			plan: state.snapshot.plan, requiredPlan: state.snapshot.plan === 'free' ? 'plus' : 'pro',
		},
	})
	const validKeys = (body, keys) => Object.keys(body).every(key => keys.includes(key))
	const auth = req => String(req.headers.authorization ?? '').replace(/^Bearer /, '')

	const handler = async (req, res) => {
		const url = new URL(req.url, 'http://localhost')
		const body = await readBody(req)
		const token = auth(req)
		state.calls.push({ method: req.method, path: url.pathname, headers: req.headers, auth: token, body })
		control.onRequest?.({ method: req.method, path: url.pathname, body, headers: req.headers })
		if (control.reject.has(url.pathname)) {
			const rule = control.reject.get(url.pathname)
			return json(res, rule.status, rule.body ?? { ok: false, error: rule.error })
		}
		if (url.pathname === '/v3/billing/routes/attach') {
			const claim = typeof body.claimToken === 'string'
			if (claim) {
				if (!CLAIM.test(body.claimToken) || body.claimToken !== state.claimToken ||
					!validKeys(body, ['claimToken', 'hostId', 'routeId'])) {
					return json(res, 401, { ok: false, error: 'invalid_claim' })
				}
			} else {
				if (token !== state.desktopToken || !ROUTE.test(body.routeId ?? '') ||
					body.routeId !== state.routeId || !validKeys(body, ['routeId'])) {
					return json(res, 401, { ok: false, error: 'invalid_credential' })
				}
			}
			const routeId = body.routeId ?? state.routeId
			state.attached.add(routeId)
			return json(res, 200, {
				ok: true, routeId, userId: state.userId,
				...(claim ? { desktopToken: state.desktopToken, mobileToken: state.mobileToken } : {}),
				entitlement: state.snapshot,
			})
		}
		if (url.pathname === '/v3/billing/entitlement') {
			if (token !== state.desktopToken || url.searchParams.get('routeId') !== state.routeId) {
				return json(res, 401, { ok: false, error: 'invalid_credential' })
			}
			return json(res, 200, { ok: true, entitlement: state.snapshot })
		}
		if (url.pathname === '/v3/billing/usage/reserve') {
			if (token !== state.desktopToken || !ROUTE.test(body.routeId ?? '') || body.routeId !== state.routeId ||
				!OPERATION.test(body.opId ?? '') || !['up', 'down'].includes(body.direction) ||
				typeof body.kind !== 'string' || !body.kind || !Number.isSafeInteger(body.bytes) || body.bytes <= 0 ||
				!validKeys(body, ['routeId', 'opId', 'kind', 'direction', 'bytes', 'windowId', 'entitlementRevision'])) {
				return json(res, 400, { ok: false, error: 'invalid_request' })
			}
			const prior = state.reservations.get(body.opId)
			if (prior) {
				return json(res, 200, {
					ok: true, reservationId: prior.reservationId, grantedBytes: prior.granted,
					windowId: usageBody().windowId, entitlementRevision: state.snapshot.entitlementRevision,
					usage: usageBody(),
				})
			}
			if (control.revisionMismatch > 0) {
				control.revisionMismatch -= 1
				// 真实 Relay 在冲突回包里带更新后的 entitlement；重试必须使用新版本。
				state.snapshot = { ...state.snapshot,
					entitlementRevision: state.snapshot.entitlementRevision + 1 }
				return json(res, 409, { ok: false, error: control.revisionMismatchError,
					entitlement: state.snapshot })
			}
			if (control.reservationBusy) {
				return json(res, 409, { ok: false, error: 'billing_reservation_busy', code: 'narwal/billing-unavailable',
					retryable: true, details: { resetsAt: state.snapshot.usage.resetsAt } })
			}
			const usage = state.snapshot.usage
			const limit = usage.limitBytes
			const remaining = limit === null ? body.bytes : Math.max(0, limit - usage.usedBytes - outstanding())
			const granted = Math.min(body.bytes, remaining, control.maxGrant ?? body.bytes)
			if (granted <= 0) return json(res, 409, quota())
			const reservation = { reservationId: id(), granted, watermark: 0, final: false, routeId: body.routeId,
				direction: body.direction, windowId: usage.windowId }
			state.reservations.set(body.opId, reservation)
			return json(res, 200, {
				ok: true, reservationId: reservation.reservationId, grantedBytes: granted,
				windowId: usage.windowId, entitlementRevision: state.snapshot.entitlementRevision, usage: usageBody(),
			})
		}
		if (url.pathname === '/v3/billing/usage/settle') {
			if (token !== state.desktopToken || !ROUTE.test(body.routeId ?? '') || body.routeId !== state.routeId ||
				!OPERATION.test(body.opId ?? '') || typeof body.final !== 'boolean' ||
				!Number.isSafeInteger(body.watermark) || body.watermark < 0 ||
				!validKeys(body, ['routeId', 'opId', 'reservationId', 'watermark', 'final', 'windowId'])) {
				return json(res, 400, { ok: false, error: 'invalid_request' })
			}
			const prior = state.reservations.get(body.opId)
			if (!prior || prior.reservationId !== body.reservationId) {
				return json(res, 400, { ok: false, error: 'invalid_request' })
			}
			const target = Math.min(body.watermark, prior.granted)
			const released = body.final ? prior.granted - target : 0
			if (target > prior.watermark) {
				state.snapshot.usage.usedBytes += target - prior.watermark
				prior.watermark = target
			}
			prior.final = body.final
			if (body.final) state.reservations.delete(body.opId)
			return json(res, 200, {
				ok: true, settledBytes: prior.watermark, releasedBytes: released,
				windowId: prior.windowId, usage: usageBody(),
			})
		}
		return json(res, 404, { ok: false, error: 'not_found' })
	}
	const server = createServer((req, res) => { void handler(req, res) })
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		state,
		control,
		outstanding,
		close: () => server.closeAllConnections(),
	}
}
