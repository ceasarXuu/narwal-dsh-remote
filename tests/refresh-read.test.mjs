// TDD: 已认证直连 v2 candidate 的只读今日用量协议。
//
// 目标（task-16）：
// - offer 显式公布 refreshRead 能力，只在「已认证 + session + 直连」时给出；
// - 手机侧无需探测未知帧；旧桥直接不公布，手机不试探；
// - day 只接受「真正的今天」（本地自然日，含夏令时 23/25 小时），历史日期一律拒绝；
// - 缺结果/config 一律显式错误，绝不解释成 0；
// - 单请求原子锁；读取期间不能转 activate，读完后该候选永久失去 activate 资格；
// - 回复前再次核对配对未撤销、同身份、socket 未关闭；
// - 前台活动连接在候选消费前/中/后仍真实可读（不是只看 readyState）。
//
// 运行：NARWAL_NOISE_DIR=<repo>/packages/relay-crypto/dist/node node --test tests/
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { STATUS_CODES, createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { WebSocket, WebSocketServer } from 'ws'

const noiseDir = process.env.NARWAL_NOISE_DIR
const hasNoise = Boolean(noiseDir)

async function loadNoise() {
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDir), 'node.mjs')).href)
	return loadNodeNoise()
}

import {
	REFRESH_READ_TYPE, REFRESH_REPLY_TYPE, refreshCapability, refreshDay, refreshError, refreshReply,
} from '../refresh-read.js'

/* ---------------- 纯逻辑：能力公布 ---------------- */

test('capability is advertised only for authenticated direct session candidates', () => {
	assert.equal(refreshCapability('session', 'wifi'), true)
	assert.equal(refreshCapability('session', 'relay'), false)
	assert.equal(refreshCapability('pair', 'wifi'), false)
	assert.equal(refreshCapability('pair', 'relay'), false)
	assert.equal(refreshCapability('session', undefined), false)
})

/* ---------------- 纯逻辑：day 只接受真正的今天 ---------------- */

const noon = (y, m, d) => new Date(y, m - 1, d, 12, 0, 0, 0).getTime()

test('accepts exactly the local calendar day of now, DST safe', () => {
	const now = noon(2026, 11, 26)
	const today = refreshDay({ start: new Date(2026, 10, 26).getTime(), end: new Date(2026, 10, 27).getTime() }, now)
	assert.equal(today.start, new Date(2026, 10, 26).getTime())
	// 夏令时切换日：本地自然日可能是 23 或 25 小时，仍必须是「今天」本身
	for (const [label, day] of [['spring-forward', new Date(2026, 2, 8)], ['fall-back', new Date(2026, 10, 1)]]) {
		const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12).getTime()
		const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime()
		const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime()
		assert.doesNotThrow(() => refreshDay({ start, end }, at), label)
	}
})

test('rejects historical, future and shifted windows', () => {
	const now = noon(2026, 11, 26)
	const todayStart = new Date(2026, 10, 26).getTime()
	const todayEnd = new Date(2026, 10, 27).getTime()
	const cases = [
		['yesterday', { start: todayStart - 24 * 3600_000, end: todayEnd - 24 * 3600_000 }],
		['future', { start: todayStart + 24 * 3600_000, end: todayEnd + 24 * 3600_000 }],
		['shifted-by-hours', { start: todayStart + 3 * 3600_000, end: todayEnd + 3 * 3600_000 }],
		['same-window-wrong-length', { start: todayStart, end: todayEnd + 3600_000 }],
		['start-only', { start: todayStart }],
		['extra-keys', { start: todayStart, end: todayEnd, tz: 'UTC' }],
		['string-values', { start: String(todayStart), end: String(todayEnd) }],
		['nan', { start: Number.NaN, end: todayEnd }],
		['not-object', undefined],
	]
	for (const [label, value] of cases) {
		assert.throws(() => refreshDay(value, now), error => error?.code === 'gateway/bad-request', label)
	}
})

/* ---------------- 纯逻辑：缺结果绝不解释为 0 ---------------- */

test('reply never fabricates a zero when the read is missing or invalid', () => {
	assert.deepEqual(refreshReply({ totalTokens: 0 }), { type: REFRESH_REPLY_TYPE, ok: true, value: { totalTokens: 0 } })
	assert.deepEqual(refreshReply({ totalTokens: 1234 }), { type: REFRESH_REPLY_TYPE, ok: true, value: { totalTokens: 1234 } })
	for (const value of [undefined, null, {}, { totalTokens: undefined }, { totalTokens: -1 }, { totalTokens: 1.5 },
		{ totalTokens: '12' }, { totalTokens: Number.MAX_SAFE_INTEGER + 2 }]) {
		assert.throws(() => refreshReply(value), error => error?.code === 'narwal/token-usage-unavailable')
	}
	assert.equal(refreshError(Object.assign(new Error('x'), { code: 'gateway/bad-request' })).error.code, 'gateway/bad-request')
	assert.equal(refreshError(new Error('boom')).error.code, 'narwal/token-usage-unavailable')
	assert.equal(refreshError(Object.assign(new Error('x'), { code: 'narwal/refresh-unsupported' })).error.code, 'narwal/refresh-unsupported')
	// 读取超时必须有独立的白名单码：与「用量不可用」区分，否则手机侧只能看到断线。
	assert.equal(refreshError(Object.assign(new Error('x'), { code: 'narwal/refresh-timeout' })).error.code, 'narwal/refresh-timeout')
	// 未知错误码不能被原样透传成可被手机当业务含义的东西
	assert.equal(refreshError(Object.assign(new Error('x'), { code: 'narwal/internal' })).error.code, 'narwal/token-usage-unavailable')
})

test('error replies never leak internal messages, paths or identifiers', () => {
	const sentinels = [
		'/Volumes/secret/path/tokens.json',
		'narwal-server/push.sqlite3',
		'nv_lz9k2_abcd',
		'session-0000-1111',
		'token=deadbeef',
		'x'.repeat(4096),
	]
	for (const sentinel of sentinels) {
		for (const code of ['gateway/bad-request', 'narwal/token-usage-unavailable', 'narwal/refresh-unsupported', 'narwal/refresh-timeout', 'narwal/internal', undefined]) {
			const reply = refreshError(Object.assign(new Error(sentinel), code ? { code } : {}))
			const text = JSON.stringify(reply)
			assert.equal(text.includes(sentinel), false, `sentinel leaked for ${String(code)}`)
			assert.equal(text.length <= 256, true, 'reply must stay bounded')
			assert.ok(reply.error.message.length <= 72)
			assert.equal(typeof reply.error.message, 'string')
			// 非白名单 code 一律归一到固定 fallback，不透传原码
			if (!['gateway/bad-request', 'narwal/token-usage-unavailable', 'narwal/refresh-unsupported', 'narwal/refresh-timeout'].includes(code)) {
				assert.equal(reply.error.code, 'narwal/token-usage-unavailable')
			}
		}
	}
	const hostile = Object.assign(new Error('boom'), { code: { toString: () => '/etc/passwd' } })
	assert.equal(JSON.stringify(refreshError(hostile)).includes('/etc/passwd'), false)
})

/* ---------------- 真实加密集成 ---------------- */

function phoneClient(noise, pair, id, url) {
	const session = noise.createSession({
		pattern: 'session', initiator: true, privateKey: pair.phonePrivateKey,
		remotePublicKey: pair.desktopPublicKey, prologue: `narwal/v2/session/${id}`,
	})
	const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 65535 })
	socket.binaryType = 'arraybuffer'
	const controls = []
	let waiter
	let finished = false
	const deliver = value => (waiter ? (waiter(value), waiter = undefined) : controls.push(value))
	socket.on('message', data => {
		const bytes = Buffer.from(data).toString('base64')
		// 握手记录不是加密记录：必须区分，否则 decrypt 会报 invalid_session_state。
		if (!finished) {
			noise.handshakeRead(session, bytes)
			finished = noise.isHandshakeFinished(session)
			if (!finished) socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
			return
		}
		const plaintext = Buffer.from(noise.decrypt(session, bytes), 'base64')
		// 业务帧带 1 字节 flag 前缀（RelaySecureSocket.receive），控制记录是裸 JSON。
		const body = plaintext[0] === 0 || plaintext[0] === 1 || plaintext[0] === 3 ? plaintext.subarray(1) : plaintext
		deliver(JSON.parse(body.toString('utf8')))
	})
	const opened = new Promise((resolveOpen, rejectOpen) => {
		socket.once('open', resolveOpen)
		socket.once('error', rejectOpen)
	})
	const encrypt = plaintext => Buffer.from(noise.encrypt(session, plaintext.toString('base64')), 'base64')
	const send = control => socket.send(encrypt(Buffer.from(JSON.stringify(control))), { binary: true })
	// 激活后的业务帧必须带 flag=0 前缀，否则 RelaySecureSocket 会判为非法分段。
	const sendFrame = frame => socket.send(encrypt(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(frame))])), { binary: true })
	const handshake = async () => {
		await opened
		socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
	}
	const next = () => controls.length ? Promise.resolve(controls.shift())
		: new Promise(resolveNext => { waiter = resolveNext })
	const closed = new Promise(resolveClosed => socket.once('close', resolveClosed))
	return { socket, handshake, send, sendFrame, next, closed, controls }
}

function withTimeout(promise, ms, label) {
	return new Promise((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error(`timeout: ${label}`)), ms)
		promise.then(value => { clearTimeout(timer); resolvePromise(value) },
			error => { clearTimeout(timer); rejectPromise(error) })
	})
}

/** 客户端先收到 close 是正常的：服务端的 close 处理在同一次事件循环里稍后才跑到。 */
async function settled(read, label) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await read()) return
		await new Promise(done => setTimeout(done, 20))
	}
	assert.fail(`timeout: ${label}`)
}

async function harness(t, { read } = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-refresh-read-'))
	const noise = await loadNoise()
	const calls = { attach: 0, read: 0, readers: [] }
	const readers = []
	const server = createServer()
	const v2wss = new WebSocketServer({
		noServer: true, maxPayload: 65535, maxFragments: 8, maxBufferedChunks: 128,
		maxPendingAutoPongs: 8, perMessageDeflate: false,
	})
	const bridge = {
		store: { dir }, log: { info() {}, warn() {} }, config: {}, stopping: false,
		deps: { WS: WebSocket, WebSocketServer }, v2wss, push: null,
		attachmentUploads: { revoke() {} },
		todayTokenUsage: { read: async day => { calls.read++; return (read ?? (async () => ({ totalTokens: 4321 })))(day) } },
		rejectUpgrade(socket, status, message) {
			socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
			socket.destroy()
		},
		async attach(adapter) {
			calls.attach++
			const device = { socket: adapter, active: false, disposed: false }
			adapter.on('message', frame => {
				if (frame.method === 'setActive') {
					device.active = frame.args?.active === true
					adapter.send(JSON.stringify({ id: frame.id, ok: true, value: { active: device.active } }))
				} else if (frame.method === 'getTodayTokenUsage') {
					adapter.send(JSON.stringify({ id: frame.id, ok: true, value: { totalTokens: 77, foreground: device.active } }))
				}
			})
		},
	}
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = new RelayV2(bridge, noise)
	const pending = relay.pairings.create('refresh test')
	const phoneKeypair = noise.generateKeypair()
	const claimed = relay.pairings.claim(pending, phoneKeypair.publicKey)
	const pair = { id: claimed.record.id, phonePrivateKey: phoneKeypair.privateKey, desktopPublicKey: relay.pairings.identity.publicKey }
	server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head, new URL(req.url, 'http://127.0.0.1')))
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const port = server.address().port
	const url = `ws://127.0.0.1:${port}/v2/ws?id=${pair.id}`
	t.after(async () => {
		relay.stop()
		v2wss.close()
		await new Promise(done => server.close(done))
		await rm(dir, { recursive: true, force: true })
	})
	return { pair, url, noise, bridge, relay, calls, port }
}

function foreground(t, { pair, url, noise }) {
	const client = phoneClient(noise, pair, pair.id, url)
	return {
		...client,
		async activate() {
			await client.handshake()
			const offer = await client.next()
			assert.equal(offer.type, 'offer')
			assert.equal(offer.capabilities?.refreshRead, true)
			client.send({ type: 'activate' })
			assert.equal((await client.next()).type, 'activated')
			client.sendFrame({ id: 'i1', ns: 'narwal', method: 'setActive', args: { active: true } })
			const activated = await client.next()
			assert.equal(activated.id, 'i1')
			assert.equal(activated.value.active, true)
			return offer
		},
		async readUsage(id) {
			client.sendFrame({ id, ns: 'narwal', method: 'getTodayTokenUsage', args: { start: 0, end: 1 } })
			return await client.next()
		},
	}
}

async function candidate(t, { pair, url, noise }) {
	const client = phoneClient(noise, pair, pair.id, url)
	await client.handshake()
	const offer = await client.next()
	return { ...client, offer }
}

test('authenticated direct candidate reads today usage once, then loses activate forever', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const env = await harness(t)
	const top = await candidate(t, env)
	assert.equal(top.offer.type, 'offer')
	assert.equal(top.offer.capabilities?.refreshRead, true)
	top.send({ type: REFRESH_READ_TYPE, day: refreshDay({ start: new Date(new Date().setHours(0, 0, 0, 0)).getTime(), end: new Date(new Date(new Date().setHours(0, 0, 0, 0)).getTime() + 24 * 3600_000).getTime() }) })
	const reply = await top.next()
	assert.equal(reply.type, REFRESH_REPLY_TYPE)
	assert.equal(reply.ok, true)
	assert.deepEqual(reply.value, { totalTokens: 4321 })
	await top.closed
	// 开第二条同配对候选：能力照常公布，且第一条的读取不会污染第二条
	const second = await candidate(t, env)
	assert.equal(second.offer.capabilities?.refreshRead, true)
	second.send({ type: 'activate' })
	assert.equal((await second.next()).type, 'activated')
	assert.equal(env.calls.attach, 1)
	second.socket.terminate()
})

test('candidate cannot activate while a refresh read is in flight, nor after it', { skip: !hasNoise, timeout: 20_000 }, async t => {
	let release
	const gate = new Promise(done => { release = done })
	const env = await harness(t, { read: async () => { await gate; return { totalTokens: 9 } } })
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	c.send({ type: REFRESH_READ_TYPE, day: { start, end: new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime() } })
	// 等待桌面进入读取态，再尝试 activate 与第二条读
	await new Promise(done => setTimeout(done, 150))
	c.send({ type: 'activate' })
	// activate 发生在读取中：必须被踢线，绝不 attach / setActive
	await c.closed
	assert.equal(env.calls.attach, 0, 'refresh candidate must never attach')
	release()
	assert.equal(c.controls.length, 0, 'no reply after a rejected activate')
})

test('second refresh read on the same candidate is rejected without another desktop read', { skip: !hasNoise, timeout: 20_000 }, async t => {
	let release
	const gate = new Promise(done => { release = done })
	const env = await harness(t, { read: async () => { await gate; return { totalTokens: 5 } } })
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	const day = { start, end: new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime() }
	c.send({ type: REFRESH_READ_TYPE, day })
	await new Promise(done => setTimeout(done, 120))
	c.send({ type: REFRESH_READ_TYPE, day })
	release()
	const reply = await c.next()
	assert.equal(reply.value.totalTokens, 5)
	await c.closed
	assert.equal(env.calls.read, 1, 'only one desktop read per candidate')
})

test('historical day is rejected before any desktop read', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const env = await harness(t)
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime() - 48 * 3600_000
	c.send({ type: REFRESH_READ_TYPE, day: { start, end: start + 24 * 3600_000 } })
	const reply = await c.next()
	assert.equal(reply.type, REFRESH_REPLY_TYPE)
	assert.equal(reply.ok, false)
	assert.equal(reply.error.code, 'gateway/bad-request')
	await c.closed
	assert.equal(env.calls.read, 0)
})

test('cross-timezone day is refused instead of silently switching days', { skip: !hasNoise }, async t => {
	const env = await harness(t)
	const c = await candidate(t, env)
	// 手机在 UTC+13 时，「它的今天」与桌面本地自然日不是同一区间。
	// 桌面必须拒绝（gateway/bad-request），绝不替它换算成桌面今天，也不回退到历史范围。
	const todayStart = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	const shifted = [13 * 3600_000, -11 * 3600_000]
	for (const offset of shifted) {
		const start = todayStart + offset
		const end = new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime()
		const reply = await (async () => {
			const channel = await candidate(t, env)
			channel.send({ type: REFRESH_READ_TYPE, day: { start, end } })
			const value = await channel.next()
			await channel.closed
			return value
		})()
		assert.equal(reply.type, REFRESH_REPLY_TYPE, 'must still answer, not stay silent')
		assert.equal(reply.ok, false, 'cross-timezone day must not read')
		assert.equal(reply.error.code, 'gateway/bad-request')
		assert.equal(JSON.stringify(reply).includes('totalTokens'), false)
	}
	assert.equal(env.calls.read, 0, 'no desktop read for a foreign local day')
	c.socket.terminate()
})

test('missing usage is an explicit error, never zero', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const env = await harness(t, { read: async () => undefined })
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	c.send({ type: REFRESH_READ_TYPE, day: { start, end: new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime() } })
	const reply = await c.next()
	assert.equal(reply.ok, false)
	assert.equal(reply.error.code, 'narwal/token-usage-unavailable')
	await c.closed
})

test('revocation during the read is answered as unsupported and leaks no value', { skip: !hasNoise, timeout: 20_000 }, async t => {
	let release
	const gate = new Promise(done => { release = done })
	const env = await harness(t, { read: async () => { await gate; return { totalTokens: 123 } } })
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	c.send({ type: REFRESH_READ_TYPE, day: { start, end: new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime() } })
	await new Promise(done => setTimeout(done, 120))
	env.relay.pairings.revoke(env.pair.id)
	release()
	const reply = await c.next()
	assert.equal(reply.ok, false)
	assert.equal(reply.error.code, 'narwal/refresh-unsupported')
	assert.equal(JSON.stringify(reply).includes('123'), false)
	await c.closed
})

test('a slow read gets its own read window instead of the handshake deadline', { skip: !hasNoise, timeout: 30_000 }, async t => {
	// 读取比握手慢（要扫全部会话日志）。旧实现把 8s 握手定时器一直挂在 socket 上：
	// 这里 9s 的读取会被 terminate，连帧都不发，手机侧只能看到断线。
	const env = await harness(t, { read: async () => { await new Promise(done => setTimeout(done, 9_000)); return { totalTokens: 4321 } } })
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	c.send({ type: REFRESH_READ_TYPE, day: { start, end: new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime() } })
	const reply = await withTimeout(c.next(), 12_000, 'refreshUsage reply for a slow but successful read')
	assert.equal(reply.type, REFRESH_REPLY_TYPE)
	assert.equal(reply.ok, true)
	assert.deepEqual(reply.value, { totalTokens: 4321 })
	await c.closed
	assert.equal(env.calls.attach, 0, 'a slow read never activates')
	await settled(() => env.relay.candidates.size === 0, 'a slow read candidate is reclaimed')
})

test('a read that outlives its read window is answered with a timeout frame, never silently terminated', { skip: !hasNoise, timeout: 30_000 }, async t => {
	const env = await harness(t, { read: () => new Promise(() => {}) })
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	c.send({ type: REFRESH_READ_TYPE, day: { start, end: new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime() } })
	// 超时必须回一帧白名单错误码：只有断线会让手机侧把「桥超时」误判成「网络故障」。
	const reply = await withTimeout(c.next(), 14_000, 'refreshUsage reply for a read that never finishes')
	assert.equal(reply.type, REFRESH_REPLY_TYPE)
	assert.equal(reply.ok, false)
	assert.equal(reply.error.code, 'narwal/refresh-timeout')
	assert.equal(typeof reply.error.message, 'string')
	assert.equal(JSON.stringify(reply).includes('totalTokens'), false)
	await c.closed
	assert.equal(env.calls.attach, 0, 'a timed-out read never activates')
	await settled(() => env.relay.candidates.size === 0, 'a timed-out candidate is reclaimed')
	// 回答超时同样要保住既有语义：这一条候选已被消费，同一配对的新候选照常可读/可 activate。
	const second = await candidate(t, env)
	assert.equal(second.offer.capabilities?.refreshRead, true, 'a timeout does not poison later candidates')
	second.socket.terminate()
})

test('foreground connection stays really readable before, during and after candidate read', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const env = await harness(t)
	const fg = foreground(t, env)
	await fg.activate()
	assert.equal((await fg.readUsage('r1')).value.totalTokens, 77, 'before')
	const c = await candidate(t, env)
	const start = new Date(new Date().setHours(0, 0, 0, 0)).getTime()
	c.send({ type: REFRESH_READ_TYPE, day: { start, end: new Date(new Date(start).setDate(new Date(start).getDate() + 1)).getTime() } })
	assert.equal((await fg.readUsage('r2')).value.totalTokens, 77, 'during')
	assert.equal((await c.next()).value.totalTokens, 4321)
	await c.closed
	assert.equal((await fg.readUsage('r3')).value.totalTokens, 77, 'after')
	assert.equal(env.calls.attach, 1, 'only the foreground activated')
	assert.equal(fg.socket.readyState, WebSocket.OPEN)
})
