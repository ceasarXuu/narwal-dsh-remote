// Issue #11 Stage A：桌面端紧凑心跳 `[2, 0]` / `[2, 1]`。
//
// 覆盖三条兼容路径：紧凑帧（新手机）、flag=0 JSON（旧协议）、flag=2 JSON（
// 当前线上手机仍在使用）。畸形紧凑帧只允许被安全丢弃，不能断链或误发应答。
//
// 运行：NARWAL_NOISE_DIR=<repo>/packages/relay-crypto/dist/node node --test tests/
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { RelaySecureSocket } from '../relay-secure-socket.js'

const TAG_BYTES = 16
const noiseDir = process.env.NARWAL_NOISE_DIR
const hasNoise = Boolean(noiseDir)

/* Noise 密文 = 明文 + 16 B 认证 tag。这里只伪造信封，便于精确断言帧边界。 */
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

const record = plaintext => Buffer.from(fakeNoise.encrypt({}, Buffer.from(plaintext).toString('base64')), 'base64')
const plaintextOf = data => Buffer.from(fakeNoise.decrypt({}, Buffer.from(data).toString('base64')), 'base64')

function jsonFrame(flag, value) {
	return record(Buffer.concat([Buffer.from([flag]), Buffer.from(JSON.stringify(value))]))
}

const jsonPing = (flag, id) => jsonFrame(flag, { type: 'ping', id })

test('紧凑 [2, 0] ping 只回一帧 18 B 的 [2, 1] pong', () => {
	const { socket, adapter } = harness()
	adapter.receive(record([2, 0]))
	assert.equal(socket.sent.length, 1)
	assert.equal(socket.sent[0].length, TAG_BYTES + 2, '单帧密文必须是 18 B')
	assert.deepEqual([...plaintextOf(socket.sent[0])], [2, 1])
	assert.equal(socket.terminated, false)
})

test('传统 flag=0 JSON ping 仍回传统 flag=0 JSON pong', () => {
	const { socket, adapter } = harness()
	adapter.receive(jsonPing(0, 7))
	assert.equal(socket.sent.length, 1)
	const pong = plaintextOf(socket.sent[0])
	assert.equal(pong[0], 0)
	assert.deepEqual(JSON.parse(pong.subarray(1).toString('utf8')), { type: 'pong', id: 7 })
})

test('线上旧手机的 flag=2 JSON 心跳保持可用', () => {
	const { socket, adapter } = harness()
	adapter.receive(jsonPing(2, 11))
	assert.equal(socket.sent.length, 1)
	const pong = plaintextOf(socket.sent[0])
	assert.equal(pong[0], 2)
	assert.deepEqual(JSON.parse(pong.subarray(1).toString('utf8')), { type: 'pong', id: 11 })
})

test('新旧心跳混连：同一连接交替收三种格式，各自按原格式应答', () => {
	const { socket, adapter } = harness()
	adapter.receive(record([2, 0]))
	adapter.receive(jsonPing(0, 21))
	adapter.receive(jsonPing(2, 22))
	assert.equal(socket.sent.length, 3)
	assert.deepEqual([...plaintextOf(socket.sent[0])], [2, 1])
	assert.equal(plaintextOf(socket.sent[1])[0], 0)
	assert.deepEqual(JSON.parse(plaintextOf(socket.sent[1]).subarray(1).toString('utf8')), { type: 'pong', id: 21 })
	assert.equal(plaintextOf(socket.sent[2])[0], 2)
	assert.deepEqual(JSON.parse(plaintextOf(socket.sent[2]).subarray(1).toString('utf8')), { type: 'pong', id: 22 })
	// 混连之后紧凑心跳仍然正常。
	adapter.receive(record([2, 0]))
	assert.equal(socket.sent.length, 4)
	assert.deepEqual([...plaintextOf(socket.sent[3])], [2, 1])
})

test('新旧客户端独立连接：各自 pong 格式正确且业务消息仍可应答', () => {
	const modern = harness()
	const legacy = harness()
	const messages = []
	modern.adapter.on('message', value => messages.push(['modern', value]))
	legacy.adapter.on('message', value => messages.push(['legacy', value]))

	// 新端只发紧凑心跳，旧端只发 JSON 心跳；两条连接互不影响。
	modern.adapter.receive(record([2, 0]))
	legacy.adapter.receive(jsonPing(2, 41))
	assert.equal(modern.socket.sent.length, 1)
	assert.equal(legacy.socket.sent.length, 1)
	assert.deepEqual([...plaintextOf(modern.socket.sent[0])], [2, 1])
	const legacyPong = plaintextOf(legacy.socket.sent[0])
	assert.equal(legacyPong[0], 2)
	assert.deepEqual(JSON.parse(legacyPong.subarray(1).toString('utf8')), { type: 'pong', id: 41 })

	// 两端随后各发一条业务请求，桌面侧都按 flag=0 收到并进入派发。
	const business = id => ({ id, ns: 'narwal', method: 'sessionList', args: {} })
	modern.adapter.receive(jsonFrame(0, business('i1')))
	legacy.adapter.receive(jsonFrame(0, business('i2')))
	assert.deepEqual(messages, [['modern', business('i1')], ['legacy', business('i2')]])

	// 桌面侧的业务应答仍以 flag=0 回到各自客户端，心跳格式不受影响。
	const reply = id => ({ id, ok: true, value: { sessions: [] } })
	modern.adapter.send(JSON.stringify(reply('i1')))
	legacy.adapter.send(JSON.stringify(reply('i2')))
	assert.equal(modern.socket.sent.length, 2)
	assert.equal(legacy.socket.sent.length, 2)
	const modernReply = plaintextOf(modern.socket.sent[1])
	assert.equal(modernReply[0], 0)
	assert.deepEqual(JSON.parse(modernReply.subarray(1).toString('utf8')), reply('i1'))
	const legacyReply = plaintextOf(legacy.socket.sent[1])
	assert.equal(legacyReply[0], 0)
	assert.deepEqual(JSON.parse(legacyReply.subarray(1).toString('utf8')), reply('i2'))
})

test('畸形 flag=2 帧被安全忽略：不回复、不断链、随后仍可正常应答', () => {
	const { socket, adapter } = harness()
	const malformed = [
		['缺失 opcode', record([2])],
		['未知 opcode', record([2, 9])],
		['多余 opcode 字节', record([2, 0, 0])],
		['截断的 JSON 控制记录', record(Buffer.concat([Buffer.from([2]), Buffer.from('{"type":"ping"')]))],
		// 非法字节藏在合法 JSON 字符串里：宽容解码会替换成 U+FFFD 并回 pong，严格解码必须丢弃。
		['非法 UTF-8 字节序列', record(Buffer.concat([Buffer.from([2]), Buffer.from('{"type":"ping","id":51,"x":"'),
			Buffer.from([0xff, 0xfe, 0x80]), Buffer.from('"}')]))],
		['非对象 JSON 控制记录', record(Buffer.concat([Buffer.from([2]), Buffer.from('null')]))],
		['非法 ping id', jsonPing(2, -1)],
		['超长控制记录', record(Buffer.concat([Buffer.from([2]), Buffer.alloc(300, 0x20)]))],
	]
	for (const [label, frame] of malformed) {
		assert.doesNotThrow(() => adapter.receive(frame), label)
		assert.equal(socket.sent.length, 0, `${label} 不应产生应答`)
		assert.equal(socket.terminated, false, `${label} 不应断链`)
		assert.equal(adapter.closed, false, `${label} 不应关闭适配器`)
	}
	// 合法 pong（紧凑/JSON）同样静默。
	adapter.receive(record([2, 1]))
	adapter.receive(jsonFrame(2, { type: 'pong', id: 3 }))
	assert.equal(socket.sent.length, 0)
	// 畸形帧之后连接仍健康。
	adapter.receive(record([2, 0]))
	assert.equal(socket.sent.length, 1)
	assert.deepEqual([...plaintextOf(socket.sent[0])], [2, 1])
})

async function loadNoise() {
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDir), 'node.mjs')).href)
	return loadNodeNoise()
}

/* 主动方写首帧，双方交替读取/写入直到双方握手完成（session pattern 为两帧）。 */
function completeHandshake(noise, initiator, responder) {
	let record = Buffer.from(noise.handshakeWrite(initiator), 'base64')
	while (record) {
		noise.handshakeRead(responder, record.toString('base64'))
		if (noise.isHandshakeFinished(responder)) record = null
		else record = Buffer.from(noise.handshakeWrite(responder), 'base64')
		if (!record) break
		noise.handshakeRead(initiator, record.toString('base64'))
		if (noise.isHandshakeFinished(initiator)) break
		record = Buffer.from(noise.handshakeWrite(initiator), 'base64')
	}
	assert.equal(noise.isHandshakeFinished(initiator), true)
	assert.equal(noise.isHandshakeFinished(responder), true)
}

test('真实 Noise 下紧凑 pong 解密为 [2, 1] 且密文恰为 18 B', { skip: !hasNoise }, async () => {
	const noise = await loadNoise()
	const phoneKeys = noise.generateKeypair()
	const desktopKeys = noise.generateKeypair()
	const prologue = 'narwal/v2/session/compact-heartbeat'
	const phone = noise.createSession({
		pattern: 'session', initiator: true, privateKey: phoneKeys.privateKey,
		remotePublicKey: desktopKeys.publicKey, prologue,
	})
	const desktop = noise.createSession({
		pattern: 'session', initiator: false, privateKey: desktopKeys.privateKey,
		remotePublicKey: phoneKeys.publicKey, prologue,
	})
	completeHandshake(noise, phone, desktop)

	const socket = fakeSocket()
	const adapter = new RelaySecureSocket(socket, noise, desktop, 'wifi', () => true, false)
	const ping = Buffer.from(noise.encrypt(phone, Buffer.from([2, 0]).toString('base64')), 'base64')
	adapter.receive(ping)

	assert.equal(socket.sent.length, 1)
	assert.equal(socket.sent[0].length, 18)
	const pong = Buffer.from(noise.decrypt(phone, socket.sent[0].toString('base64')), 'base64')
	assert.deepEqual([...pong], [2, 1])
})
