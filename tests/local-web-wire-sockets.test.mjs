// Issue #11 Phase 2 D2 #4：#1 的真实 socket 读语义与本地网页端到端生命周期。
//
// 这里只用真实 Node socket / HTTP upgrade / TCP 服务验证空闲读、空 EOF、末块带数据
// EOF、关闭与撤销唤醒，以及 grant/wire/gzip 的端到端行为。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { connect as connectSocket, createServer as createSocketServer } from 'node:net'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'

import { LEGACY_CHUNK_BYTES } from '../local-web-http.js'
import { closeLocalWebDevice, invokeLocalWeb, revokeLocalWeb } from '../local-web.js'
import { LocalWebSocket, LEGACY_READ_WAIT, WIRE_READ_WAIT, waitForReadable } from '../local-web-socket.js'
import { decodeLocalWebRecord, HTTP_DATA_BYTES, HTTP_FIRST_BYTES, WIRE_DOWN_FLAG } from '../local-web-wire.js'

/* 确定性的伪随机正文：base64 后约 25% 可压缩，避免测试依赖熵源。 */
function deterministicBase64(size) {
	const raw = Buffer.alloc(size)
	let value = 2463534242
	for (let index = 0; index < raw.length; index += 4) {
		value ^= value << 13; value >>>= 0
		value ^= value >>> 17
		value ^= value << 5; value >>>= 0
		raw[index] = value & 255
		raw[index + 1] = (value >>> 8) & 255
		raw[index + 2] = (value >>> 16) & 255
		raw[index + 3] = (value >>> 24) & 255
	}
	return raw.toString('base64')
}

async function drainWireResponse(bridge, device, grantId, record, prefix) {
	let offset = record.body.length
	let eof = record.header.eof
	while (!eof) {
		const reply = await invokeLocalWeb(bridge, device, 'localWebRead',
			{ id: grantId, responseId: record.header.responseId, offset }, `${prefix}${offset}`)
		const next = decodeLocalWebRecord(WIRE_DOWN_FLAG, reply.wire)
		eof = next.header.eof
		offset += next.body.length
	}
}

test('gzip buffer slots are held until EOF/revoke and the fifth paused response streams', async t => {
	/* base64 随机正文约有 25% gzip 收益，压缩后仍大于首块 6 KiB，因此响应会停在未读完状态。 */
	const body = Buffer.from(deterministicBase64(200 * 1024))
	const port = await localServer(t, body, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=60' })
	const { bridge, grant } = bridgeFor(port, 1)
	const device = deviceOf()
	await invokeLocalWeb(bridge, device, 'openLocalWeb', { url: `http://127.0.0.1:${port}/a.txt`, sessionId: 's', wire: 1 }, 'i1')
	const records = []
	for (let index = 0; index < 5; index += 1) {
		const reply = await invokeLocalWeb(bridge, device, 'localWebRequest',
			{ id: grant.id, path: '/a.txt', method: 'GET', headers: {}, acceptGzip: true }, `i${index + 2}`)
		records.push(decodeLocalWebRecord(WIRE_DOWN_FLAG, reply.wire))
	}
	/* 压缩完成不等于生命周期结束：四个槽位仍被尚未读完的缓冲响应占用。 */
	assert.equal(bridge.localWebCompressions, 4)
	for (const record of records.slice(0, 4)) {
		assert.equal(record.header.headers['content-encoding'], 'gzip')
		assert.equal(record.header.eof, false)
	}
	assert.equal(records[4].header.headers['content-encoding'], undefined, 'the fifth request falls back to streaming')
	assert.equal(records[4].header.eof, false)

	/* EOF 释放一个槽位后，新请求可以重新进入缓冲 gzip。 */
	await drainWireResponse(bridge, device, grant.id, records[0], 'i')
	assert.equal(bridge.localWebCompressions, 3)
	const next = await invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: grant.id, path: '/a.txt', method: 'GET', headers: {}, acceptGzip: true }, 'i9')
	assert.equal(decodeLocalWebRecord(WIRE_DOWN_FLAG, next.wire).header.headers['content-encoding'], 'gzip')

	/* 撤销/断线一次性归还剩余槽位。 */
	revokeLocalWeb(bridge, 't')
	assert.equal(bridge.localWebCompressions, 0)
})

test('gzip stays off for a legacy JSON grant even when acceptGzip is sent', async t => {
	const body = Buffer.from('<p>narwal local web</p>\n'.repeat(64))
	const port = await localServer(t, body, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' })
	const { bridge, grant } = bridgeFor(port, 0)
	const device = deviceOf()
	await invokeLocalWeb(bridge, device, 'openLocalWeb', { url: `http://127.0.0.1:${port}/index.html`, sessionId: 's' }, 'i1')
	const reply = await invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: grant.id, path: '/index.html', method: 'GET', headers: {}, acceptGzip: true }, 'i2')
	assert.equal(Buffer.isBuffer(reply.wire), false)
	assert.equal(reply.headers['content-encoding'], undefined)
	assert.deepEqual(Buffer.from(reply.body, 'base64'), body)
})


/* ---------------- 24 秒空闲读与带数据 EOF ---------------- */

function fakeReadable(bytes, { ended = false } = {}) {
	const socket = new EventEmitter()
	let left = bytes
	socket.readableLength = left.length
	socket.read = count => {
		const chunk = left.subarray(0, count)
		left = left.subarray(count)
		socket.readableLength = left.length
		return chunk
	}
	socket.readableEnded = ended
	socket.destroyed = false
	return socket
}

test('wire idle reads wait 24 s, well under the 30 s RPC timeout', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	assert.ok(WIRE_READ_WAIT < 30_000)
	assert.ok(WIRE_READ_WAIT > LEGACY_READ_WAIT)
	let woke = false
	const socket = new EventEmitter()
	const wait = waitForReadable(socket, WIRE_READ_WAIT).then(() => { woke = true })
	t.mock.timers.tick(WIRE_READ_WAIT - 1)
	await Promise.resolve()
	assert.equal(woke, false)
	t.mock.timers.tick(1)
	await wait
	assert.equal(woke, true)

	/* 数据到达立即唤醒，不等满 24 秒。 */
	const data = new EventEmitter()
	const early = waitForReadable(data, WIRE_READ_WAIT)
	data.emit('readable')
	await early
})

test('a wire read returns data and EOF in one block and allows one pending read', async () => {
	const ws = new LocalWebSocket({}, HTTP_DATA_BYTES, true)
	ws.socket = fakeReadable(Buffer.from('abc'), { ended: true })
	ws.head = Buffer.alloc(0)
	const block = await ws.read()
	assert.equal(block.bytes.toString(), 'abc')
	assert.equal(block.eof, true)

	ws.reading = true
	await assert.rejects(ws.read(), /read unavailable/)
	ws.reading = false
	assert.equal(ws.wire, true)
})

async function realSocketPair(t, onConnection) {
	let peer
	const server = createSocketServer(socket => {
		peer = socket
		onConnection(socket)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	const client = connectSocket(server.address().port, '127.0.0.1')
	t.after(() => {
		client.destroy()
		peer?.destroy()
		return new Promise(resolve => server.close(resolve))
	})
	await new Promise((resolve, reject) => {
		client.once('connect', resolve)
		client.once('error', reject)
	})
	client.pause()
	return client
}

async function upgradedWireSocket(t, data, { close = true, readWait = 500 } = {}) {
	let peer
	const server = createServer()
	server.on('upgrade', (_request, socket) => {
		peer = socket
		socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n'
			+ `sec-websocket-accept: x\r\n\r\n${data}`)
		if (close) socket.end()
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	const ws = new LocalWebSocket({}, HTTP_DATA_BYTES, true, readWait)
	t.after(() => {
		ws.close()
		peer?.destroy()
		return new Promise(resolve => server.close(resolve))
	})
	await ws.open(server.address().port, '/', { connection: 'Upgrade', upgrade: 'websocket' }, 8192)
	return ws
}

/** 先完成 upgrade，再由远端在 `read()` 已经挂起之后才发数据/结束。 */
async function pendingWireSocket(t, send, { readWait = 500 } = {}) {
	let peer
	const server = createServer()
	server.on('upgrade', (_request, socket) => {
		peer = socket
		socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n'
			+ 'sec-websocket-accept: x\r\n\r\n')
		setTimeout(() => send(socket), 20).unref()
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	const ws = new LocalWebSocket({}, HTTP_DATA_BYTES, true, readWait)
	t.after(() => {
		ws.close()
		peer?.destroy()
		return new Promise(resolve => server.close(resolve))
	})
	await ws.open(server.address().port, '/', { connection: 'Upgrade', upgrade: 'websocket' }, 8192)
	return ws
}

function waitForEnd(ws) {
	if (ws.socket.readableEnded || ws.socket.destroyed) return Promise.resolve()
	return new Promise(resolve => {
		const done = () => {
			ws.socket.off('end', done)
			ws.socket.off('close', done)
			resolve()
		}
		ws.socket.once('end', done)
		ws.socket.once('close', done)
	})
}

test('a remote end during a pending read is an empty eof:true, never a premature eof:false', async t => {
	const ws = await pendingWireSocket(t, socket => socket.end())
	const block = await ws.read()
	assert.equal(block.bytes.length, 0)
	assert.equal(block.eof, true)
})

test('a pending read returns the last block, then a follow-up read reports EOF', async t => {
	const ws = await pendingWireSocket(t, socket => {
		socket.write('abc')
		socket.end()
	})
	const first = await ws.read()
	assert.equal(first.bytes.toString(), 'abc')
	/* 数据先于 end 到达：当前读按 Node 流契约带数据 + eof:false，后续空读必须是 eof:true。 */
	assert.equal(first.eof, false)
	const last = await ws.read()
	assert.equal(last.bytes.length, 0)
	assert.equal(last.eof, true)
})

test('a real socket idle read returns an empty eof:false block after the injected timeout', async t => {
	const client = await realSocketPair(t, () => { /* keep the peer open and silent */ })
	const ws = new LocalWebSocket({}, HTTP_DATA_BYTES, true, 25)
	ws.socket = client
	ws.head = Buffer.alloc(0)
	const block = await ws.read()
	assert.equal(block.bytes.length, 0)
	assert.equal(block.eof, false, 'idle is not EOF; the mobile client keeps polling')
	ws.close()
})

test('a real socket empty EOF is reported as eof:true, never eof:false', async t => {
	const ws = await upgradedWireSocket(t, '')
	const block = await ws.read()
	assert.equal(block.bytes.length, 0)
	assert.equal(block.eof, true)
})

test('a real socket last block read after end carries data and eof:true', async t => {
	const ws = await upgradedWireSocket(t, 'abc')
	await waitForEnd(ws)
	const block = await ws.read()
	assert.equal(block.bytes.toString(), 'abc')
	assert.equal(block.eof, true)
})

test('closing a waiting wire socket wakes it with an empty EOF', async t => {
	const ws = await upgradedWireSocket(t, '', { close: false })
	const pending = ws.read()
	await new Promise(resolve => setImmediate(resolve))
	ws.close()
	const block = await pending
	assert.equal(block.bytes.length, 0)
	assert.equal(block.eof, true)
})

test('revoking the grant wakes a pending WebSocket read instead of hanging', async t => {
	let peer
	const server = createServer()
	server.on('upgrade', (_request, socket) => {
		peer = socket
		socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n'
			+ 'sec-websocket-accept: x\r\n\r\n')
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => {
		peer?.destroy()
		return new Promise(resolve => server.close(resolve))
	})
	const port = server.address().port
	const { bridge, grant } = bridgeFor(port, 1)
	const device = deviceOf()
	await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${port}/`, sessionId: 's', wire: 1 }, 'i1')
	const opened = await invokeLocalWeb(bridge, device, 'localWebSocketOpen', {
		id: grant.id, path: '/',
		headers: { origin: 'http://127.0.0.1', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
	}, 'i2')
	const pending = invokeLocalWeb(bridge, device, 'localWebSocketRead',
		{ id: grant.id, socketId: opened.socketId }, 'i3')
	while (grant.sockets.get(opened.socketId)?.reading !== true) await new Promise(resolve => setImmediate(resolve))
	revokeLocalWeb(bridge, 't')
	await assert.rejects(pending, /没有可用的本地网页预览/)
})

/* ---------------- 端到端：grant 绑定、wire 请求/读取与旧协议回退 ---------------- */

async function localServer(t, body, headers) {
	const server = createServer((_request, response) => {
		response.writeHead(200, { 'content-length': String(body.length), ...headers })
		response.end(body)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => server.close(resolve)))
	return server.address().port
}

function bridgeFor(port, wire) {
	const grant = {
		port, expiresAt: Date.now() + 60_000, fromLink: false,
		responses: new Map(), sockets: new Map(), wire, ...(wire ? {} : { wire: 0 }),
	}
	return {
		grant,
		bridge: {
			ctx: { get: () => undefined }, config: {}, relayV2: { pairings: { paired: () => true } },
			localWeb: new Map([['t', grant]]),
		},
	}
}

const deviceOf = (id = 'd1') => ({ tokenId: 't', sessionId: id, active: true, transport: 'relay', peer: {}, disposed: false })

test('openLocalWeb binds wire to the connection and a reconnect falls back to JSON', async () => {
	const { bridge, grant } = bridgeFor(1, 0)
	const device = deviceOf()
	const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: 'http://127.0.0.1:1/app', sessionId: 's', wire: 1 }, 'i1')
	assert.equal(opened.wire, 1)
	assert.equal(grant.wireDevice, device)
	/* 错 grant：RPC 里的 id 必须与当前 grant 一致。 */
	await assert.rejects(invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: 'wrong', path: '/app', method: 'GET', headers: {} }, 'i9'), /没有可用的本地网页预览/)
	/* 换路：旧连接的绑定与未完成交换一起结束。 */
	closeLocalWebDevice(bridge, device)
	assert.equal(grant.wire, 0)
	assert.equal(grant.wireDevice, undefined)
	const next = await invokeLocalWeb(bridge, deviceOf('d2'), 'openLocalWeb',
		{ url: 'http://127.0.0.1:1/app', sessionId: 's' }, 'i2')
	assert.equal(Object.hasOwn(next, 'wire'), false, 'no confirmation means the legacy JSON path')
})

test('a closed connection invalidates the old preview grant ID but keeps the port share', async t => {
	let hits = 0
	const server = createServer((_request, response) => {
		hits += 1
		response.writeHead(200, { 'content-length': '2' })
		response.end('ok')
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => server.close(resolve)))
	const port = server.address().port
	const { bridge } = bridgeFor(port, 1)
	const first = deviceOf('d1')
	const opened = await invokeLocalWeb(bridge, first, 'openLocalWeb',
		{ url: `http://127.0.0.1:${port}/app`, sessionId: 's', wire: 1 }, 'i1')
	const oldId = opened.id
	closeLocalWebDevice(bridge, first)
	const grant = bridge.localWeb.get('t')
	assert.equal(grant.port, port, 'the underlying port share survives a reconnect')
	assert.equal(grant.id, undefined, 'the preview grant ID itself is invalidated')
	const second = deviceOf('d2')
	await assert.rejects(invokeLocalWeb(bridge, second, 'localWebRequest',
		{ id: oldId, path: '/app', method: 'GET', headers: {} }, 'i2'), /没有可用的本地网页预览/)
	assert.equal(hits, 0, 'an old grant ID must never reach the upstream')
	const reopened = await invokeLocalWeb(bridge, second, 'openLocalWeb',
		{ url: `http://127.0.0.1:${port}/app`, sessionId: 's', wire: 1 }, 'i3')
	assert.notEqual(reopened.id, oldId)
	const reply = await invokeLocalWeb(bridge, second, 'localWebRequest',
		{ id: reopened.id, path: '/app', method: 'GET', headers: {} }, 'i4')
	assert.ok(reply.wire)
	assert.equal(hits, 1)
})

test('without wire confirmation the same exchange stays JSON/Base64 with 32 KiB chunks', async t => {
	const body = Buffer.alloc(40 * 1024, 3)
	const port = await localServer(t, body, { 'content-type': 'application/octet-stream' })
	const { bridge, grant } = bridgeFor(port, 0)
	const device = deviceOf()
	await invokeLocalWeb(bridge, device, 'openLocalWeb', { url: `http://127.0.0.1:${port}/b.bin`, sessionId: 's' }, 'i1')
	const first = await invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: grant.id, path: '/b.bin', method: 'GET', headers: {} }, 'i2')
	assert.equal(typeof first.body, 'string')
	assert.equal(Buffer.from(first.body, 'base64').length, LEGACY_CHUNK_BYTES)
	assert.ok(first.responseId)
	const second = await invokeLocalWeb(bridge, device, 'localWebRead',
		{ id: grant.id, responseId: first.responseId, offset: LEGACY_CHUNK_BYTES }, 'i3')
	assert.equal(Buffer.from(second.body, 'base64').length, body.length - LEGACY_CHUNK_BYTES)
	assert.equal(second.offset, LEGACY_CHUNK_BYTES)
	assert.equal(second.eof, true)
})

test('a wire HTTP exchange sends 6 KiB then 15 KiB with exact offsets', async t => {	const body = Buffer.alloc(20 * 1024, 5)
	const port = await localServer(t, body, { 'content-type': 'application/octet-stream' })
	const { bridge, grant } = bridgeFor(port, 1)
	const device = deviceOf()
	await invokeLocalWeb(bridge, device, 'openLocalWeb', { url: `http://127.0.0.1:${port}/a.bin`, sessionId: 's', wire: 1 }, 'i1')
	const first = await invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: grant.id, path: '/a.bin', method: 'GET', headers: {} }, 'i2')
	assert.ok(Buffer.isBuffer(first.wire))
	const record = decodeLocalWebRecord(6, first.wire)
	assert.equal(record.header.kind, 'localWebRequest')
	assert.equal(record.header.offset, 0)
	assert.equal(record.header.eof, false)
	assert.equal(record.body.length, HTTP_FIRST_BYTES)
	assert.deepEqual(record.body, body.subarray(0, HTTP_FIRST_BYTES))

	const second = await invokeLocalWeb(bridge, device, 'localWebRead',
		{ id: grant.id, responseId: record.header.responseId, offset: HTTP_FIRST_BYTES }, 'i3')
	const next = decodeLocalWebRecord(6, second.wire)
	assert.equal(next.header.kind, 'localWebRead')
	assert.equal(next.header.offset, HTTP_FIRST_BYTES)
	assert.equal(next.header.eof, true)
	assert.deepEqual(next.body, body.subarray(HTTP_FIRST_BYTES))
})

test('a public text response is gzipped and its wire length follows the compressed bytes', async t => {
	const body = Buffer.from('<p>narwal local web</p>\n'.repeat(1024))
	const port = await localServer(t, body, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' })
	const { bridge, grant } = bridgeFor(port, 1)
	const device = deviceOf()
	await invokeLocalWeb(bridge, device, 'openLocalWeb', { url: `http://127.0.0.1:${port}/index.html`, sessionId: 's', wire: 1 }, 'i1')
	const reply = await invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: grant.id, path: '/index.html', method: 'GET', headers: {}, acceptGzip: true }, 'i2')
	const record = decodeLocalWebRecord(6, reply.wire)
	assert.equal(record.header.headers['content-encoding'], 'gzip')
	assert.equal(Number(record.header.headers['content-length']), record.body.length)
	assert.ok(record.body.length < body.length)
	assert.deepEqual(gunzipSync(record.body), body)
})

