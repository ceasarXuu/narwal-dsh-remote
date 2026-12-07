// 本机配对面板：`/tokens`（从 bridge-panel.js 抽出）与 `/relay-access` 中继设置接口。
//
// 两条硬约束：
// 1. 只服务本机回环面板；不参与手机令牌鉴权。
// 2. 响应零凭据泄露：token/resume/邀请码/账户秘密一律不回显。邀请码只在请求体里出现
//    一次，兑换后立即从内存丢弃，绝不落盘（store 只保存候选账户/桌面秘密）。
import { MAX_PAIRINGS } from './token-store.js?device-pairing'
import { pairHosts, relaySummary, replyJson } from './bridge-pairing.js'
import { localWebStatus, revokeLocalWeb } from './local-web.js?websocket-preview'
import { PAIR_ID, publicPairing } from './relay-pairing-store.js'
import { configuredRelayUrl } from './relay-v2.js'

/** 请求体读取（与 bridge-panel 共用）；超过上限抛 RangeError。 */
export function readBody(req, limit = Infinity) {
	return new Promise((resolve, reject) => {
		const chunks = []
		let size = 0
		req.on('data', chunk => {
			size += chunk.length
			if (size <= limit) chunks.push(chunk)
		})
		req.on('end', () => {
			if (size > limit) reject(new RangeError('Request body too large'))
			else resolve(Buffer.concat(chunks).toString('utf8'))
		})
		req.on('error', reject)
	})
}

function panelToken(token) {
	if (!token) return null
	const { deviceId, ...visible } = token
	return visible
}

/** `/tokens`：配对列表与创建/改名/移除；中继材料只以脱敏摘要出现。 */
export async function handleTokens(bridge, req, res, { corsHeaders, localPanel, localWebPanel, v2, audit }) {
	if (req.method === 'GET') {
		const relayOrigin = configuredRelayUrl(bridge)
		replyJson(res, corsHeaders, {
			pairHost: pairHosts(bridge)[0],
			// 只表示入口，绝不代表已兑换的凭据；非法配置直接省略。
			...(relayOrigin ? { relayUrl: relayOrigin } : {}),
			tokens: [...bridge.store.list().map(panelToken), ...(v2?.pairings.list().map(record => ({
				...publicPairing(record, v2?.converged ? relaySummary(v2, record) : null),
				...(localWebPanel && record.phoneKey ? { localWeb: localWebStatus(bridge, record.id) } : {}),
			})) ?? [])],
			maxPairings: MAX_PAIRINGS,
		})
		return
	}
	let body
	try { body = JSON.parse(await readBody(req, 2_048)) } catch { body = {} }
	if (bridge.stopping || res.destroyed) return
	if (body?.action === 'create') {
		// D2-A：配对邀请里没有任何中继凭据或邀请码。
		if (body.relay != null) return replyJson(res, corsHeaders, { ok: false, error: 'relay-invite-unavailable' }, 422)
		if (v2) {
			if (!v2.converged) return replyJson(res, corsHeaders, { ok: false, error: 'pairing-frozen' }, 503)
			let created
			try { created = await v2.create(body.label) } catch (error) {
				if (error?.code === 'PAIRING_FROZEN') return replyJson(res, corsHeaders, { ok: false, error: 'pairing-frozen' }, 503)
				return replyJson(res, corsHeaders, { ok: false, error: 'pairing-unavailable' }, 422)
			}
			if (!created) return replyJson(res, corsHeaders, { ok: false, error: 'pairing-limit' }, 409)
			audit?.('token/create', { id: created.id, label: created.label, at: Date.now() })
			return replyJson(res, corsHeaders, publicPairing(created))
		}
		const token = bridge.store.create(body?.label)
		if (!token) return replyJson(res, corsHeaders, { ok: false, error: 'pairing-limit' }, 409)
		audit?.('token/create', { id: token.id, label: token.label, at: Date.now() })
		return replyJson(res, corsHeaders, token)
	}
	if (body?.action === 'relabel' && typeof body?.id === 'string') {
		if (v2?.pairings.list().some(record => record.id === body.id)) {
			if (!v2.converged) return replyJson(res, corsHeaders, { ok: false, error: 'pairing-frozen' }, 503)
			const relabeled = v2.pairings.relabel(body.id, body.label)
			return replyJson(res, corsHeaders, { ok: true, token: publicPairing(relabeled, relaySummary(v2, relabeled)) })
		}
		audit?.('token/relabel', { id: body.id, next: String(body?.label ?? '').slice(0, 24), at: Date.now() })
		const updated = bridge.store.relabel?.(body.id, body?.label) ?? null
		return replyJson(res, corsHeaders, { ok: true, token: panelToken(updated) })
	}
	if (body?.action === 'revoke' && typeof body?.id === 'string') {
		if (v2?.pairings.list().some(record => record.id === body.id)) {
			if (!v2.converged) return replyJson(res, corsHeaders, { ok: false, error: 'pairing-frozen' }, 503)
			await v2.revoke(body.id)
			revokeLocalWeb(bridge, body.id)
			return replyJson(res, corsHeaders, { ok: true })
		}
		audit?.('token/revoke', { id: body.id, at: Date.now() })
		bridge.store.revoke?.(body.id)
		bridge.killDevicesByTokenId(body.id, 'token revoked')
		return replyJson(res, corsHeaders, { ok: true })
	}
	res.writeHead(400, corsHeaders)
	res.end()
}

const LOCAL_ERRORS = new Set(['ACCESS_ARGUMENT_INVALID', 'ACCESS_ORIGIN_INVALID', 'ACCESS_ORIGIN_MISMATCH',
	'ACCESS_DEVICE_UNKNOWN', 'ACCESS_ACCOUNT_UNKNOWN', 'ACCESS_ROUTE_UNKNOWN', 'ACCESS_OPERATION_UNKNOWN',
	'ACCESS_OPERATION_CONFLICT', 'ACCESS_EPOCH_CONFLICT', 'ACCESS_POLICY_CLOSED', 'ACCESS_RECOVER_PENDING',
	'ACCESS_RECEIPT_INVALID', 'ACCESS_EXPIRED_RECEIPT', 'ACCESS_RECONCILE_REQUIRED', 'ACCESS_ROUTE_STATE_UNSUPPORTED', 'ACCESS_READONLY'])

/** 只把本地白名单错误码/状态码回给面板，绝不回显上游 error 文本。 */
function failed(res, corsHeaders, error, known = new Set()) {
	let status = 503
	let code = 'relay-access-failed'
	if (Number.isInteger(error?.status) && error.status >= 400) {
		status = error.status === 401 ? 409 : error.status === 403 ? 409 : error.status
		code = error.status === 401 ? 'relay-invalid-credential' : error.status === 403 ? 'relay-denied'
			: error.status === 409 ? 'relay-conflict' : error.status === 429 ? 'relay-rate-limited' : 'relay-unavailable'
	} else if (LOCAL_ERRORS.has(error?.code)) {
		code = error.code
		status = ['ACCESS_RECOVER_PENDING', 'ACCESS_READONLY'].includes(error.code) ? 503
			: ['ACCESS_ARGUMENT_INVALID', 'ACCESS_ORIGIN_INVALID'].includes(error.code) ? 400
				: ['ACCESS_DEVICE_UNKNOWN', 'ACCESS_ACCOUNT_UNKNOWN', 'ACCESS_ROUTE_UNKNOWN', 'ACCESS_OPERATION_UNKNOWN'].includes(error.code) ? 404
					: 409
	}
	const operationId = typeof error?.operationId === 'string' && known.has(error.operationId) ? error.operationId : undefined
	return replyJson(res, { ...corsHeaders, 'cache-control': 'no-store' }, { ok: false, error: code, ...(operationId ? { operationId } : {}) }, status)
}

/**
 * `/relay-access`：查询脱敏状态/配额，或执行一次设置动作。
 *
 * 允许的动作：`redeem`、`enabled`、`default-allow`、`device-allow`、`rotate-account`、
 * `rotate-desktop`、`rotate-route`、`reconcile`。任何响应都不包含 token/resume/邀请码。
 */
const replyStatus = (res, headers, value) => replyJson(res, headers, value, value?.ok === false ? 503 : 200)

export async function handleRelayAccess(bridge, req, res, { corsHeaders }) {
	const noStore = { ...corsHeaders, 'cache-control': 'no-store' }
	const controller = bridge.relayV2?.controller
	if (!controller) return replyJson(res, noStore, { ok: false, error: 'relay-access-unavailable' }, 503)
	// 迁移未收敛：只读直连，禁止任何中继状态改写。
	if (bridge.relayV2?.converged !== true) {
		return replyJson(res, noStore, { ok: false, error: 'relay-readonly', readonly: true }, 503)
	}
	if (req.method === 'GET') {
		try { await controller.refreshQuota() } catch { /* 配额不可读时保留上一次采样 */ }
		const status = controller.status()
		return replyJson(res, noStore, status, status.ok === false ? 503 : 200)
	}
	if (req.method !== 'POST') return res.writeHead(405, noStore).end()
	if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return res.writeHead(415, noStore).end()
	let body
	try { body = JSON.parse(await readBody(req, 2_048)) } catch (error) {
		return res.writeHead(error instanceof RangeError ? 413 : 400, noStore).end()
	}
	if (bridge.stopping || res.destroyed) return
	try {
		if (body?.action === 'redeem') return replyStatus(res, noStore, await controller.redeem(body.invite, { origin: body.origin }))
		if (body?.action === 'enabled') return replyStatus(res, noStore, await controller.setEnabled(body.value === true))
		if (body?.action === 'default-allow') return replyStatus(res, noStore, await controller.setDefaultAllowRelay(body.value === true))
		if (body?.action === 'device-allow') {
			if (!PAIR_ID.test(body.id ?? '')) return replyJson(res, noStore, { ok: false, error: 'invalid-device' }, 400)
			return replyStatus(res, noStore, await controller.setDeviceRelay(body.id, body.allow === true))
		}
		if (body?.action === 'rotate-account') return replyStatus(res, noStore, await controller.rotateAccount())
		if (body?.action === 'rotate-desktop') return replyStatus(res, noStore, await controller.rotateDesktop())
		if (body?.action === 'rotate-route') return replyStatus(res, noStore, await controller.rotateRoute(body.id))
		if (body?.action === 'reconcile') {
			if (!/^[0-9a-f]{32}$/.test(body.operationId ?? '')) return replyJson(res, noStore, { ok: false, error: 'invalid-operation' }, 400)
			return replyStatus(res, noStore, await controller.reconcile(body.operationId))
		}
		return replyJson(res, noStore, { ok: false, error: 'invalid-action' }, 400)
	} catch (error) {
		bridge.log.warn('relay access request failed: %s', error?.message ?? String(error))
		return failed(res, corsHeaders, error, controller.knownOperationIds?.() ?? new Set())
	}
}
