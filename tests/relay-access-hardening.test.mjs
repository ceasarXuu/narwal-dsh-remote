// #9 D2-B 复核补强：迁移中断、显式对账、严格回执/代际、撤销意图、恢复角色与面板脱敏。
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RelayAccessController } from '../relay-access-controller.js'
import { echoedRelayAccess, readRelayAuthority } from '../relay-access-session.js'
import { validateAccessState } from '../relay-access-schema.js'
import { RelayAccessTransactions } from '../relay-access-transactions.js'
import { persistRevocations, revocationTargets } from '../relay-access-revocations.js'
import { RelayAccessHttp, RelayHttpError } from '../relay-access-http.js'
import { quotaFromStatus } from '../relay-access-status.js'
import { RelayAccessStore, convertLegacyAccessState } from '../relay-access-store.js'
import { sha256Hex } from '../relay-pairing-store.js'
import { startR3 } from './helpers/relay-r3-mock.mjs'

const ORIGIN = 'https://astropath.work'
const PAIR = '1'.repeat(32), PHONE = '9'.repeat(64), INVITE = 'c'.repeat(64)
const ACCOUNT = 'a'.repeat(64), DESKTOP = 'd'.repeat(64), PHONE_TOKEN = 'e'.repeat(64), RESUME = 'f'.repeat(64)

async function tempProfile(t) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-access-hardening-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

const account = () => ({ ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: ACCOUNT,
	desktopToken: DESKTOP, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' })
const route = (overrides = {}) => ({ routeId: PAIR, origin: ORIGIN, ownerId: 'owner_1', relayDesktopId: 'desk_1',
	routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'paused', phoneToken: PHONE_TOKEN, resume: RESUME, ...overrides })
const device = (overrides = {}) => ({ phoneKey: PHONE, allowRelay: true, authorityId: '3'.repeat(32), revision: 2,
	authorityState: 'granted', selectedRoute: { kind: 'access', origin: ORIGIN, routeId: PAIR }, ...overrides })

function stateWith(overrides = {}) {
	return { format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: false }, targetOrigin: ORIGIN,
		accountsByOrigin: { [ORIGIN]: account() }, accessRoutes: { [PAIR]: route() }, devices: { [PAIR]: device() },
		pendingOps: [], receipts: [], revocations: [], ...overrides }
}

async function seeded(t, overrides = {}) {
	const profile = await tempProfile(t)
	const store = new RelayAccessStore(profile)
	await store.update(() => store.load(), () => stateWith(overrides))
	return { profile, store }
}

function legacyState() {
	return { format: 1, migration: null, policy: { enabled: false, defaultAllowRelay: false, targetOrigin: ORIGIN },
		accounts: { [ORIGIN]: account() },
		devices: { [PAIR]: { phoneKey: PHONE, allowRelay: true, authorityId: '3'.repeat(32), revision: 2,
			route: { origin: ORIGIN, routeId: PAIR, routeEpoch: 1, phoneToken: PHONE_TOKEN, resume: RESUME, phase: 'paused' } } },
		pendingOps: [{ operationId: '4'.repeat(32), kind: 'route-state', opOrigin: ORIGIN, subject: { pairId: PAIR, phoneKey: PHONE },
			expectedEpoch: 1, requestHash: 'b'.repeat(64), phase: 'prepared', expectedRevision: 2, routeId: PAIR,
			state: 'paused', candidates: {} }], receipts: [] }
}

test('水位指向精确候选时迁移先前滚再判断形状，不误报 RESET', async t => {
	const profile = await tempProfile(t)
	const dir = join(profile, 'relay-v2')
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	chmodSync(dir, 0o700)
	const legacy = legacyState()
	const legacyBytes = Buffer.from(JSON.stringify(legacy))
	writeFileSync(join(dir, 'access-v1.json'), legacyBytes, { mode: 0o600 })
	writeFileSync(join(dir, 'access-watermark-v1.json'), JSON.stringify({ format: 1, commitSeq: 1, transactionId: '5'.repeat(32),
		accessSha256: sha256Hex(legacyBytes), bindings: { [PAIR]: { phoneKey: PHONE, authorityId: '3'.repeat(32), maxRevision: 2 } } }), { mode: 0o600 })
	// 模拟「水位已 durable、rename 未完成」：候选已是转换后的 P0 状态，正式文件仍是 D1。
	const converted = convertLegacyAccessState(legacy)
	const convertedBytes = Buffer.from(JSON.stringify(converted))
	const transactionId = '6'.repeat(32)
	writeFileSync(join(dir, `access-v1.json.${transactionId}.candidate`), convertedBytes, { mode: 0o600 })
	writeFileSync(join(dir, 'access-watermark-v1.json'), JSON.stringify({ format: 1, commitSeq: 2, transactionId,
		accessSha256: sha256Hex(convertedBytes), bindings: { [PAIR]: { phoneKey: PHONE, authorityId: '3'.repeat(32), maxRevision: 2 } } }), { mode: 0o600 })
	const store = new RelayAccessStore(profile)
	const migrated = await store.migrate()
	assert.equal(migrated.accountsByOrigin[ORIGIN].ownerId, 'owner_1')
	assert.equal(JSON.parse(readFileSync(join(dir, 'access-v1.json'), 'utf8')).accountsByOrigin[ORIGIN].ownerId, 'owner_1')
})

test('锁租约句柄只在本轮有效，migrateLocked 同步返回状态', async t => {
	const { store } = await seeded(t)
	let lease
	const migrated = await store.withLockedLease(tx => {
		lease = tx
		const value = store.migrateLocked(tx)
		assert.equal(typeof value?.then, 'undefined', 'migrateLocked must not return a Promise')
		return value
	})
	assert.equal(migrated.accountsByOrigin[ORIGIN].ownerId, 'owner_1')
	assert.throws(() => store.writeLocked(lease, migrated), error => error?.code === 'ACCESS_LOCK_REQUIRED')
})

test('无法证明原代际的 D1 待办保留 ID/摘要/候选并进入显式对账', async t => {
	const profile = await tempProfile(t)
	const dir = join(profile, 'relay-v2')
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	chmodSync(dir, 0o700)
	const legacy = legacyState()
	const bytes = Buffer.from(JSON.stringify(legacy))
	writeFileSync(join(dir, 'access-v1.json'), bytes, { mode: 0o600 })
	writeFileSync(join(dir, 'access-watermark-v1.json'), JSON.stringify({ format: 1, commitSeq: 1, transactionId: '7'.repeat(32),
		accessSha256: sha256Hex(bytes), bindings: { [PAIR]: { phoneKey: PHONE, authorityId: '3'.repeat(32), maxRevision: 2 } } }), { mode: 0o600 })
	const store = new RelayAccessStore(profile)
	const migrated = await store.migrate()
	const pending = migrated.pendingOps[0]
	assert.deepEqual([pending.operationId, pending.requestHash, pending.candidates, pending.needsReconcile],
		['4'.repeat(32), 'b'.repeat(64), {}, true])
	await assert.rejects(store.commitOperation(pending.operationId, { device: PAIR, requestHash: pending.requestHash }),
		error => error?.code === 'ACCESS_RECONCILE_REQUIRED')
	assert.equal(store.load().pendingOps[0].operationId, pending.operationId)
})

test('形状升级保留显式关闭与未选择，不自动选中 access 路线', async t => {
	const converted = convertLegacyAccessState(legacyState())
	assert.deepEqual([converted.policy.enabled, converted.devices[PAIR].selectedRoute], [false, 'none'])
	assert.equal(converted.accessRoutes[PAIR].remoteState, 'paused')
	void t
})

test('回执状态不符/过期/同代际延期都拒绝且不消费待办', async t => {
	const { store } = await seeded(t)
	const bind = (receipt, operation) => ({ device: PAIR, expectedEpoch: operation.expectedEpoch,
		expectedAccountEpoch: operation.expectedAccountEpoch, expectedDesktopEpoch: operation.expectedDesktopEpoch,
		expectedRouteEpoch: operation.expectedRouteEpoch, requestHash: operation.requestHash,
		route: { origin: ORIGIN, routeId: PAIR, ...receipt } })
	// route-create 的意图必须是 active；服务端回 paused 不得覆盖。
	const create = (await store.prepareOperation({ kind: 'route-create', opOrigin: ORIGIN, expectedEpoch: 1, routeId: PAIR,
		subject: { pairId: PAIR, phoneKey: PHONE }, candidates: { phoneToken: PHONE_TOKEN, resume: RESUME } })).pendingOps.at(-1)
	await assert.rejects(store.commitOperation(create.operationId, bind({ routeEpoch: 2, state: 'paused', expiresAt: route().expiresAt }, create)),
		error => error?.code === 'ACCESS_EPOCH_CONFLICT')
	const active = (await store.prepareOperation({ kind: 'route-state', opOrigin: ORIGIN, expectedEpoch: 1, routeId: PAIR,
		state: 'active', subject: { pairId: PAIR, phoneKey: PHONE }, candidates: {} })).pendingOps.at(-1)
	await assert.rejects(store.commitOperation(active.operationId, bind({ routeEpoch: 2, state: 'active', expiresAt: Date.now() - 1 }, active)),
		error => error?.code === 'ACCESS_EXPIRED_RECEIPT')
	await store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, enabled: false },
		devices: { [PAIR]: { ...current.devices[PAIR], allowRelay: false } } } }))
	const paused = (await store.prepareOperation({ kind: 'route-state', opOrigin: ORIGIN, expectedEpoch: 1, routeId: PAIR,
		state: 'paused', subject: { pairId: PAIR, phoneKey: PHONE }, candidates: {} })).pendingOps.at(-1)
	await assert.rejects(store.commitOperation(paused.operationId, bind({ routeEpoch: 1, state: 'paused', expiresAt: route().expiresAt + 1_000 }, paused)),
		error => error?.code === 'ACCESS_EPOCH_CONFLICT')
	const sameAgain = (await store.prepareOperation({ kind: 'route-state', opOrigin: ORIGIN, expectedEpoch: 1, routeId: PAIR,
		state: 'paused', subject: { pairId: PAIR, phoneKey: PHONE }, candidates: {} })).pendingOps.at(-1)
	await assert.rejects(store.commitOperation(sameAgain.operationId, bind({ routeEpoch: 2, state: 'paused', expiresAt: route().expiresAt }, sameAgain)),
		error => error?.code === 'ACCESS_EPOCH_CONFLICT')
	assert.equal(store.load().receipts.length, 0)
	assert.ok(store.load().pendingOps.length >= 2)
})

test('R3 秒级 expiresAt 在回执边界转毫秒，锁内时间做最终过期校验', async t => {
	const { store } = await seeded(t)
	const seconds = Math.floor(Date.now() / 1_000) + 600
	const operation = (await store.prepareOperation({ kind: 'route-state', opOrigin: ORIGIN, expectedEpoch: 1, routeId: PAIR,
		state: 'active', subject: { pairId: PAIR, phoneKey: PHONE }, candidates: {} })).pendingOps.at(-1)
	await store.commitOperation(operation.operationId, { device: PAIR, expectedEpoch: operation.expectedEpoch,
		expectedAccountEpoch: operation.expectedAccountEpoch, expectedDesktopEpoch: operation.expectedDesktopEpoch,
		expectedRouteEpoch: operation.expectedRouteEpoch, requestHash: operation.requestHash,
		route: { origin: ORIGIN, routeId: PAIR, routeEpoch: 2, state: 'active', expiresAt: seconds } })
	const saved = store.load().accessRoutes[PAIR]
	assert.deepEqual([saved.remoteState, saved.expiresAt], ['active', seconds * 1_000])
	assert.equal(quotaFromStatus({ state: '__proto__' }).state, 'unavailable')
})

test('未选中路线实体的 pairId 也参与跨 pairId 待办校验', async t => {
	const pending = { operationId: '5'.repeat(32), kind: 'route-create', opOrigin: ORIGIN, expectedEpoch: 0,
		requestHash: '6'.repeat(64), phase: 'prepared', expectedRevision: 1, routeId: PAIR,
		expectedAccountEpoch: 1, expectedDesktopEpoch: 1, expectedRouteEpoch: 0,
		subject: { pairId: '2'.repeat(32), phoneKey: '8'.repeat(64) }, candidates: { phoneToken: PHONE_TOKEN, resume: RESUME } }
	const state = stateWith({ accessRoutes: { [PAIR]: route({ pairId: PAIR }) },
		devices: { [PAIR]: device({ selectedRoute: 'none' }), ['2'.repeat(32)]: device({ phoneKey: '8'.repeat(64), authorityId: '4'.repeat(32), selectedRoute: 'none' }) },
		pendingOps: [pending] })
	assert.throws(() => validateAccessState(state), error => error?.code === 'ACCESS_INVALID')
})

test('事务提交不得用待办 origin 覆盖实体 origin', async t => {
	const { store } = await seeded(t)
	const tx = new RelayAccessTransactions({ store, http: {} })
	await assert.rejects(tx.commitRoute({ routeId: PAIR, opOrigin: 'https://other.example', kind: 'route-state',
		requestHash: '6'.repeat(64), expectedEpoch: 1, expectedAccountEpoch: 1, expectedDesktopEpoch: 1, expectedRouteEpoch: 1 },
	PAIR, { routeId: PAIR, state: 'paused', routeEpoch: 1, expiresAt: Date.now() + 60_000 }), error => error?.code === 'ACCESS_ORIGIN_MISMATCH')
})

test('origin 冲突先于代际比较；撤销目标同 routeId 异源直接拒绝', async t => {
	const { store } = await seeded(t)
	const op = (await store.prepareOperation({ kind: 'route-state', opOrigin: ORIGIN, expectedEpoch: 1, routeId: PAIR,
		state: 'paused', subject: { pairId: PAIR, phoneKey: PHONE }, candidates: {} })).pendingOps.at(-1)
	await assert.rejects(store.commitOperation(op.operationId, { device: PAIR, expectedEpoch: 1, expectedAccountEpoch: 1,
		expectedDesktopEpoch: 1, expectedRouteEpoch: 99, requestHash: op.requestHash,
		route: { origin: 'https://other.example', routeId: PAIR, routeEpoch: 99, state: 'paused', expiresAt: Date.now() + 60_000 } }),
	error => error?.code === 'ACCESS_ORIGIN_MISMATCH')
	const stateRevokedConflict = stateWith({ accessRoutes: { [PAIR]: route({ pairId: PAIR }) }, devices: { [PAIR]: device({ selectedRoute: 'none' }) },
		pendingOps: [{ kind: 'route-state', opOrigin: 'https://other.example', routeId: PAIR, expectedRouteEpoch: 1,
			subject: { pairId: PAIR }, operationId: '5'.repeat(32), state: 'revoked' }] })
	assert.throws(() => revocationTargets(stateRevokedConflict, PAIR), error => error?.code === 'ACCESS_ORIGIN_MISMATCH')
	const stateStalePaused = stateWith({ accessRoutes: { [PAIR]: route({ pairId: PAIR }) }, devices: { [PAIR]: device({ selectedRoute: 'none' }) },
		pendingOps: [{ kind: 'route-state', opOrigin: 'https://other.example', routeId: PAIR, expectedRouteEpoch: 1,
			subject: { pairId: PAIR }, operationId: '6'.repeat(32), state: 'paused' }] })
	const targets = revocationTargets(stateStalePaused, PAIR)
	assert.equal(targets.length, 1)
	assert.equal(targets[0].origin, ORIGIN)
})

test('needsReconcile 之前先报 origin 冲突，且不消费待办', async t => {
	const { store } = await seeded(t)
	const op = (await store.prepareOperation({ kind: 'route-state', opOrigin: ORIGIN, expectedEpoch: 1, routeId: PAIR,
		state: 'paused', subject: { pairId: PAIR, phoneKey: PHONE }, candidates: {} })).pendingOps.at(-1)
	await store.update(() => store.load(), current => ({ state: { ...current,
		pendingOps: current.pendingOps.map(item => item.operationId === op.operationId ? { ...item, needsReconcile: true } : item) } }))
	await assert.rejects(store.commitOperation(op.operationId, { device: PAIR, expectedEpoch: 1, expectedAccountEpoch: 9,
		expectedDesktopEpoch: 9, expectedRouteEpoch: 9, requestHash: op.requestHash,
		route: { origin: 'https://other.example', routeId: PAIR, routeEpoch: 9, state: 'paused', expiresAt: Date.now() + 60_000 } }),
	error => error?.code === 'ACCESS_ORIGIN_MISMATCH')
	assert.ok(store.load().pendingOps.some(item => item.operationId === op.operationId))
})

test('撤销目标保留首个非空 pendingId', async () => {
	const first = '5'.repeat(32), second = '6'.repeat(32)
	const target = revocationTargets(stateWith({ accessRoutes: {}, devices: { [PAIR]: device({ selectedRoute: 'none' }) },
		pendingOps: [{ operationId: first, kind: 'route-state', state: 'revoked', opOrigin: ORIGIN, routeId: PAIR,
			expectedRouteEpoch: 1, subject: { pairId: PAIR } },
		{ operationId: second, kind: 'route-state', state: 'revoked', opOrigin: ORIGIN, routeId: PAIR,
			expectedRouteEpoch: 1, subject: { pairId: PAIR } }] }), PAIR)[0]
	assert.equal(target.pendingId, first)
	assert.deepEqual(target.pendingIds, [first, second])
})

test('同一 pendingId 已有冻结归属时不得重归属到新路线', async () => {
	const frozenId = '5'.repeat(32)
	const record = { origin: ORIGIN, routeId: PAIR, operationId: '7'.repeat(32), expectedRouteEpoch: 1,
		state: 'revoked', pairId: PAIR, pendingIds: [frozenId] }
	const state = stateWith({ revocations: [record] })
	assert.throws(() => persistRevocations(state, [{ origin: ORIGIN, routeId: '2'.repeat(32),
		expectedRouteEpoch: 1, pairId: PAIR, pendingIds: [frozenId] }], { newId: () => '8'.repeat(32) }),
	error => error?.code === 'ACCESS_ORIGIN_MISMATCH')
	assert.equal(state.revocations.length, 1)
})

test('删除重试不扩充已持久化的 pendingIds 快照', async () => {
	const frozenId = '5'.repeat(32), laterId = '6'.repeat(32)
	const record = { origin: ORIGIN, routeId: PAIR, operationId: '7'.repeat(32), expectedRouteEpoch: 1,
		state: 'revoked', pairId: PAIR, pendingIds: [frozenId] }
	const state = stateWith({ revocations: [record], accessRoutes: { [PAIR]: route({ pairId: PAIR }) },
		pendingOps: [{ operationId: laterId, kind: 'route-create', opOrigin: ORIGIN, routeId: PAIR,
			expectedRouteEpoch: 1, subject: { pairId: PAIR }, candidates: {} }] })
	const next = persistRevocations(state, revocationTargets(state, PAIR), { newId: () => '8'.repeat(32) })
	assert.deepEqual(next.revocations[0].pendingIds, [frozenId])
	assert.equal(next.revocations[0].operationId, record.operationId)
})

test('落盘前第二次 guard 拒绝时不发布', async t => {
	const { store } = await seeded(t)
	const before = store.load()
	let calls = 0
	store.guard = () => { calls += 1; if (calls === 2) throw Object.assign(new Error('frozen'), { code: 'ACCESS_READONLY' }) }
	await assert.rejects(store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, enabled: false } } })),
		error => error?.code === 'ACCESS_READONLY')
	assert.equal(calls, 2)
	assert.deepEqual(store.load(), before)
})

test('跨 pairId 复用 routeId 在迁移与锁内提交都被拒绝', async t => {
	const legacy = legacyState()
	legacy.devices['2'.repeat(32)] = { ...legacy.devices[PAIR] }
	assert.throws(() => convertLegacyAccessState(legacy), error => error?.code === 'ACCESS_INVALID')
	const { store } = await seeded(t, { devices: { [PAIR]: device(),
		['2'.repeat(32)]: device({ phoneKey: '8'.repeat(64), authorityId: '4'.repeat(32), selectedRoute: 'none' }) } })
	await assert.rejects(store.prepareOperation({ kind: 'route-create', opOrigin: ORIGIN, expectedEpoch: 1,
		routeId: PAIR, subject: { pairId: '2'.repeat(32), phoneKey: '8'.repeat(64) }, candidates: { phoneToken: PHONE_TOKEN, resume: RESUME } }),
	error => error?.code === 'ACCESS_SUBJECT_MISMATCH')
	assert.equal(store.load().pendingOps.length, 0)
})

test('缺 kind 对应绑定载荷即拒绝，且待办保留', async t => {
	const { store } = await seeded(t, { accountsByOrigin: {}, accessRoutes: {}, devices: {} })
	const redeem = (await store.prepareOperation({ kind: 'redeem', opOrigin: ORIGIN, expectedEpoch: 0, subject: {},
		candidates: { accountToken: ACCOUNT, desktopToken: DESKTOP } })).pendingOps.at(-1)
	await assert.rejects(store.commitOperation(redeem.operationId, { requestHash: redeem.requestHash }),
		error => error?.code === 'ACCESS_ARGUMENT_INVALID')
	assert.equal(store.load().pendingOps.length, 1)
	const { store: routeStore } = await seeded(t)
	const created = (await routeStore.prepareOperation({ kind: 'route-create', opOrigin: ORIGIN, expectedEpoch: 0,
		routeId: '8'.repeat(32), subject: { pairId: PAIR, phoneKey: PHONE }, candidates: { phoneToken: PHONE_TOKEN, resume: RESUME } })).pendingOps.at(-1)
	await assert.rejects(routeStore.commitOperation(created.operationId, { requestHash: created.requestHash }),
		error => error?.code === 'ACCESS_ARGUMENT_INVALID')
	assert.equal(routeStore.load().pendingOps.length, 1)
})

/* ------------------------------- 控制器补强 ------------------------------- */

test('暂停中的路线换密在出网前拒绝', async t => {
	const { store } = await seeded(t)
	let calls = 0
	const controller = new RelayAccessController({ store, http: { async upsertRoute() { calls++ } },
		pairings: () => ({ list: () => [], paired: () => null }), dialer: () => null,
		defaultOrigin: () => ORIGIN, bridge: { log: { warn() {} } }, terminate: () => {} })
	await assert.rejects(controller.rotateRoute(PAIR), error => error?.code === 'ACCESS_ROUTE_STATE_UNSUPPORTED')
	assert.equal(calls, 0)
})

test('规范能力位优先，旧 relayAccess 仅作过渡兼容', () => {
	assert.equal(echoedRelayAccess({ capabilities: { relayAccessV1: true } }), true)
	assert.equal(echoedRelayAccess({ capabilities: { relayAccessV1: false }, relayAccess: true }), false)
	assert.equal(echoedRelayAccess({ relayAccess: true }), true)
	assert.equal(echoedRelayAccess({ capabilities: null, relayAccess: true }), true)
})

test('同一 revision 的授权本体不随时钟跨过 expiresAt 漂移', async t => {
	const expiresAt = Date.now() + 1_000
	const { store } = await seeded(t, { accessRoutes: { [PAIR]: route({ remoteState: 'active', expiresAt }) } })
	const at = Date.now()
	const before = readRelayAuthority(store.verify(), PAIR, { now: at }).authority
	const after = readRelayAuthority(store.verify(), PAIR, { now: at + 86_400_000 }).authority
	assert.deepEqual(after, before)
})

test('总开关按实际授权投影推进 revision（v3 paused + 旧 v2 granted 场景）', async t => {
	const { store } = await seeded(t, { policy: { enabled: true, defaultAllowRelay: false },
		devices: { [PAIR]: device({ legacy: { origin: ORIGIN, hostToken: 'a'.repeat(64), hostResume: 'b'.repeat(64), expiresAt: Date.now() + 600_000 } }) } })
	const record = { id: PAIR, phoneKey: PHONE }
	const controller = new RelayAccessController({ store, http: new RelayAccessHttp(),
		pairings: () => ({ list: () => [record], paired: id => id === PAIR ? record : null }), dialer: () => null,
		defaultOrigin: () => ORIGIN, bridge: { log: { warn() {} } }, terminate: () => {} })
	const before = readRelayAuthority(store.verify(), PAIR).authority
	const revision = store.verify().devices[PAIR].revision
	await controller.setEnabled(false)
	const after = readRelayAuthority(store.verify(), PAIR).authority
	assert.equal(before.state, 'granted')
	assert.equal(after.state, 'paused')
	assert.ok(after.revision > revision, 'effective authorization change must advance revision')
})

test('迁移未收敛时控制器不建路也不启动 dialer', async t => {
	const server = await startR3(t)
	const { store, controller, dialer } = await controllerFixture(t, server, undefined, { converged: false })
	// 冻结后所有写路径在锁内被 READONLY 拒绝，不产生拨号或路线。
	await assert.rejects(controller.registerDevice({ id: PAIR, phoneKey: PHONE }), error => error?.code === 'ACCESS_READONLY')
	await assert.rejects(controller.setDeviceRelay(PAIR, true), error => error?.code === 'ACCESS_READONLY')
	await assert.rejects(controller.setEnabled(true), error => error?.code === 'ACCESS_READONLY')
	assert.equal(dialer.events.some(event => event.startsWith('start:')), false)
	assert.deepEqual(store.verify()?.accessRoutes ?? {}, {})
})

async function controllerFixture(t, server, records = [{ id: PAIR, label: 'phone', phoneKey: PHONE }], { converged = true } = {}) {
	const dir = await tempProfile(t)
	const pairings = { list: () => records, paired: id => records.find(record => record.id === id) }
	const dialer = { events: [], start(record) { this.events.push(`start:${record.id}`) }, stop(id) { this.events.push(`stop:${id}`) } }
	const store = new RelayAccessStore(dir)
	const controller = new RelayAccessController({ store, http: new RelayAccessHttp(), pairings: () => pairings,
		dialer: () => dialer, defaultOrigin: () => server.url, bridge: { log: { warn() {} } }, terminate: () => {},
		converged: () => converged })
	await controller.boot()
	return { store, controller, dialer, records }
}

test('首次绑定且总开关已开时自动为已允许设备补建路由', async t => {
	const server = await startR3(t)
	const { store, controller, records } = await controllerFixture(t, server)
	await controller.setDefaultAllowRelay(true)
	await controller.setEnabled(true)
	records[0] && await controller.registerDevice({ id: PAIR, phoneKey: PHONE })
	await controller.redeem(server.state.invite, { origin: server.url })
	const status = await controller.status()
	assert.equal(status.devices[0].route?.remoteState, 'active')
	assert.ok(store.verify().accessRoutes[Object.keys(store.verify().accessRoutes)[0]])
})

test('桌面换密丢回包按 account 角色恢复，且只使用持久化待办的桌面代际', async t => {
	const server = await startR3(t)
	const { store, controller } = await controllerFixture(t, server)
	await controller.redeem(server.state.invite, { origin: server.url })
	server.control.drop.add('/v3/accounts/desktop-credential')
	await controller.rotateDesktop()
	const calls = server.state.calls.filter(call => call.path === '/v3/accounts/desktop-credential')
	// 丢回包后用同一 operationId/候选摘要/待办代际幂等重放，不调通用恢复。
	assert.equal(calls.length, 2)
	assert.deepEqual([calls[0].body.operationId, calls[1].body.operationId, calls[1].body.expectedEpoch], [calls[0].body.operationId, calls[0].body.operationId, 1])
	assert.equal(server.state.calls.some(call => call.path === '/v3/operations/recover'), false)
	assert.equal(store.verify().accountsByOrigin[server.url].desktopEpoch, 2)
})

test('撤销丢回包且恢复失败时保留独立撤销意图，对账确认后才清理', async t => {
	const server = await startR3(t)
	const { store, controller } = await controllerFixture(t, server)
	await controller.redeem(server.state.invite, { origin: server.url })
	await controller.setDeviceRelay(PAIR, true)
	await controller.setEnabled(true)
	const routeId = (await controller.status()).devices[0].route.routeId
	server.control.dropPrefix.add('POST /v3/routes')
	server.control.reject.set('/v3/operations/recover', { status: 401, error: 'invalid_credential' })
	await controller.revokePairing(PAIR)
	assert.equal(store.verify().devices[PAIR], undefined)
	const revocations = store.verify().revocations
	assert.deepEqual([revocations.length, revocations[0].routeId, revocations[0].state], [1, routeId, 'revoked'])
	server.control.reject.delete('/v3/operations/recover')
	await controller.reconcile(revocations[0].operationId)
	assert.equal(store.verify().revocations.length, 0)
})

test('待撤销待办遇 401 墓碑用原 operationId 幂等重放确认', async t => {
	const server = await startR3(t)
	const { store, controller } = await controllerFixture(t, server)
	await controller.redeem(server.state.invite, { origin: server.url })
	await controller.setDeviceRelay(PAIR, true)
	await controller.setEnabled(true)
	const route = store.verify().accessRoutes[(await controller.status()).devices[0].route.routeId]
	const op = (await store.prepareOperation({ kind: 'route-state', opOrigin: server.url, expectedEpoch: route.routeEpoch,
		routeId: route.routeId, state: 'revoked', subject: { pairId: PAIR, phoneKey: PHONE }, candidates: {} })).pendingOps.at(-1)
	server.control.reject.set('/v3/operations/recover', { status: 401, error: 'invalid_credential' })
	await controller.reconcile(op.operationId)
	assert.equal(store.verify().accessRoutes[route.routeId].remoteState, 'revoked')
	assert.equal(store.verify().pendingOps.length, 0)
})

test('待确认建路先恢复真实 epoch 再撤销，不用 0 直接写撤销', async t => {
	const server = await startR3(t)
	const { store, controller } = await controllerFixture(t, server)
	await controller.setEnabled(false)
	await controller.redeem(server.state.invite, { origin: server.url })
	await controller.setDeviceRelay(PAIR, true)
	server.control.dropPrefix.add('PUT /v3/routes')
	server.control.reject.set('/v3/operations/recover', { status: 401, error: 'invalid_credential' })
	await controller.setEnabled(true)
	const pending = store.verify().pendingOps.find(op => op.kind === 'route-create')
	assert.ok(pending)
	await controller.revokePairing(PAIR)
	const saved = store.verify()
	assert.equal(saved.devices[PAIR], undefined)
	assert.equal(saved.revocations[0].expectedRouteEpoch, 0)
	assert.ok(saved.pendingOps.some(op => op.operationId === pending.operationId), 'unconfirmed create must be retained')
	server.control.dropPrefix.delete('PUT /v3/routes')
	server.control.reject.delete('/v3/operations/recover')
	await controller.reconcile(saved.revocations[0].operationId)
	const final = store.verify()
	assert.equal(final.revocations.length, 0)
	assert.equal(final.pendingOps.length, 0)
	assert.equal(final.accessRoutes[pending.routeId], undefined)
})

test('无桌面凭据时删除配对仍持久化撤销目标并本地删除', async t => {
	const { store } = await seeded(t, { accountsByOrigin: { [ORIGIN]: { ...account(), desktopToken: undefined } } })
	let calls = 0
	const record = { id: PAIR, phoneKey: PHONE }
	const controller = new RelayAccessController({ store, http: { async setRouteState() { calls++ } },
		pairings: () => ({ list: () => [record], paired: id => id === PAIR ? record : null }), dialer: () => null,
		defaultOrigin: () => ORIGIN, bridge: { log: { warn() {} } }, terminate: () => {} })
	await controller.revokePairing(PAIR)
	const saved = store.verify()
	assert.equal(saved.devices[PAIR], undefined)
	assert.equal(saved.revocations.length, 1)
	assert.equal(saved.revocations[0].routeId, PAIR)
	assert.equal(saved.revocations[0].operationId.length, 32)
	assert.equal(calls, 0)
})

test('配额 reason 不进入面板投影，active 映射为本地 reachable', async t => {
	const server = await startR3(t, { quota: { state: 'active', availableBytes: null, totalBytes: 100,
		expiresAt: Date.now() + 60_000, sampledAt: Date.now(), reason: 'UPSTREAM-SECRET-REASON' } })
	const { controller } = await controllerFixture(t, server)
	await controller.redeem(server.state.invite, { origin: server.url })
	const status = controller.status()
	assert.deepEqual([status.quota.state, status.quota.availableBytes], ['reachable', null])
	assert.equal(JSON.stringify(status).includes('UPSTREAM-SECRET-REASON'), false)
})

test('HTTP 响应体中断归为 ambiguous，进入恢复而不是吞成空响应', async t => {
	const server = createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
		res.write('{"state":')
		setTimeout(() => res.socket?.destroy(), 5)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
	const http = new RelayAccessHttp({ timeoutMs: 2_000 })
	await assert.rejects(http.desktopStatus({ origin: `http://127.0.0.1:${server.address().port}`, desktopToken: DESKTOP }),
		error => error instanceof RelayHttpError && error.ambiguous === true)
})
