// #10 D 第二轮复核收口：版本重试、解锁拨号、跨代隔离、预约保留、上游复查与满额透传。
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AttachmentUploads } from '../attachment-uploads.js'
import { invokeArtifactDownload } from '../artifact-downloads.js'
import { invokeLocalWeb, revokeLocalWeb } from '../local-web.js'
import { RelayAccessHttp } from '../relay-access-http.js'
import { RelayBilling, businessQuotaExhausted, readEntitlement } from '../relay-billing.js'
import { prepareBillingRoute } from '../relay-billing-route.js'
import { createRelayBilling } from '../relay-billing-sync.js'
import { selectDialTarget } from '../relay-dialer.js'
import { emptyAccessState } from '../relay-access-schema.js'
import { selectedRoute } from '../relay-access-session.js'
import { entitlementSnapshot, startBillingRelay } from './helpers/relay-billing-mock.mjs'

const PAIR = '1'.repeat(32)
const DESKTOP_TOKEN = 'd'.repeat(64)
const PHONE_KEY = 'f'.repeat(64)
const NEW_ROUTE = '2'.repeat(32)

function deviceFor(transport = 'relay') {
	return {
		tokenId: PAIR, sessionId: 'd1', active: true, transport, peer: {}, disposed: false,
		streams: new Map(), pendingUnsub: new Set(), activityRevision: 0,
	}
}

async function billingHarness(t, options = {}) {
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot(options) })
	const billing = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000 }),
		credentials: () => ({ origin: server.url, desktopToken: DESKTOP_TOKEN, routeId: server.state.routeId }),
	})
	await billing.sync(PAIR, { attach: true })
	return { server, billing }
}

async function temporary(t, prefix = 'narwal-closeout-') {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

function relayAccess(origin) {
	return {
		policy: { enabled: true, defaultAllowRelay: false },
		accountsByOrigin: { [origin]: { ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: 'a'.repeat(64),
			desktopToken: DESKTOP_TOKEN, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' } },
		accessRoutes: { [PAIR]: { routeId: PAIR, origin, ownerId: 'owner_1', relayDesktopId: 'desk_1',
			routeEpoch: 1, expiresAt: Date.now() + 3_600_000, remoteState: 'active', phoneToken: 'e'.repeat(64) } },
		devices: { [PAIR]: { phoneKey: PHONE_KEY, allowRelay: true, authorityId: '3'.repeat(32), revision: 1,
			authorityState: 'granted', selectedRoute: { kind: 'access', origin, routeId: PAIR } } },
		pendingOps: [], receipts: [],
	}
}

async function uploadsFixture(t, billing) {
	const dir = await temporary(t)
	const calls = []
	const record = async args => {
		const chunks = []
		for await (const chunk of args.data) chunks.push(Buffer.from(chunk))
		calls.push({ args, bytes: Buffer.concat(chunks) })
		return { receiptId: `receipt-${calls.length}` }
	}
	const bridge = {
		store: { dir }, billing, log: { warn() {} },
		ctx: { get: key => key === 'fileUploads' ? { calls, uploadStream: record, uploadImageStream: record } : undefined },
		relayV2: { pairings: { paired: () => true } },
	}
	const uploads = new AttachmentUploads(bridge)
	t.after(() => uploads.close())
	return { uploads, calls }
}

async function bodyServer(t, body) {
	let hits = 0
	const server = createServer((_request, response) => {
		hits += 1
		response.writeHead(200, { 'content-length': String(body.length) })
		response.end(body)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
	return { port: server.address().port, hits: () => hits }
}

function seedGrant(bridge, port) {
	const grant = { port, expiresAt: Date.now() + 60_000, fromLink: false,
		responses: new Map(), sockets: new Map(), wire: 0 }
	bridge.localWeb.set(PAIR, grant)
	return grant
}

test('revision mismatch retries with the refreshed revision, including epoch_conflict', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', revision: 1, limitBytes: 1_000 })
	server.control.revisionMismatch = 1
	server.control.revisionMismatchError = 'epoch_conflict'
	const reservation = await billing.reserve({ pairId: PAIR, direction: 'up', bytes: 10 })
	const reserves = server.state.calls.filter(call => call.path === '/v3/billing/usage/reserve')
	assert.equal(reserves.length, 2)
	assert.equal(reserves[0].body.entitlementRevision, 1)
	assert.equal(reserves[1].body.entitlementRevision, 2, 'retry must never resend the stale revision')
	await billing.release({ pairId: PAIR, operationId: reservation.operationId })
})

test('in-flight reservations reach the server instead of a permanent local quota error', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', revision: 1, limitBytes: 100 })
	const first = await billing.reserve({ pairId: PAIR, direction: 'up', bytes: 80 })
	server.control.reservationBusy = true
	await assert.rejects(billing.reserve({ pairId: PAIR, direction: 'up', bytes: 30 }), error => {
		assert.equal(error.code, 'narwal/billing-unavailable')
		assert.equal(error.details.reason, 'reservation-busy')
		return true
	})
	await billing.release({ pairId: PAIR, operationId: first.operationId })
})

test('prepareRoute accepts UUID.64hex claims and desktop: hostIds, then starts dialing', async t => {
	const claimToken = `123e4567-e89b-42d3-a456-426614174000.${'a'.repeat(64)}`
	const server = await startBillingRelay(t, { claimToken, snapshot: entitlementSnapshot({ plan: 'free' }) })
	let state = {
		...emptyAccessState(),
		policy: { enabled: true, defaultAllowRelay: true },
		devices: { [PAIR]: { phoneKey: PHONE_KEY, allowRelay: true, authorityId: '3'.repeat(32), revision: 1,
			authorityState: 'unconfigured', selectedRoute: 'none' } },
	}
	const access = {
		verify: () => state,
		load: () => state,
		async update(_read, mutate) {
			const result = mutate(structuredClone(state))
			state = result?.state ?? result
			return state
		},
	}
	const billing = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000 }),
		credentials: () => {
			const { route, account } = selectedRoute(state, PAIR)
			return route && account?.desktopToken
				? { origin: route.origin, routeId: route.routeId, desktopToken: account.desktopToken } : null
		},
	})
	const starts = []
	const record = { id: PAIR, phoneKey: PHONE_KEY }
	const relay = {
		bridge: { store: { getDesktopId: () => 'desk_9f00' } }, access, http: billing.http, billing,
		pairings: { paired: () => record }, startDialer: value => starts.push(value),
	}
	const result = await prepareBillingRoute(relay, PAIR, {
		claimToken, relayUrl: server.url, hostId: 'desktop:desk_9f00',
	})
	assert.equal(result.routeId, server.state.routeId)
	const attach = server.state.calls.find(call => call.path === '/v3/billing/routes/attach')
	assert.deepEqual(attach.body, { claimToken, hostId: 'desktop:desk_9f00' })
	assert.deepEqual(starts, [record])

	const route = { ...state.accessRoutes[result.routeId], remoteState: 'paused' }
	const recordWithKey = { ...record, phoneKey: state.devices[PAIR].phoneKey }
	const pausedState = { ...state, accessRoutes: { ...state.accessRoutes, [route.routeId]: route } }
	assert.equal(selectDialTarget(pausedState, recordWithKey, Date.now(), { canRelay: false }), null)
	const unlocked = selectDialTarget(pausedState, recordWithKey, Date.now(), { canRelay: true })
	assert.equal(unlocked?.routeId, route.routeId)
	assert.equal(unlocked?.pendingUnlock, true, 'paused billing routes stay dialable after purchase')
})

test('settling across 80%/100% recomputes threshold and pushes a billing frame', async t => {
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot({ plan: 'plus', limitBytes: 100 }) })
	const bridge = { devices: new Map(), localWeb: new Map(), log: { warn() {} } }
	const relay = { bridge, http: new RelayAccessHttp({ timeoutMs: 2_000 }), access: { verify: () => relayAccess(server.url) } }
	const billing = createRelayBilling(relay)
	await billing.sync(PAIR, { attach: true })
	const adapter = { transport: 'relay', closed: false, sent: [],
		send(value) { this.sent.push(value) } }
	relay.active = new Map([[PAIR, adapter]])
	adapter.sent.length = 0

	await billing.charge({ pairId: PAIR, direction: 'up', bytes: 80 })
	assert.equal(billing.usage(PAIR).threshold, 80)
	const at80 = adapter.sent.map(value => JSON.parse(value)).find(value => value.method === 'narwal.billing.entitlement')
	assert.equal(at80?.params.entitlement.usage.threshold, 80)
	assert.equal(at80?.params.entitlement.entitlementRevision, 1, 'usage push must not wait for a revision change')

	await billing.charge({ pairId: PAIR, direction: 'up', bytes: 20 })
	assert.equal(billing.usage(PAIR).threshold, 100)
	const all = adapter.sent.map(value => JSON.parse(value)).filter(value => value.method === 'narwal.billing.entitlement')
	assert.equal(all.at(-1)?.params.entitlement.usage.threshold, 100)
})

test('a retired generation reply cannot overwrite the new route usage', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 1_000 })
	const reservation = await billing.reserve({ pairId: PAIR, direction: 'up', bytes: 10 })
	await billing.settle({ pairId: PAIR, operationId: reservation.operationId, bytes: 4 })
	assert.equal(billing.usage(PAIR).usedBytes, 4)
	billing.beginConnection(PAIR, { routeId: NEW_ROUTE, connectionGen: 2 })
	assert.equal(billing.connection(PAIR).routeId, NEW_ROUTE)
	await billing.settle({ pairId: PAIR, operationId: reservation.operationId, bytes: 7 })
	assert.equal(billing.usage(PAIR).usedBytes, 4, 'the old connection reply is isolated from the new snapshot')
	assert.equal(server.state.snapshot.usage.usedBytes, 7)
})

test('a full watermark without final keeps the reservation and later releases with final:true', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 1_000 })
	const { uploads } = await uploadsFixture(t, billing)
	const device = deviceFor('relay')
	const call = (action, extra = {}) => uploads.invoke(device, { action, sessionId: 's1', uploadId: 'u1', ...extra })
	await call('open', { name: 'retain.bin', size: 10 })
	await call('append', { offset: 0, data: Buffer.alloc(10, 3) })
	await call('cancel')
	const settles = server.state.calls.filter(call => call.path === '/v3/billing/usage/settle')
	assert.equal(settles.some(call => call.body.final === true && call.body.watermark === 10), true)
})

test('a failed cancel release keeps the cleanup record for the next cancel', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 1_000 })
	const { uploads } = await uploadsFixture(t, billing)
	const release = billing.release.bind(billing)
	let failures = 1
	billing.release = async args => {
		if (failures > 0) {
			failures -= 1
			throw new Error('release failed')
		}
		return release(args)
	}
	const device = deviceFor('relay')
	const call = (action, extra = {}) => uploads.invoke(device, { action, sessionId: 's1', uploadId: 'u1', ...extra })
	await call('open', { name: 'retry.bin', size: 5 })
	await call('append', { offset: 0, data: Buffer.alloc(5, 4) })
	await call('cancel')
	assert.equal(uploads.entries.size, 1, 'failed release must retain the cleanup record')
	await call('cancel')
	assert.equal(uploads.entries.size, 0)
	const settles = server.state.calls.filter(call => call.path === '/v3/billing/usage/settle')
	assert.equal(settles.at(-1)?.body.final, true)
})

test('HTTP upstream is never touched when the preview is revoked during reservation', async t => {
	const raw = Buffer.from('must not reach upstream')
	const upstream = await bodyServer(t, raw)
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot({ plan: 'pro', limitBytes: 10_000 }) })
	const bridge = {
		devices: new Map(), localWeb: new Map(), log: { warn() {} }, ctx: { get: () => undefined }, config: {},
		relayV2: { pairings: { paired: () => true } },
	}
	const billing = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000 }),
		credentials: () => ({ origin: server.url, desktopToken: DESKTOP_TOKEN, routeId: PAIR }),
	})
	await billing.sync(PAIR, { attach: true })
	bridge.billing = billing
	seedGrant(bridge, upstream.port)
	const device = deviceFor('relay')
	const opened = await invokeLocalWeb(bridge, device, 'openLocalWeb',
		{ url: `http://127.0.0.1:${upstream.port}/submit`, sessionId: 's1', wire: 1 }, 'i1')
	const original = billing.reserve.bind(billing)
	let signalStarted
	let releaseReservation
	const started = new Promise(resolve => { signalStarted = resolve })
	const gate = new Promise(resolve => { releaseReservation = resolve })
	billing.reserve = async args => { signalStarted(); await gate; return original(args) }
	const pending = invokeLocalWeb(bridge, device, 'localWebRequest',
		{ id: opened.id, path: '/submit', method: 'POST', headers: { 'content-type': 'text/plain' },
			body: raw.toString('base64') }, 'i2')
	await started
	revokeLocalWeb(bridge, PAIR, { routeId: PAIR, connectionGen: billing.connection(PAIR).connectionGen })
	releaseReservation()
	await assert.rejects(pending, error => error.code === 'narwal/local-web-not-shared')
	assert.equal(upstream.hits(), 0, 'zero upstream writes after revocation')
})

test('an original artifact quota error is passed through with resetsAt', async t => {
	const dir = await temporary(t)
	const blob = Buffer.alloc(128, 7)
	await writeFile(join(dir, 'blob.bin'), blob)
	const statOf = async path => {
		const info = await stat(path, { bigint: true })
		return { type: 'file', size: Number(info.size), version: `${info.mtimeNs}:${info.ctimeNs}` }
	}
	const fs = {
		lstat: async () => ({ type: 'file' }),
		stat: async target => statOf(target.path),
		contains: (root, target) => target.path.startsWith(root.path),
		processPath: value => value.path,
		processPathFromHostPath: value => value,
		async resolve(input, options) {
			if (options?.cwd) return { path: join(options.cwd, input), targetKey: join(options.cwd, input) }
			return { path: input, targetKey: input }
		},
	}
	const ctx = {
		get(key) {
			if (key === 'fs') return fs
			if (key === 'sessions') return { get: () => ({ header: { cwd: dir } }) }
		},
	}
	const ref = { kind: 'path', path: 'blob.bin' }
	const meta = await invokeArtifactDownload(ctx, 'getArtifact', { sessionId: 's1', ref }, {})
	const snapshot = readEntitlement(entitlementSnapshot({ plan: 'plus', limitBytes: 10, usedBytes: 10 }))
	const quota = businessQuotaExhausted(snapshot)
	assert.ok(Number.isSafeInteger(quota.details.resetsAt))
	await assert.rejects(invokeArtifactDownload(ctx, 'readArtifact', {
		sessionId: 's1', ref, offset: 0, length: 32, version: meta.version,
	}, {}, undefined, { beforeRead: () => { throw quota } }), error => {
		assert.equal(error.code, 'narwal/business-quota-exhausted')
		assert.equal(error.details.resetsAt, quota.details.resetsAt)
		return true
	})
})
