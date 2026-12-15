// R3（Narwal Relay v3）HTTP 客户端（#9 D2-B）。
//
// 只封装公开入口，不持有状态机：兑换、两种恢复、两种换密、路由 upsert/状态与桌面状态。
// 写请求的身份头与 body 都在这里固定，避免控制器各处手拼：
// - 账户侧：`Authorization: Bearer <accountToken>`
// - 桌面侧：`Authorization: Bearer <desktopToken>`（账户 Bearer 换桌面密时仍用 accountToken）
// - 路由：桌面 Bearer + `PUT /v3/routes/{routeId}` / `POST /v3/routes/{routeId}/state`
// 任何网络/解析失败都抛 `RelayHttpError`（`ambiguous`），由控制器决定走恢复对账。
import { canonicalOrigin } from './relay-access-schema.js'

const OPERATION_ID = /^[0-9a-f]{32}$/
const DIGEST = /^[0-9a-f]{64}$/
const ROUTE_ID = /^[0-9a-f]{32}$/
const TOKEN = /^[0-9a-f]{64}$/
// Relay 发放的 Claim 是 `UUID.64hex`；旧服务端的纯 64hex 仍兼容。
const CLAIM_TOKEN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.)?[0-9a-f]{64}$/i
// 手机侧的稳定主标识是 `desktop:<desktopId>`；裸 hostId 继续兼容。
const HOST_ID = /^(?=.{1,128}$)(?:desktop:)?[A-Za-z0-9._~-]+$/

export class RelayHttpError extends Error {
	constructor(message, { status = 0, code = null, ambiguous = false, operationId = null,
		details = null, retryable = false, entitlement = null, payload = null, retryAfter = null } = {}) {
		super(message)
		this.name = 'RelayHttpError'
		this.status = status
		this.code = code
		this.ambiguous = ambiguous
		this.operationId = operationId
		this.details = details
		this.retryable = retryable
		this.entitlement = entitlement
		this.payload = payload
		this.retryAfter = retryAfter
	}
}

const need = (value, pattern, label) => {
	if (typeof value !== 'string' || !pattern.test(value)) throw new RelayHttpError(`${label} is invalid`, { code: 'invalid-argument' })
	return value
}

export class RelayAccessHttp {
	constructor({ fetch: fetchImpl = globalThis.fetch, timeoutMs = 10_000, allowLoopbackPlaintext = true } = {}) {
		if (typeof fetchImpl !== 'function') throw new RelayHttpError('fetch is unavailable', { code: 'fetch-unavailable' })
		this.fetch = fetchImpl
		this.timeoutMs = timeoutMs
		this.originOptions = { allowLoopbackPlaintext }
	}

	async #call({ origin, path, method = 'POST', token, body, operationId = null, authenticate = true, headers = {} }) {
		const base = canonicalOrigin(origin, this.originOptions)
		if (authenticate) need(token, TOKEN, 'credential')
		const controller = typeof AbortController === 'function' ? new AbortController() : null
		const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null
		timer?.unref?.()
		try {
			let response
			try {
				response = await this.fetch(`${base}${path}`, {
					method,
					headers: {
						...(authenticate ? { authorization: `Bearer ${token}` } : {}),
						'content-type': 'application/json', accept: 'application/json', ...headers,
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					redirect: 'error',
					...(controller ? { signal: controller.signal } : {}),
				})
			} catch (error) {
				throw new RelayHttpError('relay request did not complete', { ambiguous: true, operationId, code: error?.name === 'AbortError' ? 'timeout' : 'network' })
			}
			// 超时窗口覆盖响应体读取：读体中断同样属于「回包未知」，必须进入恢复对账。
			let text
			try { text = await response.text() } catch (error) {
				throw new RelayHttpError('relay response body did not complete', { status: response.status, ambiguous: true, operationId, code: error?.name === 'AbortError' ? 'timeout' : 'network' })
			}
			let payload = null
			try { payload = text ? JSON.parse(text) : null } catch {
				throw new RelayHttpError('relay response is not JSON', { status: response.status, ambiguous: true, operationId, code: 'invalid-response' })
			}
			if (!response.ok) {
				const code = typeof payload?.code === 'string' ? payload.code
					: typeof payload?.error === 'string' ? payload.error : null
				const retryAfter = response.headers?.get?.('retry-after') ?? null
				throw new RelayHttpError(`relay rejected the request (${response.status})`, {
					status: response.status, code, operationId: payload?.operationId ?? operationId,
					details: payload?.details ?? null, retryable: payload?.retryable === true || response.status === 429,
					entitlement: payload?.entitlement ?? null, payload: payload && typeof payload === 'object' ? payload : null,
					...(retryAfter !== null ? { retryAfter } : {}),
				})
			}
			if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
				throw new RelayHttpError('relay response is empty', { status: response.status, ambiguous: true, operationId, code: 'invalid-response' })
			}
			return payload
		} finally {
			if (timer) clearTimeout(timer)
		}
	}

	async redeem({ origin, invite, operationId, accountDigest, desktopDigest }) {
		need(operationId, OPERATION_ID, 'operationId')
		need(accountDigest, DIGEST, 'accountDigest')
		need(desktopDigest, DIGEST, 'desktopDigest')
		return this.#call({ origin, path: '/v3/accounts/redeem', token: need(invite, TOKEN, 'invite'), operationId,
			body: { operationId, accountDigest, desktopDigest } })
	}

	async recoverAccount({ origin, accountToken, operationId, desktopDigest }) {
		need(operationId, OPERATION_ID, 'operationId')
		need(desktopDigest, DIGEST, 'desktopDigest')
		return this.#call({ origin, path: '/v3/accounts/recover', token: need(accountToken, TOKEN, 'accountToken'), operationId,
			body: { operationId, desktopDigest } })
	}

	async recoverOperation({ origin, credential, credentialRole, operationId, desktopDigest }) {
		need(operationId, OPERATION_ID, 'operationId')
		if (credentialRole !== 'account' && credentialRole !== 'desktop') throw new RelayHttpError('credentialRole is invalid', { code: 'invalid-argument' })
		if (desktopDigest !== undefined) need(desktopDigest, DIGEST, 'desktopDigest')
		return this.#call({ origin, path: '/v3/operations/recover', token: need(credential, TOKEN, 'credential'), operationId,
			body: { operationId, credentialRole, ...(desktopDigest === undefined ? {} : { desktopDigest }) } })
	}

	async rotateAccount({ origin, accountToken, operationId, expectedEpoch, nextDigest }) {
		need(operationId, OPERATION_ID, 'operationId')
		need(nextDigest, DIGEST, 'nextDigest')
		return this.#call({ origin, path: '/v3/accounts/account-credential', token: need(accountToken, TOKEN, 'accountToken'), operationId,
			body: { operationId, expectedEpoch, nextDigest } })
	}

	async rotateDesktop({ origin, accountToken, operationId, expectedEpoch, nextDigest }) {
		need(operationId, OPERATION_ID, 'operationId')
		need(nextDigest, DIGEST, 'nextDigest')
		return this.#call({ origin, path: '/v3/accounts/desktop-credential', token: need(accountToken, TOKEN, 'accountToken'), operationId,
			body: { operationId, expectedEpoch, nextDigest } })
	}

	async upsertRoute({ origin, desktopToken, routeId, operationId, expectedRouteEpoch, phoneDigest, resumeDigest }) {
		need(operationId, OPERATION_ID, 'operationId')
		need(phoneDigest, DIGEST, 'phoneDigest')
		if (resumeDigest !== undefined) need(resumeDigest, DIGEST, 'resumeDigest')
		return this.#call({ origin, path: `/v3/routes/${need(routeId, ROUTE_ID, 'routeId')}`, method: 'PUT',
			token: need(desktopToken, TOKEN, 'desktopToken'), operationId,
			body: { operationId, expectedRouteEpoch, phoneDigest, ...(resumeDigest === undefined ? {} : { resumeDigest }) } })
	}

	async setRouteState({ origin, desktopToken, routeId, operationId, expectedRouteEpoch, state }) {
		need(operationId, OPERATION_ID, 'operationId')
		if (!['active', 'paused', 'revoked'].includes(state)) throw new RelayHttpError('route state is invalid', { code: 'invalid-argument' })
		return this.#call({ origin, path: `/v3/routes/${need(routeId, ROUTE_ID, 'routeId')}/state`, method: 'POST',
			token: need(desktopToken, TOKEN, 'desktopToken'), operationId,
			body: { operationId, expectedRouteEpoch, state } })
	}

	async desktopStatus({ origin, desktopToken }) {
		return this.#call({ origin, path: '/v3/desktop/status', method: 'GET',
			token: need(desktopToken, TOKEN, 'desktopToken') })
	}

	/* ---------------- #10 D：匿名商业计量（只发路由/方向/窗口/操作/字节） ---------------- */

	/**
	 * 归属证明：已有路由用桌面 Bearer + routeId 幂等重挂；首次 Free 路由凭一次性
	 * `claimToken` 完成登记（此时没有既有桌面凭据，不带 Authorization）。
	 */
	async billingAttach({ origin, desktopToken, claimToken, hostId, routeId }) {
		if (claimToken === undefined) need(routeId, ROUTE_ID, 'routeId')
		if (claimToken !== undefined) need(claimToken, CLAIM_TOKEN, 'claimToken')
		if (hostId !== undefined) need(hostId, HOST_ID, 'hostId')
		return this.#call({
			origin, path: '/v3/billing/routes/attach', method: 'POST',
			token: desktopToken, authenticate: Boolean(desktopToken) || claimToken === undefined,
			body: {
				...(claimToken === undefined ? {} : { claimToken }),
				...(hostId === undefined ? {} : { hostId }),
				...(routeId === undefined ? {} : { routeId }),
			},
		})
	}

	/** 该路由的权益快照；查询串与兼容请求头都只带匿名 routeId。 */
	async billingEntitlement({ origin, desktopToken, routeId }) {
		const route = need(routeId, ROUTE_ID, 'routeId')
		return this.#call({
			origin, path: `/v3/billing/entitlement?routeId=${route}`, method: 'GET',
			token: need(desktopToken, TOKEN, 'desktopToken'),
			headers: { 'x-narwal-route-id': route },
		})
	}

	async billingReserve({ origin, desktopToken, routeId, opId, kind, direction, windowId, entitlementRevision, bytes }) {
		need(opId, OPERATION_ID, 'opId')
		if (direction !== 'up' && direction !== 'down') throw new RelayHttpError('direction is invalid', { code: 'invalid-argument' })
		if (typeof kind !== 'string' || !kind || kind.length > 64) throw new RelayHttpError('kind is invalid', { code: 'invalid-argument' })
		if (windowId !== undefined && (typeof windowId !== 'string' || !windowId || windowId.length > 128)) {
			throw new RelayHttpError('windowId is invalid', { code: 'invalid-argument' })
		}
		if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new RelayHttpError('bytes are invalid', { code: 'invalid-argument' })
		if (!Number.isSafeInteger(entitlementRevision) || entitlementRevision < 0) {
			throw new RelayHttpError('entitlementRevision is invalid', { code: 'invalid-argument' })
		}
		return this.#call({ origin, path: '/v3/billing/usage/reserve', token: need(desktopToken, TOKEN, 'desktopToken'), operationId: opId,
			body: { routeId: need(routeId, ROUTE_ID, 'routeId'), opId, kind, direction, bytes,
				...(windowId === undefined ? {} : { windowId }), entitlementRevision } })
	}

	/** `watermark` 是同一操作 ID 的累计确认字节；`final` 终结并归还剩余预约。 */
	async billingSettle({ origin, desktopToken, routeId, opId, reservationId, watermark, final, windowId }) {
		need(opId, OPERATION_ID, 'opId')
		need(reservationId, ROUTE_ID, 'reservationId')
		if (typeof final !== 'boolean') throw new RelayHttpError('final is invalid', { code: 'invalid-argument' })
		if (windowId !== undefined && (typeof windowId !== 'string' || !windowId || windowId.length > 128)) {
			throw new RelayHttpError('windowId is invalid', { code: 'invalid-argument' })
		}
		if (!Number.isSafeInteger(watermark) || watermark < 0) throw new RelayHttpError('watermark is invalid', { code: 'invalid-argument' })
		return this.#call({ origin, path: '/v3/billing/usage/settle', token: need(desktopToken, TOKEN, 'desktopToken'), operationId: opId,
			body: { routeId: need(routeId, ROUTE_ID, 'routeId'), opId, reservationId, watermark, final,
				...(windowId === undefined ? {} : { windowId }) } })
	}
}
