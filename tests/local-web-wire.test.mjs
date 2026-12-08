// Issue #11 Phase 2 D2 #4：本地网页预览二进制帧（flag 6/7）与 HTTP gzip。
//
// 覆盖固定报文：双向混连、flag 4/5 兼容、6 KiB/15 KiB/16 KiB 与偏移边界、
// 错 RPC/错 grant、gzip 阈值与四种回退；真实 socket 生命周期见 local-web-wire-sockets.test.mjs。
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'

import {
	acquireCompression, applyGzip, gzipWorthwhile, isGzipCandidate, prepareHttpRequest, readHttpChunk, releaseCompression,
	LEGACY_CHUNK_BYTES,
} from '../local-web-http.js'
import {
	decodeLocalWebRecord, encodeLocalWebRecord, HTTP_DATA_BYTES, HTTP_FIRST_BYTES,
	MAX_WIRE_BYTES, MAX_WIRE_HEADER, MAX_WIRE_PAYLOAD, WIRE_DOWN_FLAG, WIRE_UP_FLAG,
} from '../local-web-wire.js'
import { RelaySecureSocket } from '../relay-secure-socket.js'

const TAG_BYTES = 16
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
		sent, readyState: 1, bufferedAmount: 0, terminated: false,
		send(data, _options, done) { sent.push(Buffer.from(data)); done?.() },
		terminate() { this.terminated = true },
	}
}

function harness() {
	const socket = fakeSocket()
	const adapter = new RelaySecureSocket(socket, fakeNoise, {}, 'wifi', () => true, false)
	return { socket, adapter }
}

const cipher = plaintext => Buffer.from(fakeNoise.encrypt({}, Buffer.from(plaintext).toString('base64')), 'base64')
const plaintextOf = data => Buffer.from(fakeNoise.decrypt({}, Buffer.from(data).toString('base64')), 'base64')

function asyncSource(buffer, size = 1024) {
	return (async function* chunks() {
		for (let offset = 0; offset < buffer.length; offset += size) yield buffer.subarray(offset, offset + size)
	})()
}

function gzipInput(overrides = {}) {
	const prepared = { method: 'GET', path: '/app.js', headers: {}, ...overrides.prepared }
	const metadata = { status: 200, ...overrides.metadata }
	metadata.headers = {
		'cache-control': 'public, max-age=60', 'content-type': 'text/javascript', 'content-length': '4096',
		...overrides.headers,
	}
	return { args: overrides.args ?? { acceptGzip: true }, prepared, metadata, wire: overrides.wire ?? true }
}

/* ---------------- 编解码：flag 6/7 与固定头 ---------------- */

test('flag 6/7 records round-trip header and raw bytes', () => {
	const body = Buffer.from([0, 1, 2, 255])
	const down = { rid: 'i7', kind: 'localWebRead', offset: 6144, eof: false }
	const payload = encodeLocalWebRecord(WIRE_DOWN_FLAG, down, body)
	assert.equal(payload.readUInt16BE(0), Buffer.byteLength(JSON.stringify(down)))
	const decoded = decodeLocalWebRecord(WIRE_DOWN_FLAG, payload)
	assert.deepEqual(decoded.header, down)
	assert.deepEqual(decoded.body, body)

	const up = { rid: 'i9', kind: 'localWebSocketWrite', id: 'grant-1', socketId: 's1' }
	const upload = decodeLocalWebRecord(WIRE_UP_FLAG, encodeLocalWebRecord(WIRE_UP_FLAG, up, Buffer.from('hi')))
	assert.deepEqual(upload.header, up)
	assert.equal(upload.body.toString(), 'hi')
})

test('wrong flag/kind/rpc/grant or truncated headers are rejected', () => {
	const header = { rid: 'i1', kind: 'localWebRequest', status: 200, headers: {}, offset: 0, eof: false }
	assert.throws(() => encodeLocalWebRecord(5, header), /invalid wire flag/)
	assert.throws(() => decodeLocalWebRecord(8, encodeLocalWebRecord(6, header)), /invalid wire flag/)
	assert.throws(() => decodeLocalWebRecord(6, encodeLocalWebRecord(6, { ...header, kind: 'localWebWrite' })), /invalid wire kind/)
	assert.throws(() => decodeLocalWebRecord(6, encodeLocalWebRecord(6, { ...header, rid: 's1' })), /invalid wire rpc id/)
	assert.throws(() => decodeLocalWebRecord(7, encodeLocalWebRecord(7,
		{ rid: 'i2', kind: 'localWebSocketWrite', id: '', socketId: 's1' })), /socket identity/)
	/* 错 grant：flag 7 必须带 grant id 与 socketId。 */
	assert.throws(() => decodeLocalWebRecord(7, encodeLocalWebRecord(7,
		{ rid: 'i2', kind: 'localWebSocketWrite', id: 'grant', socketId: 's1' })
		.subarray(0, 5)), /invalid wire header/)
	assert.throws(() => decodeLocalWebRecord(6, Buffer.from([0, 0, 123])), /header length/)
})

test('records stay inside the 16 KiB frame boundary (6 KiB first / 15 KiB data)', () => {
	assert.equal(HTTP_FIRST_BYTES, 6 * 1024)
	assert.equal(HTTP_DATA_BYTES, 15 * 1024)
	assert.equal(MAX_WIRE_BYTES, 16 * 1024)
	assert.equal(MAX_WIRE_HEADER, 8 * 1024)
	assert.equal(MAX_WIRE_PAYLOAD, MAX_WIRE_BYTES - 1)
	const header = { rid: 'i1', kind: 'localWebRequest', status: 200, headers: {}, offset: 0, eof: false }
	const fit = encodeLocalWebRecord(6, header, Buffer.alloc(HTTP_DATA_BYTES))
	assert.equal(fit.length + 1 <= MAX_WIRE_BYTES, true)
	assert.throws(() => encodeLocalWebRecord(6, header, Buffer.alloc(MAX_WIRE_BYTES)), /too large/)
	assert.throws(() => encodeLocalWebRecord(6, { ...header, rid: 'i1'.padEnd(2000, '0') },
		Buffer.alloc(HTTP_DATA_BYTES)), /too large/)
})

test('the complete serialized JSON header, not just headers/cookies, is capped at 8 KiB', () => {
	const header = { rid: 'i1', kind: 'localWebRequest', status: 200, headers: {}, offset: 0, eof: false }
	const oversized = { ...header, headers: { 'x-test': 'a'.repeat(MAX_WIRE_HEADER) } }
	assert.throws(() => encodeLocalWebRecord(6, oversized, Buffer.alloc(1)), /header too large/)
	/* 只有 RPC 字段本身超限、metadata 很小的情况也必须被拒收。 */
	const rpcHeavy = { rid: 'i1', kind: 'localWebRequest', status: 200, headers: {}, offset: 0, eof: false,
		responseId: 'r'.repeat(MAX_WIRE_HEADER) }
	assert.throws(() => encodeLocalWebRecord(6, rpcHeavy, Buffer.alloc(1)), /header too large/)
	/* 接收侧同样执行 8 KiB 头、16 KiB−1 载荷与 15 KiB 正文上限。 */
	const validHeader = Buffer.from(JSON.stringify({ rid: 'i2', kind: 'localWebSocketWrite', id: 'g1', socketId: 's1' }))
	const bigHeader = Buffer.alloc(2 + MAX_WIRE_HEADER + 1)
	bigHeader.writeUInt16BE(MAX_WIRE_HEADER + 1, 0)
	assert.throws(() => decodeLocalWebRecord(WIRE_UP_FLAG, bigHeader), /header length/)
	const body = Buffer.concat([validHeader, Buffer.alloc(HTTP_DATA_BYTES + 1)])
	const tooBigBody = Buffer.alloc(2 + body.length)
	tooBigBody.writeUInt16BE(validHeader.length, 0)
	body.copy(tooBigBody, 2)
	assert.throws(() => decodeLocalWebRecord(WIRE_UP_FLAG, tooBigBody), /body too large/)
	const total = Buffer.alloc(MAX_WIRE_PAYLOAD + 1)
	total.writeUInt16BE(4, 0)
	total.write('{}', 2)
	assert.throws(() => decodeLocalWebRecord(WIRE_UP_FLAG, total), /record length/)
})

test('wire HTTP chunks advance offset by the exact bytes put on the wire', async () => {
	const raw = Buffer.alloc(40 * 1024, 7)
	const record = { wire: 1, offset: 0, pending: undefined, iterator: asyncSource(raw) }
	const first = await readHttpChunk(record)
	assert.equal(first.offset, 0)
	assert.equal(first.bytes.length, HTTP_FIRST_BYTES)
	assert.equal(first.eof, false)
	const second = await readHttpChunk(record)
	assert.equal(second.offset, HTTP_FIRST_BYTES)
	assert.equal(second.bytes.length, HTTP_DATA_BYTES)
	const third = await readHttpChunk(record)
	assert.equal(third.offset, HTTP_FIRST_BYTES + HTTP_DATA_BYTES)
	assert.equal(third.bytes.length, HTTP_DATA_BYTES)
	const last = await readHttpChunk(record)
	assert.equal(last.offset, HTTP_FIRST_BYTES + 2 * HTTP_DATA_BYTES)
	assert.deepEqual(last.bytes, raw.subarray(last.offset))
	assert.equal(last.eof, true)
	assert.equal(record.offset, raw.length)

	/* 旧协议仍是 32 KiB 分块。 */
	const legacy = { wire: 0, offset: 0, iterator: asyncSource(raw) }
	const block = await readHttpChunk(legacy)
	assert.equal(block.bytes.length, LEGACY_CHUNK_BYTES)
})

/* ---------------- 双向混连与 flag 4/5 兼容 ---------------- */

test('flag 7 upstream writes decode into the localWebSocketWrite RPC', () => {
	const { adapter } = harness()
	const messages = []
	adapter.on('message', message => messages.push(message))
	const payload = encodeLocalWebRecord(WIRE_UP_FLAG, { rid: 'i3', kind: 'localWebSocketWrite', id: 'g1', socketId: 's1' }, Buffer.from('abc'))
	adapter.receive(cipher(Buffer.concat([Buffer.from([WIRE_UP_FLAG]), payload])))
	assert.equal(messages.length, 1)
	assert.equal(messages[0].id, 'i3')
	assert.equal(messages[0].ns, 'narwal')
	assert.equal(messages[0].method, 'localWebSocketWrite')
	assert.equal(messages[0].args.wire, 1)
	assert.equal(messages[0].args.id, 'g1')
	assert.equal(messages[0].args.socketId, 's1')
	assert.equal(messages[0].args.data.toString(), 'abc')
})

test('flag 6 downstream records keep a 16 KiB single frame and flag 4/5 still work', () => {
	const { socket, adapter } = harness()
	const payload = encodeLocalWebRecord(6, { rid: 'i4', kind: 'localWebRequest', status: 200, headers: {}, offset: 0, eof: true }, Buffer.from('page'))
	adapter.send(payload, undefined, true, WIRE_DOWN_FLAG)
	assert.equal(socket.sent.length, 1)
	const frame = plaintextOf(socket.sent[0])
	assert.equal(frame[0], WIRE_DOWN_FLAG)
	assert.deepEqual(decodeLocalWebRecord(6, frame.subarray(1)).body.toString(), 'page')

	/* 旧 artifact 仍是 flag 4；超长 flag 记录被拒绝而不是被拆成续片。 */
	adapter.send(Buffer.from([9, 9]))
	assert.equal(plaintextOf(socket.sent.at(-1))[0], 4)
	const before = socket.sent.length
	let failure
	adapter.send(Buffer.alloc(MAX_WIRE_BYTES), error => { failure = error }, false, WIRE_DOWN_FLAG)
	assert.ok(failure)
	assert.equal(socket.sent.length, before)

	/* flag 5 二进制上传保持原格式。 */
	const messages = []
	adapter.on('message', message => messages.push(message))
	const header = Buffer.from(JSON.stringify({ id: 'i5', sessionId: 's', uploadId: 'u', offset: 0 }))
	const upload = Buffer.concat([Buffer.from([0, header.length]), header, Buffer.from('bytes')])
	adapter.receive(cipher(Buffer.concat([Buffer.from([5]), upload])))
	assert.equal(messages[0].method, 'attachmentUpload')
	assert.equal(messages[0].args.data.toString(), 'bytes')
})

/* ---------------- gzip 选择与回退 ---------------- */

test('gzip requires explicit opt-in, public 200 GET and a known 1 KiB–1 MiB text length', () => {
	const base = gzipInput()
	assert.equal(isGzipCandidate(base), true)
	assert.equal(isGzipCandidate({ ...base, args: {} }), false)
	assert.equal(isGzipCandidate({ ...base, args: { acceptGzip: 'true' } }), false)
	for (const [label, mutate] of [
		['cookie', value => { value.prepared.headers.cookie = 'a=b' }],
		['authorization', value => { value.prepared.headers.authorization = 'Bearer x' }],
		['range', value => { value.prepared.headers.range = 'bytes=0-1' }],
		['conditional', value => { value.prepared.headers['if-none-match'] = '"x"' }],
		['query', value => { value.prepared.path = '/app.js?v=1' }],
		['status', value => { value.metadata.status = 201 }],
		['method', value => { value.prepared.method = 'HEAD' }],
		['set-cookie', value => { value.metadata.cookies = ['a=b'] }],
		['strong etag', value => { value.metadata.headers.etag = '"v1"' }],
		['no-transform', value => { value.metadata.headers['cache-control'] = 'public, no-transform' }],
		['private cache', value => { value.metadata.headers['cache-control'] = 'private' }],
		['existing encoding', value => { value.metadata.headers['content-encoding'] = 'br' }],
		['vary wildcard', value => { value.metadata.headers.vary = '*' }],
		['vary cookie', value => { value.metadata.headers.vary = 'Cookie' }],
		['vary mixed', value => { value.metadata.headers.vary = 'Accept-Encoding, Cookie' }],
		['vary reversed mixed', value => { value.metadata.headers.vary = 'Cookie, Accept-Encoding' }],
		['wire not negotiated', value => { value.wire = false }],
		['binary type', value => { value.metadata.headers['content-type'] = 'image/png' }],
		['below 1 KiB', value => { value.metadata.headers['content-length'] = '1023' }],
		['above 1 MiB', value => { value.metadata.headers['content-length'] = String(1024 * 1024 + 1) }],
	]) {
		const value = gzipInput()
		mutate(value)
		assert.equal(isGzipCandidate(value), false, label)
	}
	/* 弱 ETag 与只声明 accept-encoding 的 Vary 仍可压缩；空 Vary 同样允许。 */
	const allowed = gzipInput()
	allowed.metadata.headers.etag = 'W/"v1"'
	allowed.metadata.headers.vary = 'Accept-Encoding'
	assert.equal(isGzipCandidate(allowed), true)
	for (const vary of [undefined, '', '   ', 'accept-encoding']) {
		const value = gzipInput()
		if (vary === undefined) delete value.metadata.headers.vary
		else value.metadata.headers.vary = vary
		assert.equal(isGzipCandidate(value), true, `vary=${JSON.stringify(vary)}`)
	}
	assert.equal(isGzipCandidate(gzipInput({ headers: { 'content-length': String(1024 * 1024) } })), true)
	assert.equal(isGzipCandidate(gzipInput({ headers: { 'content-length': '1024' } })), true)
})

test('gzip accepts exactly 20% measured saving and rejects 20% + 1 byte', () => {
	assert.equal(gzipWorthwhile(800, 1000), true)
	assert.equal(gzipWorthwhile(801, 1000), false)
	assert.equal(gzipWorthwhile(0, 1000), true)
	assert.equal(gzipWorthwhile(-1, 1000), false)
})

test('gzip only ships when the measured saving is at least 20%', async () => {
	const raw = Buffer.from('const value = "narwal";\n'.repeat(400))
	const metadata = {
		status: 200, headers: {
			'cache-control': 'public', 'content-type': 'text/javascript', 'content-length': String(raw.length),
		},
	}
	const prepared = { method: 'GET', path: '/app.js', headers: {} }
	const result = await applyGzip({ bridge: {}, args: { acceptGzip: true }, prepared, metadata, response: asyncSource(raw), wire: true })
	assert.ok(result)
	assert.equal(result.headers['content-encoding'], 'gzip')
	assert.equal(Number(result.headers['content-length']), result.body.length)
	assert.ok(result.body.length < raw.length * 0.8)
	assert.deepEqual(gunzipSync(result.body), raw)

	const noise = randomBytes(2048)
	const incompressible = await applyGzip({
		bridge: {}, args: { acceptGzip: true }, prepared,
		metadata: { status: 200, headers: { 'cache-control': 'public', 'content-type': 'text/plain', 'content-length': '2048' } },
		response: asyncSource(noise), wire: true,
	})
	assert.ok(incompressible)
	assert.equal(incompressible.headers['content-encoding'], undefined)
	assert.deepEqual(incompressible.body, noise)
})

test('a full desktop compression budget falls back to the original stream', async () => {
	const bridge = {}
	for (let index = 0; index < 4; index += 1) assert.equal(acquireCompression(bridge), true)
	assert.equal(acquireCompression(bridge), false)
	const raw = Buffer.from('x'.repeat(4096))
	const result = await applyGzip({
		bridge, args: { acceptGzip: true }, prepared: { method: 'GET', path: '/a.js', headers: {} },
		metadata: { status: 200, headers: { 'cache-control': 'public', 'content-type': 'text/plain', 'content-length': '4096' } },
		response: asyncSource(raw), wire: true,
	})
	assert.equal(result, undefined, 'no buffer is acquired when the desktop is already at four')
	releaseCompression(bridge)
	assert.equal(acquireCompression(bridge), true)
})


test('the HTTP request envelope keeps the 32 KiB form body and header limit', () => {
	const grant = { origin: 'http://127.0.0.1:3000', port: 3000 }
	const prepared = prepareHttpRequest(grant, { path: '/form', method: 'POST', body: Buffer.alloc(64, 1).toString('base64'), headers: {} })
	assert.equal(prepared.path, '/form')
	assert.equal(prepared.method, 'POST')
	assert.equal(prepared.headers['content-length'], '64')
	assert.throws(() => prepareHttpRequest(grant, { path: '/x', method: 'GET', body: 'YQ==', headers: {} }), /只支持/)
	assert.throws(() => prepareHttpRequest(grant, { path: '//evil', method: 'GET', headers: {} }), /只支持/)
})

