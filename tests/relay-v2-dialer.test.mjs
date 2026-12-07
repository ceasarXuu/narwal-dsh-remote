// 加密配对（format 3）与面板契约（#9 D2-A）。
//
// 约束来源（技术经理 D2-A 方案）：
// - 新配对是纯直连：配对邀请与配对存储都不含 relay 邀请或凭据；
// - `/tokens` 带非空 `relay` 参数必须明确报错，`relay: null` 作为旧调用的空值继续受理；
// - 环境变量 `NARWAL_RELAY_INVITE` 不再能进入配对入口；
// - 面板只拿到脱敏摘要，绝不泄露 token / resume / secret / host 凭据。
//
// 拨号器与全新 profile（从 relay-v2-default.test.mjs 拆出）：重连语义、取消、并发只交付一次、首建不误冻结。
//
// 运行：node --test tests/
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DEFAULT_RELAY_URL, RelayV2, configuredRelayUrl, strictRelayOrigin } from '../relay-v2.js'
import { RelayAccessStore } from '../relay-access-store.js'
import { publicPairing } from '../relay-pairing-store.js'
import { RelayDialer, selectDialTarget } from '../relay-dialer.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const ORIGIN = 'https://astropath.work'
const PAIR_ID = '1'.repeat(32)
// 本文件内的凭据哨兵：任何一条出现在面板响应或配对文件里都视为泄露。
const SENTINEL = {
	hostToken: 'c'.repeat(64), hostResume: 'd'.repeat(64), phoneToken: 'e'.repeat(64), phoneResume: 'f'.repeat(64),
}
const ALL_SENTINELS = Object.values(SENTINEL)

/** RelayV2 只用到 noise 的 generateKeypair；兑换路径不碰 Noise 会话。 */
const stubNoise = { generateKeypair: () => ({ privateKey: KEY_A, publicKey: KEY_B }) }

async function relayFor(t, config = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-relay-default-'))
	const bridge = { store: { dir, list: () => [] }, log: { info() {}, warn() {} }, config, stopping: false }
	const relay = new RelayV2(bridge, stubNoise)
	t.after(async () => {
		relay.stop()
		await rm(dir, { recursive: true, force: true })
	})
	return { relay, bridge, dir }
}

function withEnv(t, values) {
	const previous = {}
	for (const [key, value] of Object.entries(values)) {
		previous[key] = process.env[key]
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	})
}

function grant(expiresAt = Math.floor(Date.now() / 1000) + 600) {
	return JSON.stringify({
		host_token: SENTINEL.hostToken, host_resume: SENTINEL.hostResume,
		phone_token: SENTINEL.phoneToken, phone_resume: SENTINEL.phoneResume, expires_at: expiresAt,
	})
}

/** 本地 mock Relay：只记录收到的兑换请求，不消耗任何公网配额。 */
async function mockRelay(t) {
	const calls = []
	const server = createServer((req, res) => {
		calls.push({ path: req.url, authorization: req.headers.authorization })
		if (req.method !== 'POST' || req.url !== '/v2/invites/redeem') {
			res.writeHead(404).end()
			return
		}
		if (req.headers.authorization !== `Bearer ${KEY_A}`) {
			res.writeHead(401).end()
			return
		}
		res.writeHead(201, { 'content-type': 'application/json' }).end(grant())
	})
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
	return { calls, url: `http://127.0.0.1:${server.address().port}` }
}

/* ---------------- 拨号器：重连语义与取消 ---------------- */

/** 记录创建参数、可手动触发事件的最小 WS 桩。 */
function controlWs() {
	const created = []
	class FakeWs {
		constructor(url, options) {
			this.url = String(url)
			this.options = options
			this.listeners = new Map()
			this.terminated = false
			this.sent = []
			created.push(this)
		}
		on(name, handler) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler]); return this }
		once(name, handler) { this.on(name, handler); return this }
		emit(name, ...args) { for (const handler of this.listeners.get(name) ?? []) handler(...args) }
		terminate() { this.terminated = true; this.emit('close', 1006, Buffer.from('')) }
		send(data, options, done) { this.sent.push(data); done?.(); }
	}
	return { created, FakeWs }
}

/** 已收敛的 runtime：一条已领取设备 + 一条 access legacy 记录。 */
async function dialableRuntime(t, { hostToken = SENTINEL.hostToken } = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-dialer-'))
	// 真实的 format 2 夹具：迁移需要一个可校验的源快照，legacy 归档也从它派生。
	const stateDir = join(dir, 'relay-v2')
	await mkdir(stateDir, { recursive: true, mode: 0o700 })
	await chmod(stateDir, 0o700)
	await writeFile(join(stateDir, 'pairings.json'), JSON.stringify({
		format: 2, identity: { privateKey: KEY_A, publicKey: KEY_B },
		records: [{ id: PAIR_ID, label: 'phone', createdAt: '2026-12-05T12:00:00.000Z', phoneKey: KEY_B,
			relay: { url: 'wss://astropath.work', expiresAt: Date.now() + 600_000,
				host: { token: hostToken, resume: SENTINEL.hostResume } } }],
	}), { mode: 0o600 })
	const access = new RelayAccessStore(dir)
	const wsc = controlWs()
	const bridge = {
		store: { dir, list: () => [], getDesktopId: () => 'desk_test' }, log: { info() {}, warn() {} },
		config: {}, stopping: false, attachmentUploads: { revoke() {} }, push: null, deps: { WS: wsc.FakeWs },
	}
	// 走生产装配入口：已有 access 记录意味着「曾发布过中继授权」，拨号闸门才打开。
	const { preparePairingUpgrade, commitPairingUpgrade } = await import('../relay-pairing-migration.js')
	await preparePairingUpgrade(dir, { accessStore: access })
	await commitPairingUpgrade(dir, { accessStore: access })
	const relay = await RelayV2.open(bridge, stubNoise, { accessStore: access })
	assert.equal(relay.everPublished, true)
	relay.pairings.create('phone')
	relay.pairings.records = [{ id: PAIR_ID, label: 'phone', createdAt: '2026-12-05T12:00:00.000Z', phoneKey: KEY_B }]
	relay.pairings.save(relay.pairings.records)
	t.after(async () => { relay.stop(); await rm(dir, { recursive: true, force: true }) })
	return { relay, access, created: wsc.created, dir }
}

/**
 * 可控调度器：不真的等，而是记录「谁在什么虚拟时刻被唤醒」。
 * 断言因此可以检查**实际**时刻，而不是靠 60–80ms 的短暂等待碰运气。
 */
function fakeScheduler(startAt = 1_000_000) {
	const pending = []
	let now = startAt
	const schedule = (fn, delay) => {
		const at = now + delay
		pending.push({ at, fn })
		pending.sort((a, b) => a.at - b.at)
		return at
	}
	const cancel = at => {
		const index = pending.findIndex(item => item.at === at)
		if (index >= 0) pending.splice(index, 1)
	}
	// 方法必须是闭包而不是 `this`：拨号器会把它们解构后单独调用。
	return {
		now: () => now, schedule, cancel, pending,
		advance(ms) {
			now += ms
			for (;;) {
				const index = pending.findIndex(item => item.at <= now)
				if (index < 0) return
				const [{ fn }] = pending.splice(index, 1)
				fn()
			}
		},
	}
}

function dialerRuntime(t, clock, { canDial = () => true } = {}) {
	const wsControl = controlWs()
	const relay = {
		closed: false,
		dialer: null,
		deps: { WS: wsControl.FakeWs },
	}
	const pairings = { paired: () => ({ id: PAIR_ID, phoneKey: KEY_B }) }
	// 期限锚定虚拟时钟，否则真实 Date.now() 与虚拟时刻不可比，会被判成已过期。
	const access = { policy: { enabled: true, defaultAllowRelay: false }, devices: { [PAIR_ID]: { phoneKey: KEY_B, allowRelay: true,
		selectedRoute: { kind: 'legacy', origin: ORIGIN },
		legacy: { origin: ORIGIN, hostToken: SENTINEL.hostToken, hostResume: SENTINEL.hostResume, expiresAt: clock.now() + 3_600_000 } } } }
	const dialer = new RelayDialer({
		bridge: relay, pairings, readAccess: () => access, accept: () => {},
		now: clock.now, schedule: clock.schedule, cancel: clock.cancel, canDial,
	})
	t.after(() => dialer.stopAll())
	return { dialer, created: wsControl.created }
}

test('every dial rechecks convergence and stopAll clears existing chains', async t => {
	const clock = fakeScheduler()
	let open = false
	const { dialer, created } = dialerRuntime(t, clock, { canDial: () => open })
	dialer.start({ id: PAIR_ID, phoneKey: KEY_B })
	assert.equal(created.length, 0, 'frozen dialer must not start a new chain')
	open = true
	dialer.start({ id: PAIR_ID, phoneKey: KEY_B })
	assert.equal(created.length, 1)
	open = false
	dialer.stopAll()
	assert.equal(dialer.entries.size, 0)
	assert.equal(clock.pending.length, 0)
})

test('a dialer gives up on 401/403 and on relay auth close codes, and stop() cancels a queued retry', async t => {
	const clock = fakeScheduler()
	const { dialer, created } = dialerRuntime(t, clock)
	dialer.start({ id: PAIR_ID, phoneKey: KEY_B })
	assert.equal(created.length, 1)

	// 401：终态。排队中的重试也必须被清掉（不靠等待）。
	created[0].emit('unexpected-response', {}, { statusCode: 401, headers: {}, resume() {} })
	created[0].terminate()
	assert.equal(clock.pending.length, 0, 'an auth failure must not queue another dial')
	clock.advance(120_000)
	assert.equal(created.length, 1)

	// 403 同理。
	dialer.start({ id: PAIR_ID, phoneKey: KEY_B })
	const second = created.at(-1)
	second.emit('unexpected-response', {}, { statusCode: 403, headers: {}, resume() {} })
	second.terminate()
	assert.equal(clock.pending.length, 0)
	clock.advance(120_000)
	assert.equal(created.length, 2)

	// 4003 / 4005（中继侧吊销）也是终态。
	for (const code of [4003, 4005]) {
		dialer.stop(PAIR_ID)
		dialer.start({ id: PAIR_ID, phoneKey: KEY_B })
		const socket = created.at(-1)
		const before = created.length
		socket.emit('open')
		socket.emit('close', code, Buffer.from('revoked'))
		assert.equal(clock.pending.length, 0, `close ${code} must be terminal`)
		clock.advance(120_000)
		assert.equal(created.length, before)
	}

	// stop(pairId) 必须真的取消该设备已排队的重试（不靠 stopAll）。
	dialer.stop(PAIR_ID)
	dialer.start({ id: PAIR_ID, phoneKey: KEY_B })
	created.at(-1).terminate()
	assert.equal(clock.pending.length, 1, 'a non-terminal close must queue exactly one retry')
	dialer.stop(PAIR_ID)
	assert.equal(clock.pending.length, 0, 'stop(pairId) must cancel that device retry')
	const count = created.length
	clock.advance(600_000)
	assert.equal(created.length, count, 'a cancelled retry must never fire')
})

test('a 429 retry-after delays the next dial to the exact virtual instant', async t => {
	const clock = fakeScheduler()
	const { dialer, created } = dialerRuntime(t, clock)
	dialer.start({ id: PAIR_ID, phoneKey: KEY_B })
	const first = created[0]
	first.emit('unexpected-response', {}, { statusCode: 429, headers: { 'retry-after': '2' }, resume() {} })
	const closedAt = clock.now()
	first.terminate()
	assert.equal(clock.pending.length, 1, 'exactly one retry is queued')
	const scheduled = clock.pending[0].at
	// Retry-After=2s 是下界；退避与 150ms 抖动只会让它更晚，绝不会更早。
	assert.ok(scheduled - closedAt >= 2_000, `retry scheduled too early: ${scheduled - closedAt}ms`)
	// 在到期前一刻绝不拨号。
	clock.advance(1_999)
	assert.equal(created.length, 1, 'must not redial before Retry-After elapses')
	clock.advance(scheduled - clock.now())
	assert.equal(created.length, 2, 'must redial once the window elapses')
})

/* ---------------- 并发只交付一次 ---------------- */

test('two concurrent claims deliver the historical credentials exactly once', async t => {
	const { relay } = await dialableRuntime(t)
	const access = relay.access
	// 迁移保留的待领材料：设备尚未绑定 phoneKey。
	const pendingId = '2'.repeat(32)
	await access.update(() => access.load(), state => ({ state: { ...state, devices: { ...state.devices, [pendingId]: {
		allowRelay: false, revision: 1,
		legacy: { origin: ORIGIN, hostToken: SENTINEL.hostToken, hostResume: SENTINEL.hostResume, expiresAt: Date.now() + 600_000,
			pendingPhone: { origin: ORIGIN, token: SENTINEL.phoneToken, resume: SENTINEL.phoneResume, expiresAt: Date.now() + 600_000 } },
	} } } }))
	const record = { id: pendingId, phoneKey: KEY_A }
	const results = await Promise.all(Array.from({ length: 8 }, () => relay.bindAndTakePendingPhone(record)))
	const delivered = results.filter(Boolean)
	assert.equal(delivered.length, 1, 'exactly one concurrent caller may receive the credentials')
	assert.deepEqual(delivered[0], { url: 'wss://astropath.work', token: SENTINEL.phoneToken, resume: SENTINEL.phoneResume })
	const stored = access.verify().devices[pendingId]
	assert.deepEqual([stored.phoneKey, stored.legacy.pendingPhone, stored.allowRelay], [KEY_A, undefined, true])
})

/* ---------------- 全新 profile：不得被误冻结 ---------------- */

test('a brand-new profile creates direct pairings on the first boot and after a restart', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const dir = await mkdtemp(join(tmpdir(), 'narwal-fresh-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const calls = []
	const bridge = {
		store: { dir, list: () => [], getDesktopId: () => 'desk_fresh' }, log: { info() {}, warn() {} },
		config: {}, stopping: false, attachmentUploads: { revoke() {} }, push: null,
		deps: { WS: class { constructor(url) { calls.push(String(url)) } on() {} once() {} terminate() {} } },
	}
	const first = await RelayV2.open(bridge, stubNoise)
	t.after(() => first.stop())
	// 全新 profile 没有 access 是**正常**状态：允许写配对，且零拨号。
	assert.deepEqual([first.converged, first.everPublished], [true, false])
	assert.ok((await first.create('fresh-1'))?.id)
	first.resumeDialers()
	assert.deepEqual(calls, [], 'a fresh profile has no relay route and must dial nothing')
	first.stop()

	// 重启：仍不许被冻结（access 依旧从未发布）。
	const second = await RelayV2.open(bridge, stubNoise)
	t.after(() => second.stop())
	assert.deepEqual([second.converged, second.everPublished], [true, false])
	assert.ok((await second.create('fresh-2'))?.id)
	second.resumeDialers()
	assert.deepEqual(calls, [])
	assert.equal(JSON.parse(await readFile(join(dir, 'relay-v2', 'pairings.json'), 'utf8')).format, 3)
})

test('a published access that disappears stays blocked instead of looking brand new', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const dir = await mkdtemp(join(tmpdir(), 'narwal-lost-access-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const stateDir = join(dir, 'relay-v2')
	await mkdir(stateDir, { recursive: true, mode: 0o700 })
	await chmod(stateDir, 0o700)
	await writeFile(join(stateDir, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: KEY_A, publicKey: KEY_B }, records: [],
	}), { mode: 0o600 })
	// 发布过一次水位后删除 access：这是「丢失」而不是「从未发布」。
	const access = new RelayAccessStore(dir)
	await access.update(() => access.load(), () => ({ format: 1, migration: null,
		policy: { enabled: false, defaultAllowRelay: false }, targetOrigin: null, accountsByOrigin: {}, accessRoutes: {}, devices: {}, pendingOps: [], receipts: [] }))
	await rm(join(stateDir, 'access-v1.json'), { force: true })
	const bridge = {
		store: { dir, list: () => [], getDesktopId: () => 'desk' }, log: { info() {}, warn() {} },
		config: {}, stopping: false, attachmentUploads: { revoke() {} }, push: null, deps: { WS: class { on() {} once() {} terminate() {} } },
	}
	const relay = await RelayV2.open(bridge, stubNoise)
	t.after(() => relay.stop())
	assert.deepEqual([relay.converged, relay.upgrade.state, relay.upgrade.reason], [false, 'blocked', 'access-missing'])
})
