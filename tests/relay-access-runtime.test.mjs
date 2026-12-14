// #9 D2-B 运行时测试：D1→P0 一次性迁移、R3 客户端/控制器、开关时序、丢回包恢复、
// v3 Host 拨号头与面板脱敏。
//
// 服务端使用本地可控 R3 模拟（不消耗公网配额）；activated.relayAccess 的真实 Noise
// 下发在 `relay-access-noise.test.mjs`。
//
// 运行：NARWAL_NOISE_DIR=<repo>/packages/relay-crypto/dist/node node --test tests/
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RelayAccessController } from '../relay-access-controller.js'
import { RelayAccessHttp } from '../relay-access-http.js'
import { RelayAccessStore, emptyAccessState } from '../relay-access-store.js'
import { sha256Hex } from '../relay-pairing-store.js'
import { RelayDialer, selectDialTarget } from '../relay-dialer.js'
import { startR3 } from './helpers/relay-r3-mock.mjs'

const ORIGIN_HOST = 'https://astropath.work'
const PAIR_A = '1'.repeat(32), PAIR_B = '2'.repeat(32)
const PHONE_A = '9'.repeat(64), PHONE_B = '8'.repeat(64)
const ACCOUNT_TOKEN = 'a'.repeat(64), DESKTOP_TOKEN = 'd'.repeat(64), PHONE_TOKEN = 'e'.repeat(64), RESUME = 'f'.repeat(64)
const INVITE = 'c'.repeat(64)
const SENTINELS = [INVITE, ACCOUNT_TOKEN, DESKTOP_TOKEN, PHONE_TOKEN, RESUME]

async function tempProfile(t) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-access-runtime-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

/* ------------------------------- D1 → P0 路由实体迁移 ------------------------------- */

const legacyDevice = () => ({ phoneKey: PHONE_A, allowRelay: true, authorityId: '3'.repeat(32), revision: 3,
	route: { origin: ORIGIN_HOST, routeId: PAIR_A, routeEpoch: 2, phoneToken: PHONE_TOKEN, resume: RESUME, phase: 'ready' },
	selectedRoute: { kind: 'access', origin: ORIGIN_HOST, routeId: PAIR_A },
	routeDecision: { kind: 'keep_current' },
	legacy: { origin: ORIGIN_HOST, hostToken: ACCOUNT_TOKEN, hostResume: DESKTOP_TOKEN, expiresAt: Date.now() + 600_000 } })

function legacyState() {
	const operationId = '4'.repeat(32), requestHash = 'b'.repeat(64)
	return {
		format: 1, migration: { sourceFormat: 2, sourceSha256: 'c'.repeat(64), transactionId: '5'.repeat(32), phase: 'committed' },
		policy: { enabled: true, defaultAllowRelay: true, targetOrigin: ORIGIN_HOST },
		accounts: { [ORIGIN_HOST]: { ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: ACCOUNT_TOKEN,
			desktopToken: DESKTOP_TOKEN, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' } },
		devices: { [PAIR_A]: legacyDevice() },
		pendingOps: [{ operationId, kind: 'route-state', opOrigin: ORIGIN_HOST, subject: { pairId: PAIR_A, phoneKey: PHONE_A },
			expectedEpoch: 2, requestHash, phase: 'prepared', expectedRevision: 3, routeId: PAIR_A, state: 'paused',
			expectedAccountEpoch: 1, expectedDesktopEpoch: 1, expectedRouteEpoch: 2, candidates: {} }],
		receipts: [{ operationId: '6'.repeat(32), requestHash: 'd'.repeat(64), committedAt: 1, account: null, route: null }],
	}
}

async function writeLegacyProfile(t) {
	const profile = await tempProfile(t)
	const dir = join(profile, 'relay-v2')
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	chmodSync(dir, 0o700)
	const state = legacyState()
	const bytes = Buffer.from(JSON.stringify(state))
	writeFileSync(join(dir, 'access-v1.json'), bytes, { mode: 0o600 })
	writeFileSync(join(dir, 'access-watermark-v1.json'), JSON.stringify({ format: 1, commitSeq: 1,
		transactionId: '7'.repeat(32), accessSha256: sha256Hex(bytes),
		bindings: { [PAIR_A]: { phoneKey: PHONE_A, authorityId: state.devices[PAIR_A].authorityId, maxRevision: 3 } } }), { mode: 0o600 })
	return { profile, state, store: new RelayAccessStore(profile) }
}

test('D1 旧形一次性迁到 P0 路由实体形状，journal/待办/回执原样保留', async t => {
	const { profile, state, store } = await writeLegacyProfile(t)
	assert.throws(() => store.verify(), error => error?.code === 'ACCESS_MIGRATION_REQUIRED')
	const migrated = await store.migrate()
	const saved = JSON.parse(readFileSync(join(profile, 'relay-v2', 'access-v1.json'), 'utf8'))
	assert.deepEqual([Object.hasOwn(saved, 'accounts'), Object.hasOwn(saved, 'targetOrigin'), saved.targetOrigin, saved.policy],
		[false, true, ORIGIN_HOST, { enabled: true, defaultAllowRelay: true }])
	assert.deepEqual(saved.accountsByOrigin[ORIGIN_HOST], { ...state.accounts[ORIGIN_HOST] })
	// 路由实体补齐归属/期限，设备只留指针；旧 route 字段与旧 accounts 一起消失。
	assert.deepEqual([saved.accessRoutes[PAIR_A].routeId, saved.accessRoutes[PAIR_A].ownerId,
		saved.accessRoutes[PAIR_A].relayDesktopId, saved.accessRoutes[PAIR_A].routeEpoch, saved.accessRoutes[PAIR_A].phoneToken,
		saved.accessRoutes[PAIR_A].resume, saved.accessRoutes[PAIR_A].remoteState],
		[PAIR_A, 'owner_1', 'desk_1', 2, PHONE_TOKEN, RESUME, 'active'])
	assert.deepEqual([Object.hasOwn(saved.devices[PAIR_A], 'route'), saved.devices[PAIR_A].selectedRoute,
		saved.devices[PAIR_A].authorityState], [false, { kind: 'access', origin: ORIGIN_HOST, routeId: PAIR_A }, 'granted'])
	assert.equal(saved.accessRoutes[PAIR_A].expiresAt, saved.devices[PAIR_A].legacy.expiresAt)
	// journal、待办、回执一字不改。
	assert.deepEqual([saved.migration, saved.pendingOps, saved.receipts], [state.migration, state.pendingOps, state.receipts])
	assert.equal(migrated.accountsByOrigin[ORIGIN_HOST].ownerId, 'owner_1')
	assert.equal(store.verify().accessRoutes[PAIR_A].routeId, PAIR_A)
	const commits = JSON.parse(readFileSync(join(profile, 'relay-v2', 'access-watermark-v1.json'), 'utf8')).commitSeq
	assert.equal(commits, 2)
	// 已迁移后再次 migrate 只做只读核验，不推进水位。
	await store.migrate()
	assert.equal(JSON.parse(readFileSync(join(profile, 'relay-v2', 'access-watermark-v1.json'), 'utf8')).commitSeq, commits)
})

/* ------------------------------- 控制器 / R3 客户端 ------------------------------- */

function controllerFixture(t, server, { records = [{ id: PAIR_A, label: 'phone-A', phoneKey: PHONE_A }] } = {}) {
	const root = t.test?.name ?? 'relay-access-runtime'
	const dirPromise = tempProfile(t)
	const pairings = { list: () => records, paired: id => records.find(record => record.id === id) }
	const dialer = {
		events: [], started: [], stopped: [],
		start(record) { this.events.push(`start:${record.id}`); this.started.push(record.id) },
		stop(id) { this.events.push(`stop:${id}`); this.stopped.push(id) },
		stopAll() { this.events.push('stopAll') },
	}
	let controller
	const ready = dirPromise.then(async dir => {
		const store = new RelayAccessStore(dir)
		controller = new RelayAccessController({ store, http: new RelayAccessHttp(),
			pairings: () => pairings, dialer: () => dialer, defaultOrigin: () => server.url,
			bridge: { log: { warn() {} } }, terminate: () => {} })
		assert.ok(root)
		await controller.boot()
		return { dir, store, controller, pairings, dialer, records }
	})
	return ready
}

function routeCall(server, path) { return server.state.calls.filter(call => call.path === path) }

test('兑换 → 建路 → 暂停（先停 socket）→ 恢复沿用同一路由 → 三种换密', async t => {
	const server = await startR3(t)
	const { store, controller, dialer, dir } = await controllerFixture(t, server)
	await controller.setEnabled(false)
	const redeemed = await controller.redeem(server.state.invite, { origin: server.url })
	assert.deepEqual([redeemed.ok, redeemed.targetOrigin, redeemed.account.ownerId, redeemed.account.verificationState], [true, server.url, 'owner_1', 'verified'])
	// R3 的 active 只映射为本地 reachable；quota 投影不含上游 reason。
	assert.deepEqual([redeemed.quota.state, redeemed.quota.availableBytes, Object.hasOwn(redeemed.quota, 'reason')], ['reachable', null, false])
	assert.equal(routeCall(server, '/v3/accounts/redeem')[0].auth, server.state.invite)
	// 邀请码绝不落盘；账户/桌面秘密只存 access（0600）。
	const disk = readFileSync(join(dir, 'relay-v2', 'access-v1.json'), 'utf8')
	assert.equal(disk.includes(INVITE), false)
	const account = store.verify().accountsByOrigin[server.url]
	// 邀请码只绑定一个 canonical origin；跨 origin 兑换直接拒绝（不发出请求）。
	await assert.rejects(controller.redeem(server.state.invite, { origin: 'https://other.example' }),
		error => error?.code === 'ACCESS_ORIGIN_MISMATCH')
	// 总开关关闭时，单设备开关只落偏好，不出网建路。
	const off = await controller.setDeviceRelay(PAIR_A, true)
	assert.deepEqual([off.devices[0].allowRelay, off.devices[0].route, store.verify().accessRoutes], [true, undefined, {}])
	const on = await controller.setEnabled(true)
	const route = on.devices[0].route
	assert.deepEqual([on.enabled, route.kind, route.remoteState, dialer.started.length > 0], [true, 'access', 'active', true])
	const put = server.state.calls.find(call => call.method === 'PUT')
	// 新路由 expectedRouteEpoch=0，且用同源桌面凭据发起。
	assert.deepEqual([put.auth, put.body.expectedRouteEpoch, put.path, put.body.phoneDigest.length], [account.desktopToken, 0, `/v3/routes/${route.routeId}`, 64])
	// 关闭：同一事件流按真实时间记录「停本地 socket → 提交 paused」。
	dialer.events.length = 0
	server.control.onRequest = call => { if (call.path.endsWith('/state')) dialer.events.push(`request:${call.body.state}`) }
	const paused = await controller.setDeviceRelay(PAIR_A, false)
	assert.deepEqual(dialer.events.slice(0, 2), [`stop:${PAIR_A}`, 'request:paused'], '关闭必须先停本地 socket 再提交 paused')
	assert.deepEqual([paused.devices[0].allowRelay, paused.devices[0].route.remoteState, paused.devices[0].route.routeId], [false, 'paused', route.routeId])
	// 恢复同一条路由：只发 /state active，成功后按最新开关重拨，不重新 PUT。
	const before = server.state.calls.filter(call => call.method === 'PUT').length
	dialer.events.length = 0
	const resumed = await controller.setDeviceRelay(PAIR_A, true)
	const resumeAt = dialer.events.indexOf('request:active')
	assert.deepEqual(dialer.events.slice(resumeAt, resumeAt + 3), ['request:active', `stop:${PAIR_A}`, `start:${PAIR_A}`],
		'恢复成功后先停旧链再重新拨号')
	assert.deepEqual([resumed.devices[0].route.remoteState, resumed.devices[0].route.routeId], ['active', route.routeId])
	assert.equal(server.state.calls.filter(call => call.method === 'PUT').length, before)
	const stateCalls = server.state.calls.filter(call => call.path === `/v3/routes/${route.routeId}/state`)
	assert.deepEqual(stateCalls.map(call => call.body.state), ['paused', 'active'])
	// 桌面换密：账户 Bearer + desktop expectedEpoch；新凭据立即用于后续请求并重建 dialer。
	const rotations = server.state.calls.length
	await controller.rotateDesktop()
	const rotateCall = server.state.calls[rotations]
	assert.deepEqual([rotateCall.path, rotateCall.auth, rotateCall.body.expectedEpoch], ['/v3/accounts/desktop-credential', account.accountToken, 1])
	const rotated = store.verify().accountsByOrigin[server.url]
	assert.notEqual(rotated.desktopToken, DESKTOP_TOKEN)
	assert.ok(dialer.stopped.includes(PAIR_A), '新桌面凭据必须重建受影响的 dialer')
	// 手机路由换密：原 routeId + 当前 epoch 的 PUT，phoneToken 换代。
	const routeBefore = store.verify().accessRoutes[route.routeId]
	const next = await controller.rotateRoute(PAIR_A)
	const nextRoute = next.devices[0].route
	const rotateRouteCall = server.state.calls.filter(call => call.method === 'PUT').at(-1)
	assert.deepEqual([rotateRouteCall.path, rotateRouteCall.body.expectedRouteEpoch], [`/v3/routes/${route.routeId}`, routeBefore.routeEpoch])
	assert.notEqual(store.verify().accessRoutes[route.routeId].phoneToken, routeBefore.phoneToken)
	assert.ok(nextRoute.routeEpoch > routeBefore.routeEpoch)
	// 账户换密：旧 accountToken 发起、account expectedEpoch CAS。
	const beforeAccount = store.verify().accountsByOrigin[server.url]
	const calls = server.state.calls.length
	await controller.rotateAccount()
	const accountCall = server.state.calls[calls]
	assert.deepEqual([accountCall.path, accountCall.auth, accountCall.body.expectedEpoch], ['/v3/accounts/account-credential', beforeAccount.accountToken, 1])
	assert.equal(store.verify().accountsByOrigin[server.url].accountEpoch, 2)
	for (const call of server.state.calls) assert.equal(SENTINELS.includes(call.auth), false || call.path === '/v3/accounts/redeem')
})

test('丢回包：兑换走 accounts/recover，建路走 operations/recover，结果仍按当前绑定发布', async t => {
	const server = await startR3(t)
	const { store, controller } = await controllerFixture(t, server)
	await controller.setEnabled(false)
	server.control.drop.add('/v3/accounts/redeem')
	const redeemed = await controller.redeem(server.state.invite, { origin: server.url })
	assert.equal(redeemed.ok, true)
	assert.equal(store.verify().accountsByOrigin[server.url].ownerId, 'owner_1')
	assert.ok(server.state.calls.some(call => call.path === '/v3/accounts/recover'))
	server.control.dropPrefix.add('PUT /v3/routes')
	const enabled = await controller.setEnabled(true)
	await controller.setDeviceRelay(PAIR_A, true)
	const status = await controller.status()
	const route = status.devices[0].route
	assert.ok(route, 'route creation must be committed after recovery')
	assert.deepEqual([route.remoteState, server.state.routes.get(route.routeId).state], ['active', 'active'])
	const recovery = server.state.calls.filter(call => call.path === '/v3/operations/recover').at(-1)
	assert.deepEqual([recovery.body.credentialRole, recovery.body.operationId.length], ['desktop', 32])
	assert.equal(enabled.ok, true)
})

test('开关只影响目标设备；关闭后迟到的建路/恢复回执不得重开路由', async t => {
	const server = await startR3(t)
	const records = [{ id: PAIR_A, label: 'A', phoneKey: PHONE_A }, { id: PAIR_B, label: 'B', phoneKey: PHONE_B }]
	const { store, controller } = await controllerFixture(t, server, { records })
	await controller.redeem(server.state.invite, { origin: server.url })
	await controller.setDeviceRelay(PAIR_A, true)
	await controller.setDeviceRelay(PAIR_B, true)
	await controller.setEnabled(true)
	const status = await controller.status()
	const routeA = status.devices.find(device => device.id === PAIR_A).route
	const routeB = status.devices.find(device => device.id === PAIR_B).route
	assert.deepEqual([routeA.remoteState, routeB.remoteState], ['active', 'active'])
	const revisions = Object.fromEntries((await controller.status()).devices.map(device => [device.id, device.revision]))
	const calls = server.state.calls.length
	await controller.setDeviceRelay(PAIR_A, false)
	const pauseCalls = server.state.calls.slice(calls).filter(call => call.path.endsWith('/state'))
	assert.deepEqual(pauseCalls.map(call => [call.path, call.body.state]), [[`/v3/routes/${routeA.routeId}/state`, 'paused']])
	const after = await controller.status()
	assert.deepEqual([after.devices.find(d => d.id === PAIR_A).route.remoteState,
		after.devices.find(d => d.id === PAIR_B).route.remoteState], ['paused', 'active'])
	// 策略闸门：关总开关后，之前准备的建路回执也不能把路由写回 active。
	const prepared = await store.prepareOperation({ kind: 'route-state', opOrigin: server.url, expectedEpoch: routeB.routeEpoch,
		routeId: routeB.routeId, state: 'paused', subject: { pairId: PAIR_B, phoneKey: PHONE_B }, candidates: {} })
	const op = prepared.pendingOps.at(-1)
	await controller.setEnabled(false)
	const afterOff = Object.fromEntries((await controller.status()).devices.map(device => [device.id, device.revision]))
	assert.ok(afterOff[PAIR_A] > revisions[PAIR_A] && afterOff[PAIR_B] > revisions[PAIR_B], '总开关改变有效授权必须推进 revision')
	await assert.rejects(store.commitOperation(op.operationId, { device: PAIR_B, expectedEpoch: op.expectedEpoch,
		expectedAccountEpoch: op.expectedAccountEpoch, expectedDesktopEpoch: op.expectedDesktopEpoch,
		expectedRouteEpoch: op.expectedRouteEpoch, requestHash: op.requestHash,
		route: { origin: server.url, routeId: routeB.routeId, routeEpoch: op.expectedEpoch + 1, state: 'paused', expiresAt: routeB.expiresAt } }),
	error => ['ACCESS_POLICY_CLOSED', 'ACCESS_REVISION_CONFLICT'].includes(error?.code))
	assert.equal(store.verify().accessRoutes[routeB.routeId].remoteState !== 'active', true)
})

test('设备删除走独立撤销：停止连接、撤销路由并清掉该配对的待办', async t => {
	const server = await startR3(t)
	const { store, controller } = await controllerFixture(t, server)
	await controller.redeem(server.state.invite, { origin: server.url })
	await controller.setDeviceRelay(PAIR_A, true)
	await controller.setEnabled(true)
	const route = (await controller.status()).devices[0].route
	await store.prepareOperation({ kind: 'route-state', opOrigin: server.url, expectedEpoch: route.routeEpoch,
		routeId: route.routeId, state: 'paused', subject: { pairId: PAIR_A, phoneKey: PHONE_A }, candidates: {} })
	const status = await controller.revokePairing(PAIR_A)
	assert.deepEqual([status.pending.length, store.verify().devices[PAIR_A], store.verify().accessRoutes[route.routeId]], [0, undefined, undefined])
	const revoked = server.state.calls.filter(call => call.path === `/v3/routes/${route.routeId}/state`).at(-1)
	assert.equal(revoked.body.state, 'revoked')
	assert.equal(store.verify().accessRoutes[route.routeId], undefined)
})

/* ------------------------------- v3 Host 拨号 ------------------------------- */

test('v3 Host 用 desktopToken + X-Narwal-Route-Id 且不带 resume；旧 v2 路由仍可并存', async t => {
	const access = {
		policy: { enabled: true, defaultAllowRelay: false }, targetOrigin: ORIGIN_HOST,
		accountsByOrigin: { [ORIGIN_HOST]: { ownerId: 'owner_1', relayDesktopId: 'desk_1', accountEpoch: 1,
			desktopEpoch: 1, verificationState: 'verified', desktopToken: DESKTOP_TOKEN } },
		accessRoutes: { [PAIR_A]: { routeId: PAIR_A, origin: ORIGIN_HOST, ownerId: 'owner_1', relayDesktopId: 'desk_1',
			routeEpoch: 2, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: PHONE_TOKEN } },
		devices: {
			[PAIR_A]: { phoneKey: PHONE_A, allowRelay: true, authorityId: '1'.repeat(32), revision: 1,
				authorityState: 'granted', selectedRoute: { kind: 'access', origin: ORIGIN_HOST, routeId: PAIR_A } },
			[PAIR_B]: { phoneKey: PHONE_B, allowRelay: true, authorityId: '2'.repeat(32), revision: 1,
				authorityState: 'granted', selectedRoute: { kind: 'legacy', origin: ORIGIN_HOST },
				legacy: { origin: ORIGIN_HOST, hostToken: ACCOUNT_TOKEN, hostResume: RESUME, expiresAt: Date.now() + 600_000 } },
		},
	}
	const v3 = selectDialTarget(access, { id: PAIR_A, phoneKey: PHONE_A })
	assert.deepEqual([v3.kind, String(v3.url), v3.token, v3.routeId], ['access', `${ORIGIN_HOST.replace('https', 'wss')}/v3/ws/host`, DESKTOP_TOKEN, PAIR_A])
	const legacy = selectDialTarget(access, { id: PAIR_B, phoneKey: PHONE_B })
	assert.deepEqual([legacy.kind, String(legacy.url), legacy.token, legacy.resume], ['legacy', `${ORIGIN_HOST.replace('https', 'wss')}/v2/ws/host`, ACCOUNT_TOKEN, RESUME])
	// 选中的 v3 路线 revoked 时绝不回退同设备的旧 v2 归档。
	const revoked = structuredClone(access)
	revoked.devices[PAIR_A].legacy = { origin: ORIGIN_HOST, hostToken: ACCOUNT_TOKEN, hostResume: RESUME, expiresAt: Date.now() + 600_000 }
	revoked.accessRoutes[PAIR_A].remoteState = 'revoked'
	assert.equal(selectDialTarget(revoked, { id: PAIR_A, phoneKey: PHONE_A }), null)
	// 关闭总开关后两条路线都不再拨号。
	assert.deepEqual([selectDialTarget({ ...access, policy: { ...access.policy, enabled: false } }, { id: PAIR_A, phoneKey: PHONE_A }),
		selectDialTarget({ ...access, policy: { ...access.policy, enabled: false } }, { id: PAIR_B, phoneKey: PHONE_B })], [null, null])
	// 真实拨号头：v3 无 resume；legacy 保留 resume。
	const created = []
	class FakeWs {
		constructor(url, options) { this.url = String(url); this.options = options; created.push(this) }
		on() { return this } once() { return this } terminate() {}
	}
	const dialer = new RelayDialer({ bridge: { deps: { WS: FakeWs } }, pairings: { paired: id => ({ id, phoneKey: id === PAIR_A ? PHONE_A : PHONE_B }) },
		readAccess: () => access, accept: () => {} })
	t.after(() => dialer.stopAll())
	dialer.start({ id: PAIR_A, phoneKey: PHONE_A })
	dialer.start({ id: PAIR_B, phoneKey: PHONE_B })
	assert.deepEqual([created[0].url, created[0].options.headers], [String(v3.url), { authorization: `Bearer ${DESKTOP_TOKEN}`, 'x-narwal-route-id': PAIR_A }])
	assert.equal(Object.hasOwn(created[0].options.headers, 'x-narwal-relay-resume'), false)
	assert.deepEqual([created[1].url, created[1].options.headers], [String(legacy.url), { authorization: `Bearer ${ACCOUNT_TOKEN}`, 'x-narwal-relay-resume': RESUME }])
})

/* ------------------------------- 面板脱敏 ------------------------------- */

test('GET/POST /relay-access 零凭据泄露，availableBytes:null 原样显示为暂不可读', async t => {
	const server = await startR3(t)
	const { controller, store } = await controllerFixture(t, server)
	await controller.redeem(server.state.invite, { origin: server.url })
	await controller.setDeviceRelay(PAIR_A, true)
	await controller.setEnabled(true)
	const bridge = { stopping: false, relayV2: { controller, converged: true }, log: { info() {}, warn() {} },
		ctx: { logger: () => ({ info() {} }) }, hostLabel: () => 'panel', traffic: { snapshot: () => ({}) },
		devices: new Map(), store: { dir: '', list: () => [] }, findToken: () => null }
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const http = createServer((req, res) => { void handlePanelRequest(bridge, req, res) })
	await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
	t.after(() => { http.closeAllConnections(); return new Promise(resolve => http.close(resolve)) })
	const base = `http://127.0.0.1:${http.address().port}`
	const get = await fetch(`${base}/relay-access`).then(async response => ({ status: response.status, text: await response.text() }))
	assert.equal(get.status, 200)
	const body = JSON.parse(get.text)
	assert.deepEqual([body.ok, body.quota.availableBytes, body.devices[0].allowRelay], [true, null, true])
	// 响应里不得出现任何 token/resume/邀请码；设备只留脱敏路线。
	const accountSecrets = Object.values(store.verify().accountsByOrigin[server.url]).filter(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))
	const route = Object.values(store.verify().accessRoutes)[0]
	for (const secret of [server.state.invite, PHONE_TOKEN, RESUME, route.phoneToken, route.resume, ...accountSecrets]) {
		assert.equal(get.text.includes(secret), false, 'relay-access leaked a credential')
	}
	assert.equal(get.text.includes('"phoneToken"') || get.text.includes('"resume"') || get.text.includes('"invite"'), false)
	// 兑换请求里的邀请码也不回显；只有账户侧秘密落盘，邀请码不落盘。
	const post = await fetch(`${base}/relay-access`, { method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'redeem', invite: server.state.invite, origin: server.url }) }).then(async response => ({ status: response.status, text: await response.text() }))
	assert.equal(post.status === 200 || post.status === 409, true)
	for (const secret of [server.state.invite, PHONE_TOKEN, RESUME, route.phoneToken, route.resume, ...accountSecrets]) {
		assert.equal(post.text.includes(secret), false, 'relay-access POST leaked a credential')
	}
	// 迁移未收敛：面板只读 503，禁止改写中继状态。
	bridge.relayV2.converged = false
	const frozen = await fetch(`${base}/relay-access`, { method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'enabled', value: true }) }).then(async response => ({ status: response.status, body: await response.json() }))
	assert.deepEqual([frozen.status, frozen.body.error, frozen.body.readonly], [503, 'relay-readonly', true])
	bridge.relayV2.converged = true
	// 上游错误文本不得回显：面板只返回本地白名单错误码。
	server.control.reject.set('/v3/accounts/account-credential', { status: 500, error: 'UPSTREAM-LEAK-SENTINEL' })
	const upstream = await fetch(`${base}/relay-access`, { method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'rotate-account' }) }).then(async response => ({ status: response.status, text: await response.text() }))
	assert.equal(upstream.status, 500)
	assert.equal(upstream.text.includes('UPSTREAM-LEAK-SENTINEL'), false)
	assert.equal(JSON.parse(upstream.text).error, 'relay-unavailable')
	server.control.reject.delete('/v3/accounts/account-credential')
	// 上游 operationId 未在本地待办中：不得回显。
	server.control.reject.set('/v3/accounts/account-credential', { status: 409, error: 'epoch_conflict', operationId: 'f'.repeat(32) })
	const forged = await fetch(`${base}/relay-access`, { method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'rotate-account' }) }).then(response => response.json())
	assert.equal(Object.hasOwn(forged, 'operationId'), false)
	server.control.reject.delete('/v3/accounts/account-credential')
	// POST 末尾 status 读盘失败与 GET 共用 503。
	const originalSetEnabled = controller.setEnabled.bind(controller)
	controller.setEnabled = async () => ({ ok: false, error: 'relay-unavailable', enabled: false, devices: [] })
	const readFailed = await fetch(`${base}/relay-access`, { method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'enabled', value: true }) })
	assert.equal(readFailed.status, 503)
	controller.setEnabled = originalSetEnabled
	const disabled = await fetch(`${base}/relay-access`, { method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'enabled', value: false }) }).then(response => response.json())
	assert.equal(disabled.enabled, false)
	// 未知动作不泄露内部错误对象。
	const invalid = await fetch(`${base}/relay-access`, { method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'nope' }) }).then(async response => ({ status: response.status, text: await response.text() }))
	assert.deepEqual([invalid.status, JSON.parse(invalid.text).error], [400, 'invalid-action'])
})

test('defaultAllowRelay 只作用于新领取设备，已有设备开关不被默认值重写', async t => {
	const server = await startR3(t)
	const { records, controller, store } = await controllerFixture(t, server)
	await controller.redeem(server.state.invite, { origin: server.url })
	await controller.setDeviceRelay(PAIR_A, false)
	await controller.setDefaultAllowRelay(true)
	assert.equal((await controller.status()).devices.find(device => device.id === PAIR_A).allowRelay, false)
	records.push({ id: PAIR_B, label: 'new-B', phoneKey: PHONE_B })
	await controller.registerDevice({ id: PAIR_B, phoneKey: PHONE_B })
	assert.equal(store.verify().devices[PAIR_B].allowRelay, true)
	assert.equal(store.verify().devices[PAIR_A].allowRelay, false)
})

test('未兑换时控制器给出 empty 状态，redeem 之外的操作不伪造授权', async t => {
	const server = await startR3(t)
	const { controller } = await controllerFixture(t, server)
	const status = controller.status()
	const empty = emptyAccessState()
	assert.deepEqual([status.ok, status.enabled, status.account, status.devices[0].allowRelay], [true, empty.policy.enabled, null, empty.policy.defaultAllowRelay])
	await assert.rejects(controller.rotateDesktop(), error => error?.code === 'ACCESS_ACCOUNT_UNKNOWN')
	assert.deepEqual(JSON.parse(JSON.stringify(emptyAccessState())).accountsByOrigin, {})
})
