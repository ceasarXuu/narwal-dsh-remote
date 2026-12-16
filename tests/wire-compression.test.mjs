import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { STATUS_CODES, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import test from 'node:test'

import { WebSocket, WebSocketServer } from 'ws'

import { RelayAccessHttp } from '../relay-access-http.js'
import { echoedWireCompression, offerCapabilities } from '../relay-access-session.js'
import { RelaySecureSocket } from '../relay-secure-socket.js'
import { phoneClient } from './helpers/noise-phone.mjs'

const TAG_BYTES = 16
const noiseDir = process.env.NARWAL_NOISE_DIR
const hasNoise = Boolean(noiseDir)

const fakeNoise = {
	encrypt(_session, plaintext) {
		return Buffer.concat([Buffer.from(plaintext, 'base64'), Buffer.alloc(TAG_BYTES)]).toString('base64')
	},
	decrypt(_session, record) {
		return Buffer.from(record, 'base64').subarray(0, -TAG_BYTES).toString('base64')
	},
}

function fakeSocket() {
	const sent = []
	return {
		sent,
		readyState: 1,
		bufferedAmount: 0,
		terminated: false,
		send(data, _options, done) {
			sent.push(Buffer.from(data))
			done?.()
		},
		terminate() {
			this.terminated = true
		},
	}
}

const encryptRecord = plaintext => Buffer.from(fakeNoise.encrypt({}, Buffer.from(plaintext).toString('base64')), 'base64')
const decryptRecord = data => Buffer.from(fakeNoise.decrypt({}, Buffer.from(data).toString('base64')), 'base64')

function packCompressed(buf) {
	const deflated = deflateRawSync(buf, { level: 3 })
	const out = Buffer.allocUnsafe(4 + deflated.length)
	out.writeUInt32BE(buf.length, 0)
	deflated.copy(out, 4)
	return out
}

test('single-chunk compressed send (flag 8) and multi-chunk compressed send (flag 9 + flag 8) round-trip', () => {
	const socket = fakeSocket()
	const adapter = new RelaySecureSocket(socket, fakeNoise, {}, 'wifi', () => true, false, { wireCompression: true })

	// ~5 KB repetitive JSON compresses below 1 KB -> flag 8 single chunk
	const medium = JSON.stringify({ id: 'i1', ok: true, value: { rows: Array.from({ length: 80 }, (_, idx) => ({ idx, title: 'Workspace Item ' + idx })) } })
	adapter.send(medium)
	assert.equal(socket.sent.length, 1)
	const singlePlain = decryptRecord(socket.sent[0])
	assert.equal(singlePlain[0], 8)
	const singlePayload = singlePlain.subarray(1)
	const singleRawLen = singlePayload.readUInt32BE(0)
	assert.equal(singleRawLen, Buffer.byteLength(medium))
	assert.equal(inflateRawSync(singlePayload.subarray(4)).toString('utf8'), medium)

	// ~350 KB repetitive JSON stays > 16 KB even compressed -> flag 9 + flag 8 multi-chunk
	socket.sent.length = 0
	const large = JSON.stringify({
		id: 'i2',
		ok: true,
		value: Array.from({ length: 4000 }, (_, i) => ({
			id: `s-${i}-${(i * 2654435761 >>> 0).toString(16)}`,
			text: `Unique entry line ${i} with token ${(i * 997).toString(36)} and repeatable structure`,
		})),
	})
	adapter.send(large)
	assert.ok(socket.sent.length >= 2, 'large compressed message must fragment with flag 9 + flag 8')
	const chunks = socket.sent.map(decryptRecord)
	for (let i = 0; i < chunks.length - 1; i++) {
		assert.equal(chunks[i][0], 9)
		assert.equal(chunks[i].length, 1 + 16 * 1024)
	}
	assert.equal(chunks.at(-1)[0], 8)
	const packed = Buffer.concat(chunks.map(c => c.subarray(1)))
	assert.equal(packed.readUInt32BE(0), Buffer.byteLength(large))
	assert.equal(inflateRawSync(packed.subarray(4)).toString('utf8'), large)
})

test('interleaved compact compressed unary reply uses flag 10', async () => {
	const socket = fakeSocket()
	// Hold callbacks until we inspect writeNext interleaving
	const held = []
	socket.send = (data, _options, done) => {
		held.push({ data: Buffer.from(data), done })
	}
	const adapter = new RelaySecureSocket(socket, fakeNoise, {}, 'wifi', () => true, true, { wireCompression: true })
	// Queue a multi-chunk stream frame (> 16 KiB raw) with compress: false so it stays fragmented (chunk 1 of 2)
	const bigRaw = 'x'.repeat(24 * 1024)
	adapter.send(JSON.stringify({ id: 's1', item: bigRaw }), undefined, false, undefined, { compress: false })
	assert.equal(held.length, 1)
	assert.equal(decryptRecord(held[0].data)[0], 1)

	// Enqueue a compressible unary reply (~5 KB raw, < 1 KB compressed) while stream is mid-fragment
	const unaryReply = JSON.stringify({ id: 'i7', ok: true, value: { items: Array.from({ length: 60 }, (_, idx) => ({ idx, label: 'model-' + idx })) } })
	adapter.send(unaryReply, undefined, true)
	held.shift().done()

	assert.equal(held.length, 1)
	const interleavedPlain = decryptRecord(held[0].data)
	assert.equal(interleavedPlain[0], 10, 'interleaved compressed unary reply must carry flag 10')
	const payload = interleavedPlain.subarray(1)
	assert.equal(payload.readUInt32BE(0), Buffer.byteLength(unaryReply))
	assert.equal(inflateRawSync(payload.subarray(4)).toString('utf8'), unaryReply)
})

test('small (<1024 B), incompressible payloads, and compress:false stay uncompressed (flag 0)', () => {
	const socket = fakeSocket()
	const adapter = new RelaySecureSocket(socket, fakeNoise, {}, 'wifi', () => true, false, { wireCompression: true })

	// 1. Small (< 1024 B)
	adapter.send(JSON.stringify({ id: 'i1', ok: true, value: 'ok'.repeat(100) }))
	assert.equal(decryptRecord(socket.sent[0])[0], 0)

	// 2. Incompressible high-entropy random UTF-8 (> 1024 B, packed > 85% raw -> falls back to flag 0)
	socket.sent.length = 0
	const pool = [
		...Array.from({ length: 92 }, (_, i) => String.fromCharCode(33 + i)).filter(c => c !== '"' && c !== '\\'),
		...Array.from({ length: 400 }, (_, i) => String.fromCharCode(0x00a1 + i * 3)),
	]
	let highEntropy = ''
	while (Buffer.byteLength(highEntropy) < 1200) highEntropy += pool[randomBytes(2).readUInt16BE(0) % pool.length]
	adapter.send(JSON.stringify({ id: 'i2', ok: true, value: highEntropy }))
	assert.equal(decryptRecord(socket.sent[0])[0], 0)

	// 3. Explicit compress: false
	socket.sent.length = 0
	adapter.send(JSON.stringify({ id: 'i3', ok: true, value: 'a'.repeat(4000) }), undefined, true, undefined, { compress: false })
	assert.equal(decryptRecord(socket.sent[0])[0], 0)
})

test('receive accepts compressed single-chunk and multi-chunk uplink and rejects malformed/disallowed compression', () => {
	// Disallowed when wireCompression is false
	{
		const socket = fakeSocket()
		const adapter = new RelaySecureSocket(socket, fakeNoise, {}, 'wifi', () => true, false, { wireCompression: false })
		const packed = packCompressed(Buffer.from(JSON.stringify({ id: 'r1', ns: 'session', method: 'list', args: { pad: 'z'.repeat(2000) } })))
		assert.throws(() => adapter.receive(encryptRecord(Buffer.concat([Buffer.from([8]), packed]))), /Unexpected compressed/)
	}

	// Enabled: single & multi chunk round-trip + error guards
	{
		const socket = fakeSocket()
		const adapter = new RelaySecureSocket(socket, fakeNoise, {}, 'wifi', () => true, false, { wireCompression: true })
		const received = []
		adapter.on('message', value => received.push(value))

		const obj = { id: 'r1', ns: 'session', method: 'prompt', args: { text: 'hello '.repeat(300) } }
		const packed = packCompressed(Buffer.from(JSON.stringify(obj)))
		adapter.receive(encryptRecord(Buffer.concat([Buffer.from([8]), packed])))
		assert.deepEqual(received, [obj])

		// Multi-chunk compressed uplink
		const bigObj = {
			id: 'r2',
			ns: 'session',
			method: 'prompt',
			args: {
				list: Array.from({ length: 3000 }, (_, i) => `item-${i}-${(i * 1234567).toString(36)}-${'abcd'.repeat(2)}`),
			},
		}
		const bigPacked = packCompressed(Buffer.from(JSON.stringify(bigObj)))
		assert.ok(bigPacked.length > 16 * 1024)
		for (let offset = 0; offset < bigPacked.length; offset += 16 * 1024) {
			const part = bigPacked.subarray(offset, offset + 16 * 1024)
			const final = offset + part.length === bigPacked.length
			adapter.receive(encryptRecord(Buffer.concat([Buffer.from([final ? 8 : 9]), part])))
		}
		assert.equal(received.length, 2)
		assert.deepEqual(received[1], bigObj)

		// Mixed compressed + uncompressed fragments rejected
		const fullChunk = Buffer.alloc(16 * 1024, 0x41)
		adapter.receive(encryptRecord(Buffer.concat([Buffer.from([9]), fullChunk])))
		assert.throws(() => adapter.receive(encryptRecord(Buffer.concat([Buffer.from([0]), Buffer.from('{"a":1}')]))), /Mixed compressed/)

		// Reset on fresh adapter for size mismatch & zip bomb header tests
		const a2 = new RelaySecureSocket(fakeSocket(), fakeNoise, {}, 'wifi', () => true, false, { wireCompression: true })
		const raw = Buffer.from(JSON.stringify({ x: 'a'.repeat(1500) }))
		const wrongSize = packCompressed(raw)
		wrongSize.writeUInt32BE(raw.length + 1, 0)
		assert.throws(() => a2.receive(encryptRecord(Buffer.concat([Buffer.from([8]), wrongSize]))), /mismatch/)

		// Declared size > 2 MiB rejected before inflating
		const oversized = Buffer.from(wrongSize)
		oversized.writeUInt32BE(2 * 1024 * 1024 + 1, 0)
		assert.throws(() => a2.receive(encryptRecord(Buffer.concat([Buffer.from([8]), oversized]))), /size/)

		// Declared small size for inflated bomb (> 2 MiB) bounded cleanly
		const bombRaw = Buffer.alloc(2 * 1024 * 1024 + 1024, 0x61)
		const bombPacked = deflateRawSync(bombRaw, { level: 3 })
		const bombFrame = Buffer.allocUnsafe(1 + 4 + bombPacked.length)
		bombFrame[0] = 8
		bombFrame.writeUInt32BE(128, 1)
		bombPacked.copy(bombFrame, 5)
		assert.throws(() => a2.receive(encryptRecord(bombFrame)))
	}
})

test('RelayV2 negotiates wireCompressionV1 in offer/activate/activated and keeps legacy clients uncompressed', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-wire-compress-'))
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDir), 'node.mjs')).href)
	const noise = await loadNodeNoise()
	const server = createServer()
	const v2wss = new WebSocketServer({ noServer: true, maxPayload: 65535, perMessageDeflate: false })
	const attached = []
	const bridge = {
		store: { dir },
		log: { info() {}, warn() {} },
		config: {},
		stopping: false,
		deps: { WS: WebSocket, WebSocketServer: v2wss },
		v2wss,
		push: null,
		attachmentUploads: { revoke() {} },
		rejectUpgrade(socket, status) {
			socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
			socket.destroy()
		},
		async attach(adapter) {
			attached.push(adapter)
		},
	}
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = new RelayV2(bridge, noise, { http: new RelayAccessHttp({ timeoutMs: 2_000 }) })
	const p1 = relay.pairings.create('modern')
	const k1 = noise.generateKeypair()
	const r1 = relay.pairings.claim(p1, k1.publicKey).record
	const p2 = relay.pairings.create('legacy')
	const k2 = noise.generateKeypair()
	const r2 = relay.pairings.claim(p2, k2.publicKey).record

	server.on('upgrade', (req, socket, head) => {
		const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id')
		const record = relay.pairings.paired(id)
		v2wss.handleUpgrade(req, socket, head, ws => relay.accept(ws, 'session', record, 'wifi'))
	})
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const port = server.address().port
	t.after(async () => {
		relay.stop()
		v2wss.close()
		await new Promise(done => server.close(done))
		await rm(dir, { recursive: true, force: true })
	})

	// Modern client echoes wireCompressionV1
	const modern = phoneClient(noise, { id: r1.id, phonePrivateKey: k1.privateKey, desktopPublicKey: relay.pairings.identity.publicKey }, r1.id, `ws://127.0.0.1:${port}/v2/ws?id=${r1.id}`)
	await new Promise(resolveOpen => modern.socket.once('open', resolveOpen))
	await modern.handshake()
	const offer1 = await modern.next()
	assert.equal(offer1.capabilities.wireCompressionV1, true)
	modern.send({ type: 'activate', capabilities: { wireCompressionV1: true } })
	const activated1 = await modern.next()
	assert.equal(activated1.type, 'activated')
	assert.equal(activated1.wireCompression, true)
	assert.equal(attached.at(-1).wireCompression, true)
	modern.socket.close()

	// Legacy client omits wireCompressionV1 -> stays uncompressed
	assert.equal(offerCapabilities('session', 'wifi').wireCompressionV1, true)
	assert.equal(echoedWireCompression({ type: 'activate' }), false)
	const legacy = phoneClient(noise, { id: r2.id, phonePrivateKey: k2.privateKey, desktopPublicKey: relay.pairings.identity.publicKey }, r2.id, `ws://127.0.0.1:${port}/v2/ws?id=${r2.id}`)
	await new Promise(resolveOpen => legacy.socket.once('open', resolveOpen))
	await legacy.handshake()
	const offer2 = await legacy.next()
	assert.equal(offer2.capabilities.wireCompressionV1, true)
	legacy.send({ type: 'activate', capabilities: {} })
	const activated2 = await legacy.next()
	assert.equal(activated2.type, 'activated')
	assert.equal(Object.hasOwn(activated2, 'wireCompression'), false)
	assert.equal(attached.at(-1).wireCompression, false)
	legacy.socket.close()
})
