// 可控的本地 R3 模拟服务端：验证 D2-B 客户端的 wire 契约（不消耗任何公网配额）。
//
// 只实现 #9 D2-B 用到的公开入口。所有回执都记录在 `state.receipts`，用于验证
// `/v3/operations/recover` 与「丢回包」路径；`control.drop` 可在提交后直接销毁连接。
import { createServer } from 'node:http'

const HEX64 = /^[0-9a-f]{64}$/
const OPERATION = /^[0-9a-f]{32}$/

const json = (res, status, body) => {
	res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
	res.end(JSON.stringify(body))
}

const readBody = req => new Promise((resolve, reject) => {
	let text = ''
	req.on('data', chunk => { text += chunk })
	req.on('end', () => {
		try { resolve(text ? JSON.parse(text) : {}) } catch (error) { reject(error) }
	})
	req.on('error', reject)
})

export async function startR3(t, options = {}) {
	const state = {
		receipts: new Map(), routes: new Map(), calls: [], invite: options.invite ?? 'e'.repeat(64),
		accountEpoch: 1, desktopEpoch: 1, ownerId: 'owner_1', relayDesktopId: 'desk_1',
		quota: options.quota ?? { state: 'reachable', quotaGeneration: 1, availableBytes: null, totalBytes: 1_000,
			expiresAt: Date.now() + 86_400_000, sampledAt: Date.now() },
	}
	const control = { drop: new Set(), dropPrefix: new Set(), delay: new Map(), reject: new Map(), onRequest: null }
	const handler = async (req, res) => {
		const url = new URL(req.url, 'http://localhost')
		const auth = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
		const body = await readBody(req)
		state.calls.push({ method: req.method, path: url.pathname, auth, body })
		control.onRequest?.({ method: req.method, path: url.pathname, body })
		if (!HEX64.test(auth)) return json(res, 401, { ok: false, error: 'invalid_credential' })
		if (control.delay.has(url.pathname)) await control.delay.get(url.pathname)
		if (control.reject.has(url.pathname)) {
			const { status, error, operationId } = control.reject.get(url.pathname)
			return json(res, status, { ok: false, error, ...(operationId ? { operationId } : {}) })
		}
		const drop = control.drop.delete(url.pathname)
			|| [...control.dropPrefix].some(prefix => `${req.method} ${url.pathname}`.startsWith(prefix) || url.pathname.startsWith(prefix))
		const finish = (status, value) => {
			if (drop) {
				// 已提交但回包丢失：客户端必须走恢复对账，绝不能当失败重发。
				state.receipts.set(value?.operationId ?? body.operationId, value)
				req.socket.destroy()
				return
			}
			if (value?.operationId) state.receipts.set(value.operationId, value)
			json(res, status, value)
		}
		if (url.pathname === '/v3/accounts/redeem') {
			if (auth !== state.invite) return json(res, 401, { ok: false, error: 'invalid_credential' })
			if (!OPERATION.test(body.operationId ?? '')) return json(res, 400, { ok: false, error: 'invalid_request' })
			const prior = state.receipts.get(body.operationId)
			if (prior) return json(res, 201, prior)
			return finish(201, { ownerId: state.ownerId, relayDesktopId: state.relayDesktopId,
				accountEpoch: state.accountEpoch, desktopEpoch: state.desktopEpoch, quotaGeneration: 1,
				expiresAt: state.quota.expiresAt, operationId: body.operationId })
		}
		if (url.pathname === '/v3/accounts/recover') {
			const receipt = state.receipts.get(body.operationId)
			return receipt ? finish(200, receipt) : json(res, 401, { ok: false, error: 'invalid_credential' })
		}
		if (url.pathname === '/v3/operations/recover') {
			const receipt = state.receipts.get(body.operationId)
			if (!receipt) return json(res, 401, { ok: false, error: 'invalid_credential' })
			return finish(200, { ...receipt, operationId: body.operationId })
		}
		if (url.pathname === '/v3/accounts/account-credential') {
			const prior = state.receipts.get(body.operationId)
			if (prior) return json(res, 200, prior)
			if (body.expectedEpoch !== state.accountEpoch) return json(res, 409, { ok: false, error: 'epoch_conflict', operationId: body.operationId })
			state.accountEpoch += 1
			return finish(200, { ownerId: state.ownerId, accountEpoch: state.accountEpoch, operationId: body.operationId })
		}
		if (url.pathname === '/v3/accounts/desktop-credential') {
			const prior = state.receipts.get(body.operationId)
			if (prior) return json(res, 200, prior)
			if (body.expectedEpoch !== state.desktopEpoch) return json(res, 409, { ok: false, error: 'epoch_conflict', operationId: body.operationId })
			state.desktopEpoch += 1
			return finish(200, { relayDesktopId: state.relayDesktopId, desktopEpoch: state.desktopEpoch, operationId: body.operationId })
		}
		if (url.pathname === '/v3/desktop/status') return json(res, 200, state.quota)
		const match = /^\/v3\/routes\/([0-9a-f]{32})(\/state)?$/.exec(url.pathname)
		if (match) {
			const routeId = match[1]
			const prior = state.routes.get(routeId)
			if (match[2]) {
				if (!prior) return json(res, 401, { ok: false, error: 'invalid_credential' })
				if (body.expectedRouteEpoch !== prior.routeEpoch) return json(res, 409, { ok: false, error: 'epoch_conflict', operationId: body.operationId })
				if (!['active', 'paused', 'revoked'].includes(body.state)) return json(res, 400, { ok: false, error: 'invalid_request' })
				const same = prior.state === body.state
				const next = { routeId, routeEpoch: same ? prior.routeEpoch : prior.routeEpoch + 1, state: body.state,
					expiresAt: prior.expiresAt, operationId: body.operationId }
				state.routes.set(routeId, next)
				return finish(200, next)
			}
			if (body.expectedRouteEpoch !== (prior?.routeEpoch ?? 0)) return json(res, 409, { ok: false, error: 'epoch_conflict', operationId: body.operationId })
			const next = { routeId, routeEpoch: (prior?.routeEpoch ?? 0) + 1, state: 'active',
				expiresAt: Date.now() + 3_600_000, operationId: body.operationId }
			state.routes.set(routeId, next)
			return finish(200, next)
		}
		json(res, 404, { ok: false, error: 'not_found' })
	}
	const server = createServer((req, res) => { void handler(req, res) })
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
	return { url: `http://127.0.0.1:${server.address().port}`, state, control, close: () => server.closeAllConnections() }
}
