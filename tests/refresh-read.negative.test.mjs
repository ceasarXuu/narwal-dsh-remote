// 负例：不得因新能力损伤既有 v2 激活路径与其它模式的候选。
// 运行：NARWAL_NOISE_DIR=<repo>/packages/relay-crypto/dist/node node --test tests/
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { WebSocket, WebSocketServer } from 'ws'

const noiseDir = process.env.NARWAL_NOISE_DIR
const hasNoise = Boolean(noiseDir)
const loadNoise = async () => (await import(pathToFileURL(join(resolve(noiseDir), 'node.mjs')).href)).loadNodeNoise()

async function env(t) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-refresh-neg-'))
	const noise = await loadNoise()
	const server = createServer()
	const v2wss = new WebSocketServer({ noServer: true })
	const calls = { attach: [], read: 0 }
	const bridge = {
		store: { dir }, log: { info() {}, warn() {} }, config: {}, stopping: false,
		deps: { WS: WebSocket, WebSocketServer }, v2wss, push: null,
		attachmentUploads: { revoke() {} },
		todayTokenUsage: { read: async () => { calls.read++; return { totalTokens: 1 } } },
		rejectUpgrade(socket, status) { socket.destroy() },
		async attach(adapter) { calls.attach.push(adapter) },
	}
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = new RelayV2(bridge, noise)
	const phoneKeypair = noise.generateKeypair()
	const claimed = relay.pairings.claim(relay.pairings.create('neg'), phoneKeypair.publicKey)
	server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head, new URL(req.url, 'http://127.0.0.1')))
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(async () => {
		relay.stop(); v2wss.close(); await new Promise(done => server.close(done))
		await rm(dir, { recursive: true, force: true })
	})
	const connect = async (path = '/v2/ws') => {
		const id = claimed.record.id
		const session = noise.createSession({ pattern: 'session', initiator: true, privateKey: phoneKeypair.privateKey,
			remotePublicKey: relay.pairings.identity.publicKey, prologue: `narwal/v2/session/${id}` })
		const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}${path}?id=${id}`, { perMessageDeflate: false })
		socket.binaryType = 'arraybuffer'
		const controls = []
		let waiter
		let finished = false
		socket.on('message', data => {
			const bytes = Buffer.from(data).toString('base64')
			if (!finished) {
				noise.handshakeRead(session, bytes)
				finished = noise.isHandshakeFinished(session)
				if (!finished) socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
				return
			}
			const plaintext = Buffer.from(noise.decrypt(session, bytes), 'base64')
			const body = [0, 1, 3].includes(plaintext[0]) ? plaintext.subarray(1) : plaintext
			const value = JSON.parse(body.toString('utf8'))
			if (waiter) { waiter(value); waiter = undefined } else controls.push(value)
		})
		await new Promise(done => socket.once('open', done))
		socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
		const next = () => controls.length ? Promise.resolve(controls.shift()) : new Promise(ok => { waiter = ok })
		const send = plain => socket.send(Buffer.from(noise.encrypt(session, plain.toString('base64')), 'base64'), { binary: true })
		const closed = new Promise(ok => socket.once('close', ok))
		return { socket, next, send, closed }
	}
	return { bridge, relay, calls, connect, pairId: claimed.record.id }
}

test('existing activate path still works after the capability is advertised', { skip: !hasNoise }, async t => {
	const e = await env(t)
	const c = await e.connect()
	const offer = await c.next()
	assert.equal(offer.type, 'offer')
	assert.equal(offer.capabilities?.refreshRead, true)
	c.send(Buffer.from(JSON.stringify({ type: 'activate', compactReplies: true })))
	const activated = await c.next()
	assert.equal(activated.type, 'activated')
	assert.equal(e.calls.attach.length, 1)
	c.socket.terminate()
})

test('pair mode and non-wifi transports never advertise the capability', { skip: !hasNoise }, async t => {
	const { refreshCapability } = await import('../refresh-read.js')
	assert.equal(refreshCapability('pair', 'wifi'), false)
	assert.equal(refreshCapability('pair', 'relay'), false)
	assert.equal(refreshCapability('session', 'relay'), false)
	assert.equal(refreshCapability('session', 'wifi'), true)
	assert.equal(refreshCapability('session', undefined), false)
	assert.equal(refreshCapability(undefined, 'wifi'), false)
})

test('relay-transport candidate is answered without the capability', { skip: !hasNoise }, async t => {
	const { refreshCapability } = await import('../refresh-read.js')
	assert.equal(refreshCapability('session', 'relay'), false)
})

test('unknown control type on a fresh candidate still terminates as before', { skip: !hasNoise }, async t => {
	const e = await env(t)
	const c = await e.connect()
	assert.equal((await c.next()).type, 'offer')
	// 旧行为：非 activate 记录 → terminate、不 attach
	c.send(Buffer.from(JSON.stringify({ type: 'somethingElse' })))
	await c.closed
	assert.equal(e.calls.attach.length, 0)
	assert.equal(e.calls.read, 0)
})

test('a slow read cannot exceed the existing candidate bound and never attaches or fakes a value', { skip: !hasNoise, timeout: 25_000 }, async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-refresh-slow-'))
	const noise = await loadNoise()
	const server = createServer()
	const v2wss = new WebSocketServer({ noServer: true })
	const calls = { attach: 0 }
	const bridge = {
		store: { dir }, log: { info() {}, warn() {} }, config: {}, stopping: false,
		deps: { WS: WebSocket, WebSocketServer }, v2wss, push: null,
		attachmentUploads: { revoke() {} },
		// 永不 resolve 的读取：只能由读取窗口回收，绝不能回 0、回 ok:true 或留下半开连接。
		todayTokenUsage: { read: () => new Promise(() => {}) },
		rejectUpgrade(socket) { socket.destroy() },
		async attach() { calls.attach++ },
	}
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = new RelayV2(bridge, noise)
	const phoneKeypair = noise.generateKeypair()
	const claimed = relay.pairings.claim(relay.pairings.create('slow'), phoneKeypair.publicKey)
	server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head, new URL(req.url, 'http://127.0.0.1')))
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(async () => {
		relay.stop(); v2wss.close(); await new Promise(done => server.close(done))
		await rm(dir, { recursive: true, force: true })
	})
	const id = claimed.record.id
	const session = noise.createSession({ pattern: 'session', initiator: true, privateKey: phoneKeypair.privateKey,
		remotePublicKey: relay.pairings.identity.publicKey, prologue: `narwal/v2/session/${id}` })
	const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/v2/ws?id=${id}`, { perMessageDeflate: false })
	socket.binaryType = 'arraybuffer'
	const frames = []
	let finished = false
	socket.on('message', data => {
		const bytes = Buffer.from(data).toString('base64')
		if (!finished) {
			noise.handshakeRead(session, bytes)
			finished = noise.isHandshakeFinished(session)
			if (!finished) socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
			return
		}
		frames.push(JSON.parse(Buffer.from(noise.decrypt(session, bytes), 'base64').toString('utf8')))
	})
	await new Promise(done => socket.once('open', done))
	socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
	await new Promise(done => setTimeout(done, 200))
	const todayStart = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	socket.send(Buffer.from(noise.encrypt(session, Buffer.from(JSON.stringify({ type: 'refreshRead',
		day: { start: todayStart, end: new Date(new Date(todayStart).setDate(new Date(todayStart).getDate() + 1)).getTime() } })).toString('base64')), 'base64'), { binary: true })
	const closed = await new Promise(done => { socket.once('close', code => done(code)); setTimeout(() => done('still-open'), 14_000) })
	assert.notEqual(closed, 'still-open', 'candidate must be reclaimed by the read window')
	// 绝不因为「读不到」而伪造 refreshUsage ok:true 或 0
	assert.equal(frames.some(frame => frame.type === 'refreshUsage' && frame.ok === true), false)
	// 读不完也必须回一帧白名单错误，而不是静默断线：手机据此区分桥超时与网络故障。
	const failure = frames.find(frame => frame.type === 'refreshUsage' && frame.ok === false)
	assert.ok(failure, 'a read that never finishes must still be answered with an error frame')
	assert.equal(failure.error.code, 'narwal/refresh-timeout')
	assert.equal(calls.attach, 0)
})
