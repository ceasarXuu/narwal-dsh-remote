import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RelayAccessController } from '../relay-access-controller.js'
import { RelayAccessHttp } from '../relay-access-http.js'
import { RelayAccessStore } from '../relay-access-store.js'
import { startR3 } from './helpers/relay-r3-mock.mjs'

const PAIR = '1'.repeat(32)
const PHONE = '9'.repeat(64)
const ACCOUNT = 'a'.repeat(64)
const DESKTOP = 'd'.repeat(64)
const PHONE_TOKEN = 'e'.repeat(64)
const RESUME = 'f'.repeat(64)

async function tempProfile(t) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-route-state-reconcile-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

async function seedPausedRoute(t, origin, { extraPendingOps = [], revocations = [], routeOverrides = {}, policyOverrides = {} } = {}) {
	const dir = await tempProfile(t)
	const store = new RelayAccessStore(dir)
	const expiresAt = Date.now() + 3_600_000
	await store.update(() => store.load(), () => ({
		format: 1,
		migration: null,
		policy: { enabled: true, defaultAllowRelay: true, ...policyOverrides },
		targetOrigin: origin,
		accountsByOrigin: {
			[origin]: {
				ownerId: 'owner_1', relayDesktopId: 'desk_1',
				accountToken: ACCOUNT, desktopToken: DESKTOP,
				accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
			},
		},
		accessRoutes: {
			[PAIR]: {
				routeId: PAIR, origin, ownerId: 'owner_1', relayDesktopId: 'desk_1',
				routeEpoch: 1, expiresAt, remoteState: 'paused',
				phoneToken: PHONE_TOKEN, resume: RESUME, pairId: PAIR,
				...routeOverrides,
			},
		},
		devices: {
			[PAIR]: {
				phoneKey: PHONE, allowRelay: true, authorityId: '3'.repeat(32), revision: 3,
				authorityState: 'unconfigured', selectedRoute: { kind: 'access', origin, routeId: PAIR },
			},
		},
		pendingOps: [],
		receipts: [],
		revocations,
	}))
	for (const op of extraPendingOps) {
		await store.prepareOperation({
			kind: 'route-state',
			opOrigin: origin,
			expectedEpoch: 1,
			expectedRouteEpoch: 1,
			expectedAccountEpoch: 1,
			expectedDesktopEpoch: 1,
			expectedRevision: 3,
			routeId: PAIR,
			state: 'active',
			subject: { pairId: PAIR, phoneKey: PHONE },
			candidates: {},
			...op,
		})
	}
	return { dir, store, expiresAt }
}

function makeController(t, store, origin, { reconcileDelayMs = 30_000 } = {}) {
	const records = [{ id: PAIR, label: 'iPhone', phoneKey: PHONE }]
	const pairings = { list: () => records, paired: id => records.find(r => r.id === id) }
	const dialer = { started: [], stopped: [], start(r) { this.started.push(r.id) }, stop(id) { this.stopped.push(id) } }
	const controller = new RelayAccessController({
		store,
		http: new RelayAccessHttp({ timeoutMs: 1_000 }),
		pairings: () => pairings,
		dialer: () => dialer,
		defaultOrigin: () => origin,
		bridge: { log: { warn() {} } },
		terminate: () => {},
		reconcileDelayMs,
	})
	t.after(() => controller.stop())
	return { controller, dialer }
}

test('desktop Settings UI and rebuilt client.js omit all Relay and Traffic UI and strings', async () => {
	const root = new URL('..', import.meta.url)
	const pairingsSrc = await readFile(new URL('ui/narwal/pairings.js', root), 'utf8')
	const localeSrc = await readFile(new URL('ui/narwal/locale.js', root), 'utf8')
	const bundle = await readFile(new URL('client.js', root), 'utf8')

	for (const forbidden of [
		'RelaySection', 'TrafficSection', '待对账的中继操作', '\\u5f85\\u5bf9\\u8d26', 'Pending relay operations',
		'relayPending', 'relayReconcile', "action: 'reconcile'", 'action:"reconcile"',
		'桌面中继', '中继额度', '中继协作', 'relayAutoReady', 'relayTitle', 'relayQuota',
		'Relay 中转', 'Relay 已启用', '/relay-access',
		'流量统计', 'Traffic usage', 'trafficTitle', 'trafficRange', 'trafficDetails', '按日明细',
	]) {
		assert.equal(pairingsSrc.includes(forbidden), false, `ui/narwal/pairings.js must not contain ${forbidden}`)
		assert.equal(localeSrc.includes(forbidden), false, `ui/narwal/locale.js must not contain ${forbidden}`)
		assert.equal(bundle.includes(forbidden), false, `client.js must not contain ${forbidden}`)
	}
})

test('boot silently reconciles a committed route-state op and prunes all stale duplicates', async t => {
	const server = await startR3(t)
	const ops = Array.from({ length: 6 }, (_, i) => ({ operationId: `${i + 1}`.repeat(32) }))
	const { store, expiresAt } = await seedPausedRoute(t, server.url, { extraPendingOps: ops })
	// Simulate that op #4 actually succeeded on the relay server before the reply was dropped.
	server.state.routes.set(PAIR, { routeId: PAIR, routeEpoch: 2, state: 'active', expiresAt })
	server.state.receipts.set('4'.repeat(32), { routeId: PAIR, routeEpoch: 2, state: 'active', expiresAt, operationId: '4'.repeat(32) })

	const { controller, dialer } = makeController(t, store, server.url)
	const status = await controller.boot()

	assert.equal(status.pending.length, 0)
	assert.equal(store.verify().pendingOps.length, 0)
	assert.equal(store.verify().accessRoutes[PAIR].remoteState, 'active')
	assert.equal(store.verify().accessRoutes[PAIR].routeEpoch, 2)
	assert.ok(dialer.started.includes(PAIR))
})

test('boot silently abandons stale route-state ops rejected with 401 by recover and activates cleanly', async t => {
	const server = await startR3(t)
	const ops = Array.from({ length: 6 }, (_, i) => ({ operationId: `${i + 1}`.repeat(32) }))
	const { store, expiresAt } = await seedPausedRoute(t, server.url, { extraPendingOps: ops })
	server.state.routes.set(PAIR, { routeId: PAIR, routeEpoch: 1, state: 'paused', expiresAt })

	const { controller } = makeController(t, store, server.url)
	const status = await controller.boot()

	assert.equal(status.pending.length, 0)
	assert.equal(store.verify().pendingOps.length, 0)
	assert.equal(store.verify().accessRoutes[PAIR].remoteState, 'active')
	assert.equal(store.verify().accessRoutes[PAIR].routeEpoch, 2)
})

test('offline boot preserves ambiguous route-state ops without appending duplicates and recovers an older committed op once online', async t => {
	const server = await startR3(t)
	const ops = Array.from({ length: 6 }, (_, i) => ({ operationId: `${i + 1}`.repeat(32) }))
	const { store, expiresAt } = await seedPausedRoute(t, server.url, { extraPendingOps: ops })
	server.state.routes.set(PAIR, { routeId: PAIR, routeEpoch: 1, state: 'paused', expiresAt })
	server.control.reject.set('/v3/operations/recover', { status: 503, error: 'unavailable' })
	server.control.reject.set(`/v3/routes/${PAIR}/state`, { status: 503, error: 'unavailable' })

	const { controller } = makeController(t, store, server.url, { reconcileDelayMs: 40 })
	await controller.boot()

	// Offline boot preserves ambiguous ops (never erasing an older committed ID) and reuses existing op instead of appending a 7th.
	assert.equal(store.verify().pendingOps.length, 6)

	// Relay comes back online with an OLDER op (#2) committed: background timer recovers #2 and prunes all 5 others.
	const olderCommittedId = '2'.repeat(32)
	server.control.reject.delete('/v3/operations/recover')
	server.control.reject.delete(`/v3/routes/${PAIR}/state`)
	server.state.routes.set(PAIR, { routeId: PAIR, routeEpoch: 2, state: 'active', expiresAt })
	server.state.receipts.set(olderCommittedId, { routeId: PAIR, routeEpoch: 2, state: 'active', expiresAt, operationId: olderCommittedId })

	for (let i = 0; i < 60 && store.verify().pendingOps.length > 0; i += 1) {
		await new Promise(resolve => setTimeout(resolve, 25))
	}
	assert.equal(store.verify().pendingOps.length, 0)
	assert.equal(store.verify().accessRoutes[PAIR].remoteState, 'active')
	assert.equal(store.verify().accessRoutes[PAIR].routeEpoch, 2)
})

test('409 epoch_conflict on non-revocation route-state is abandoned immediately and never accumulates', async t => {
	const server = await startR3(t)
	const { store, expiresAt } = await seedPausedRoute(t, server.url)
	// Server already moved to epoch 5, so expectedRouteEpoch=1 gets 409 epoch_conflict.
	server.state.routes.set(PAIR, { routeId: PAIR, routeEpoch: 5, state: 'active', expiresAt })

	const { controller } = makeController(t, store, server.url)
	await controller.boot()
	assert.equal(store.verify().pendingOps.length, 0)
})

test('background route-state cleanup never drops revoked or route-create pendingOps', async t => {
	const server = await startR3(t)
	const revokeId = 'a'.repeat(32)
	const staleActiveId = 'b'.repeat(32)
	const { store, expiresAt } = await seedPausedRoute(t, server.url, {
		extraPendingOps: [
			{ operationId: staleActiveId, state: 'active' },
			{ operationId: revokeId, state: 'revoked' },
		],
	})
	server.state.routes.set(PAIR, { routeId: PAIR, routeEpoch: 1, state: 'paused', expiresAt })
	server.control.reject.set('/v3/operations/recover', { status: 401, error: 'invalid_credential' })
	server.control.reject.set(`/v3/routes/${PAIR}/state`, { status: 409, error: 'epoch_conflict' })

	const { controller } = makeController(t, store, server.url)
	await controller.boot()

	const remaining = store.verify().pendingOps
	assert.deepEqual(remaining.map(op => [op.operationId, op.state]), [[revokeId, 'revoked']])
})
