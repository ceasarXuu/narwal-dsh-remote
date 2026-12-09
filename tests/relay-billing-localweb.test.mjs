// #10 D：Pro 专属 Relay localWeb 门禁、直连永久免费、HTTP gzip/WS 按线上正文计费、
// 额度耗尽后的结构化错误与在途 grant 收敛。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { handleDeviceFrame } from '../bridge-rpc.js'
import { invokeLocalWeb, revokeLocalWeb } from '../local-web.js'
import { decodeLocalWebRecord } from '../local-web-wire.js'
import { RelayAccessHttp } from '../relay-access-http.js'
import { createRelayBilling } from '../relay-billing-sync.js'
import { entitlementSnapshot, startBillingRelay } from './helpers/relay-billing-mock.mjs'

const PAIR = '1'.repeat(32)
const DESKTOP_TOKEN = 'd'.repeat(64)
const PHONE_KEY = 'p'.repeat(64)

function relayState(origin) {
	return {
		policy: { enabled: true, defaultAllowRelay: false },
		accountsByOrigin: { [origin]: { ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: 'a'.repeat(64),
			desktopToken: DESKTOP_TOKEN, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' } },
		accessRoutes: { [PAIR]: { routeId: PAIR, origin, ownerId: 'owner_1', relayDesktopId: 'desk_1',
			routeEpoch: 1, expiresAt: Date.now() + 3_600_000, remoteState: 'active', phoneToken: 'e'.repeat(64) } },
		devices: { [PAIR]: { phoneKey: PHONE_KEY, allowRelay: true, authorityId: '3'.repeat(32), revision: 1,
			authorityState: 'granted', selectedRoute: { kind: 'access', origin, routeId: PAIR } } },
	}
}

function bridgeFor() {
	const bridge = {
		stopping: false, devices: new Map(), sent: [], invoked: [],
		ctx: { get: () => undefined }, config: {}, localWeb: new Map(),
		relayV2: { pairings: { paired: () => true } }, log: { warn() {} },
		deps: { invoke: async request => { bridge.invoked.push(request); return { records: [], hasMore: false } } },
		send: (_device, frame) => bridge.sent.push(frame),
	}
	return bridge
}

function deviceFor(transport, id = 'd1') {
	return {
		tokenId: PAIR, sessionId: id, active: true, transport, peer: {}, disposed: false,
		streams: new Map(), pendingUnsub: new Set(), activityRevision: 0,
	}
}

function seedGrant(bridge, port) {
	const grant = { port, expiresAt: Date.now() + 60_000, fromLink: false,
		responses: new Map(), sockets: new Map(), wire: 0 }
	bridge.localWeb.set(PAIR, grant)
	return grant
}

async function relayHarness(t, options = {}) {
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot(options) })
	const bridge = bridgeFor()
	const http = new RelayAccessHttp({ timeoutMs: 2_000 })
	const relay = { bridge, http, access: { verify: () => relayState(server.url) } }
	const billing = createRelayBilling(relay)
	await billing.sync(PAIR, { attach: true })
	return { server, bridge, billing, relay }
}

async function bodyServer(t, body, headers = {}) {
	let hits = 0
	const server = createServer((_request, response) => {
		hits += 1
		response.writeHead(200, { 'content-length': String(body.length), ...headers })
		response.end(body)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
	return { port: server.address().port, hits: () => hits }
}

async function waitFrame(bridge, id) {
	const deadline = Date.now() + 4_000
	while (Date.now() < deadline) {
		const frame = bridge.sent.find(item => item.id === id)
		if (frame) return frame
		await new Promise(resolve => setTimeout(resolve, 2))
	}
	return undefined
}

test('Plus over Relay gets narwal/local-web-pro-required before any upstream port access', async t => {
	const body = Buffer.from('must never be served')
	const upstream = await bodyServer(t, body)
	const { bridge } = await relayHarness(t, { plan: 'plus', limitBytes: 10_000 })
	const device = deviceFor('relay')
	await assert.rejects(invokeLocalWeb(bridge, device, 'openLocalWeb', {
		url: `http://127.0.0.1:${upstream.port}/secret`, sessionId: 's1', wire: 1,
	}, 'i1'), error => {
		assert.equal(error.code, 'narwal/local-web-pro-required')
		return true
	})
	assert.equal(upstream.hits(), 0, 'the upstream service must see zero connections')
	assert.equal(bridge.localWeb.size, 0, 'no grant may be created for a rejected Pro gate')
})

test('the same Plus user previews normally over LAN and Tailscale with zero billing', async t => {
	const body = Buffer.from('direct preview body')
	for (const transport of ['lan', 'tailscale']) {
		const upstream = await bodyServer(t, body, { 'content-type': 'text/plain' })
		const { bridge, billing, server } = await relayHarness(t, { plan: 'plus', limitBytes: 10_000 })
		seedGrant(bridge, upstream.port)
		const device = deviceFor(transport)
		const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
			{ url: `http://127.0.0.1:${upstream.port}/page`, sessionId: 's1', wire: 1 }, 'i1')
		assert.equal(opened.wire, 1)
		const reply = await invokeLocalWeb(bridge, device, 'localWebRequest',
			{ id: opened.id, path: '/page', method: 'GET', headers: {} }, 'i2')
		assert.ok(Buffer.isBuffer(reply.wire))
		assert.deepEqual(decodeLocalWebRecord(6, reply.wire).body, body)
		assert.equal(upstream.hits(), 1)
		assert.equal(billing.usage(PAIR).usedBytes, 0)
		assert.equal(server.state.calls.some(call => call.path.startsWith('/v3/billing/usage/')), false)
	}
})

test('Pro Relay gzip is charged on the compressed wire body, not the upstream raw size', async t => {
	const raw = Buffer.from('<p>narwal local web gzip metering</p>\n'.repeat(1_024))
	const upstream = await bodyServer(t, raw, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=60' })
	const { bridge, billing, server } = await relayHarness(t, { plan: 'pro', limitBytes: 5_000_000 })
	seedGrant(bridge, upstream.port)
	const device = deviceFor('relay')
	const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${upstream.port}/text.txt`, sessionId: 's1', wire: 1 }, 'i1')
	const reply = await invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: opened.id, path: '/text.txt', method: 'GET', headers: {}, acceptGzip: true }, 'i2')
	const record = decodeLocalWebRecord(6, reply.wire)
	assert.equal(record.header.headers['content-encoding'], 'gzip')
	assert.ok(record.body.length < raw.length)
	assert.equal(billing.usage(PAIR).usedBytes, record.body.length)
	assert.equal(server.state.snapshot.usage.usedBytes, record.body.length)
	const reserve = server.state.calls.find(call => call.path === '/v3/billing/usage/reserve')
	assert.equal(reserve.body.bytes, record.body.length)
})

test('legacy JSON localWeb charges the base64 wire body exactly', async t => {
	const raw = Buffer.alloc(900, 4)
	const upstream = await bodyServer(t, raw, { 'content-type': 'application/octet-stream' })
	const { bridge, billing } = await relayHarness(t, { plan: 'pro', limitBytes: 10_000 })
	seedGrant(bridge, upstream.port)
	const device = deviceFor('relay')
	const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${upstream.port}/blob.bin`, sessionId: 's1' }, 'i1')
	const reply = await invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: opened.id, path: '/blob.bin', method: 'GET', headers: {} }, 'i2')
	assert.equal(typeof reply.body, 'string')
	assert.equal(Buffer.from(reply.body, 'base64').length, raw.length)
	assert.equal(billing.usage(PAIR).usedBytes, Buffer.byteLength(reply.body, 'utf8'))
})

test('Pro Relay charges both WebSocket directions by on-wire body bytes', async t => {
	const server = createServer()
	const wss = new WebSocketServer({ server })
	wss.on('connection', socket => socket.on('message', data => socket.send(data)))
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	const port = server.address().port
	t.after(async () => {
		for (const client of wss.clients) client.terminate()
		wss.close()
		server.closeAllConnections()
		await new Promise(resolve => server.close(resolve))
	})
	const { bridge, billing } = await relayHarness(t, { plan: 'pro', limitBytes: 10_000 })
	seedGrant(bridge, port)
	const device = deviceFor('relay')
	bridge.devices.set(device.sessionId, device)
	const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${port}/`, sessionId: 's1', wire: 1 }, 'i1')
	const socket = await invokeLocalWeb(bridge, device, 'localWebSocketOpen', {
		id: opened.id, path: '/', headers: {
			origin: `http://127.0.0.1:${port}`, 'sec-websocket-version': '13',
			'sec-websocket-key': Buffer.alloc(16, 3).toString('base64'),
		},
	}, 'i2')
	assert.equal(typeof socket.socketId, 'string')
	// 原始 TCP 隧道承载真实 WS 帧：客户端帧必须带掩码，回显帧由服务端生成。
	const payload = Buffer.from('ping-ws')
	const mask = Buffer.from([1, 2, 3, 4])
	const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask,
		Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]))])
	await invokeLocalWeb(bridge, device, 'localWebSocketWrite',
		{ id: opened.id, socketId: socket.socketId, wire: 1, data: frame }, 'i3')
	assert.equal(billing.usage(PAIR).usedBytes, frame.length)
	const echoed = await invokeLocalWeb(bridge, device, 'localWebSocketRead',
		{ id: opened.id, socketId: socket.socketId }, 'i4')
	const echoedBytes = echoed.body === undefined ? decodeLocalWebRecord(6, echoed.wire).body : Buffer.from(echoed.body, 'base64')
	assert.deepEqual(echoedBytes.subarray(2), payload)
	assert.equal(billing.usage(PAIR).usedBytes, frame.length + echoedBytes.length)
	await invokeLocalWeb(bridge, device, 'localWebSocketClose', { id: opened.id, socketId: socket.socketId }, 'i5')
})

test('an exhausted preview returns details and revokes grants, while text chat stays up', async t => {
	const body = Buffer.alloc(200, 5)
	const upstream = await bodyServer(t, body, { 'content-type': 'application/octet-stream' })
	const { bridge, billing } = await relayHarness(t, { plan: 'pro', limitBytes: 20 })
	seedGrant(bridge, upstream.port)
	const device = deviceFor('relay')
	const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${upstream.port}/big.bin`, sessionId: 's1', wire: 1 }, 'i1')
	await assert.rejects(invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: opened.id, path: '/big.bin', method: 'GET', headers: {} }, 'i2'), error => {
		assert.equal(error.code, 'narwal/business-quota-exhausted')
		assert.equal(error.details.usedBytes, 0)
		assert.equal(error.details.limitBytes, 20)
		assert.equal(error.details.plan, 'pro')
		assert.ok(Number.isSafeInteger(error.details.resetsAt))
		return true
	})
	assert.equal(bridge.localWeb.size, 0, 'the preview grant and its in-flight streams are closed')
	assert.equal(upstream.hits(), 1)
	/* 关闭入口仍然可用，不会因为额度耗尽而卡住手机清理。 */
	assert.deepEqual(await invokeLocalWeb(bridge, device, 'localWebClose', { id: opened.id }, 'i3'), { ok: true })

	handleDeviceFrame(bridge, device, { id: 'i4', ns: 'session', method: 'list', args: {} })
	assert.equal((await waitFrame(bridge, 'i4'))?.ok, true)
})

test('a downgrade closes the affected preview grant immediately', async t => {
	const upstream = await bodyServer(t, Buffer.from('pro preview'), { 'content-type': 'text/plain' })
	const { bridge, billing, server } = await relayHarness(t, { plan: 'pro', limitBytes: 10_000 })
	seedGrant(bridge, upstream.port)
	const device = deviceFor('relay')
	bridge.devices.set(device.sessionId, device)
	await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${upstream.port}/page`, sessionId: 's1', wire: 1 }, 'i1')
	assert.equal(bridge.localWeb.size, 1)
	server.control.setSnapshot(entitlementSnapshot({ plan: 'plus', revision: 2, limitBytes: 10_000, canRelayLocalWeb: false }))
	await billing.sync(PAIR)
	assert.equal(bridge.localWeb.size, 0)
	assert.equal(billing.activation(PAIR).capabilities.relayLocalWeb, false)
})

test('HTTP upstream body is reserved before the upstream service reads it', async t => {
	const raw = Buffer.from('narwal http request body')
	let seen = null
	let reserved = false
	const server = createServer((request, response) => {
		const chunks = []
		request.on('data', chunk => chunks.push(chunk))
		request.on('end', () => {
			seen = Buffer.concat(chunks)
			reserved = billing.server.state.calls.some(call => call.path === '/v3/billing/usage/reserve')
			response.writeHead(200, { 'content-type': 'text/plain' })
			response.end('ok')
		})
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
	const port = server.address().port
	const billing = await relayHarness(t, { plan: 'pro', limitBytes: 10_000 })
	seedGrant(billing.bridge, port)
	const device = deviceFor('relay')
	const opened = await invokeLocalWeb(billing.bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${port}/submit`, sessionId: 's1', wire: 1 }, 'i1')
	await invokeLocalWeb(billing.bridge, device, 'localWebRequest',
		{ id: opened.id, path: '/submit', method: 'POST', headers: { 'content-type': 'text/plain' },
			body: raw.toString('base64') }, 'i2')
	assert.deepEqual(seen, raw)
	assert.equal(reserved, true, 'reserve must happen before the upstream port sees the body')
	assert.equal(billing.billing.usage(PAIR).usedBytes,
		Buffer.byteLength(raw.toString('base64'), 'utf8') + Buffer.byteLength('ok'))
})

test('a WebSocket write that exactly exhausts the quota is delivered before revocation', async t => {
	const received = []
	const server = createServer()
	const wss = new WebSocketServer({ server })
	wss.on('connection', socket => socket.on('message', data => {
		received.push(Buffer.from(data))
		socket.send(data)
	}))
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(async () => {
		for (const client of wss.clients) client.terminate()
		wss.close()
		server.closeAllConnections()
		await new Promise(resolve => server.close(resolve))
	})
	const port = server.address().port
	const payload = Buffer.from('tail-block')
	const mask = Buffer.from([1, 2, 3, 4])
	const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask,
		Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]))])
	const { bridge, billing } = await relayHarness(t, { plan: 'pro', limitBytes: frame.length })
	seedGrant(bridge, port)
	const device = deviceFor('relay')
	bridge.devices.set(device.sessionId, device)
	const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${port}/`, sessionId: 's1', wire: 1 }, 'i1')
	const socket = await invokeLocalWeb(bridge, device, 'localWebSocketOpen', {
		id: opened.id, path: '/', headers: {
			origin: `http://127.0.0.1:${port}`, 'sec-websocket-version': '13',
			'sec-websocket-key': Buffer.alloc(16, 5).toString('base64'),
		},
	}, 'i2')
	await invokeLocalWeb(bridge, device, 'localWebSocketWrite',
		{ id: opened.id, socketId: socket.socketId, wire: 1, data: frame }, 'i3')
	const deadline = Date.now() + 2_000
	while (!received.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
	assert.deepEqual(received[0], payload, 'the granted block must reach the upstream before exhaustion revokes')
	assert.equal(billing.usage(PAIR).usedBytes, frame.length)
	assert.equal(bridge.localWeb.size, 0, 'exhaustion revokes only after the write completed')
	assert.deepEqual(await invokeLocalWeb(bridge, device, 'localWebClose', { id: opened.id }, 'i4'), { ok: true })
})

test('revocation targets (routeId, connectionGen) and never closes a direct preview', async t => {
	const { bridge } = await relayHarness(t, { plan: 'pro', limitBytes: 10_000 })
	const device = deviceFor('relay')
	const grant = seedGrant(bridge, 9_999)
	grant.routeId = PAIR
	grant.connectionGen = 3
	const opening = new AbortController()
	device.localWebOpening = opening
	bridge.devices.set(device.sessionId, device)
	revokeLocalWeb(bridge, PAIR, { routeId: PAIR, connectionGen: 2, current: false })
	assert.equal(bridge.localWeb.has(PAIR), true, 'an older generation must not close the current preview')
	assert.equal(opening.signal.aborted, false)
	revokeLocalWeb(bridge, PAIR, { routeId: PAIR, connectionGen: 3, current: true })
	assert.equal(bridge.localWeb.has(PAIR), false)
	assert.equal(opening.signal.aborted, true, 'in-flight link validation is cancelled with the route')

	const direct = deviceFor('lan')
	const directGrant = seedGrant(bridge, 9_998)
	directGrant.transport = 'lan'
	directGrant.routeId = undefined
	revokeLocalWeb(bridge, PAIR, { routeId: PAIR, connectionGen: 4, current: true })
	assert.equal(bridge.localWeb.has(PAIR), true, 'a direct preview is not tied to a Relay route')
})
