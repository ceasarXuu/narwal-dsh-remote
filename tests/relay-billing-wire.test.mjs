// #10 D：三端统一线上协议（issue10-wire-addendum §3）的桌面侧回归。
// 覆盖真实响应形状（UTC 字符串 / Free null / reservationId / grantedBytes / final / 409）
// 与跨路续传、prompt 结构识别和满额下文字聊天 + Agent 问答。
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AttachmentUploads } from '../attachment-uploads.js'
import { handleDeviceFrame } from '../bridge-rpc.js'
import { RelayAccessHttp } from '../relay-access-http.js'
import { RelayBilling, readEntitlement } from '../relay-billing.js'
import { prepareBillingRoute } from '../relay-billing-route.js'
import { createRelayBilling } from '../relay-billing-sync.js'
import { selectedRoute } from '../relay-access-session.js'
import { deliverTerminalOutputOverRelay, relayBusinessBypass } from '../relay-billing-transfer.js'
import { entitlementSnapshot, startBillingRelay } from './helpers/relay-billing-mock.mjs'

const PAIR = '1'.repeat(32)
const DEVICE_TOKEN = 'd'.repeat(64)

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
		credentials: () => ({ origin: server.url, desktopToken: DEVICE_TOKEN, routeId: server.state.routeId }),
	})
	await billing.sync(PAIR, { attach: true })
	return { server, billing }
}

async function temporary(t) {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'narwal-billing-wire-')))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

function uploadService() {
	const calls = []
	const record = async args => {
		const chunks = []
		for await (const chunk of args.data) chunks.push(Buffer.from(chunk))
		calls.push({ args, bytes: Buffer.concat(chunks) })
		return { receiptId: `receipt-${calls.length}` }
	}
	return { calls, uploadStream: record, uploadImageStream: record }
}

async function uploadsFixture(t, billing) {
	const dir = await temporary(t)
	const service = uploadService()
	const bridge = {
		store: { dir }, billing, log: { warn() {} },
		ctx: { get: key => key === 'fileUploads' ? service : undefined },
		relayV2: { pairings: { paired: () => true } },
	}
	const uploads = new AttachmentUploads(bridge)
	t.after(() => uploads.close())
	return { uploads, service }
}

test('entitlement timestamps accept ISO-8601, milliseconds and Free null', () => {
	const iso = entitlementSnapshot({ plan: 'pro' })
	const parsed = readEntitlement(iso)
	assert.equal(parsed.usage.resetsAt, Date.parse(iso.usage.resetsAt))
	assert.equal(parsed.entitlementEndsAt, Date.parse(iso.entitlementEndsAt))
	const numeric = {
		...iso,
		entitlementEndsAt: Date.now() + 1_000,
		usage: { ...iso.usage, resetsAt: Date.now() + 2_000 },
	}
	const millis = readEntitlement(numeric)
	assert.equal(millis.entitlementEndsAt, numeric.entitlementEndsAt)
	assert.equal(millis.usage.resetsAt, numeric.usage.resetsAt)
	const free = entitlementSnapshot({ plan: 'free' })
	const freeRead = readEntitlement(free)
	assert.equal(freeRead.entitlementEndsAt, null)
	assert.equal(free.usage.limitBytes, 500_000_000)
})

test('prepareRoute registers a brand-new Free route from a one-time claim', async t => {
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot({ plan: 'free' }) })
	let state = {
		format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true }, targetOrigin: null,
		accountsByOrigin: {}, accessRoutes: {}, devices: {
			[PAIR]: { phoneKey: 'f'.repeat(64), allowRelay: true, authorityId: '3'.repeat(32), revision: 1,
				authorityState: 'unconfigured', selectedRoute: 'none' },
		}, pendingOps: [], receipts: [],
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
			const { route, account } = selectedRoute(access.verify(), PAIR)
			return route && account?.desktopToken
				? { origin: route.origin, routeId: route.routeId, desktopToken: account.desktopToken } : null
		},
	})
	const relay = { bridge: { store: { getDesktopId: () => 'desk_9f00' } }, access, http: billing.http, billing }
	const result = await prepareBillingRoute(relay, PAIR, {
		claimToken: server.state.claimToken, relayUrl: server.url, hostId: 'host_1',
	})
	assert.equal(result.routeId, server.state.routeId)
	assert.equal(result.mobileToken, server.state.mobileToken)
	assert.equal(result.relayUrl, server.url)
	assert.equal(result.entitlement.plan, 'free')
	assert.equal(result.entitlement.entitlementEndsAt, null)
	assert.equal(state.accountsByOrigin[server.url].desktopToken, server.state.desktopToken)
	assert.equal(state.accessRoutes[result.routeId].phoneToken, server.state.mobileToken)
	assert.equal(state.accessRoutes[result.routeId].remoteState, 'paused')
	assert.equal(state.devices[PAIR].selectedRoute.routeId, result.routeId)
	assert.equal(billing.connection(PAIR).routeId, result.routeId)
	// attach 只带 addendum 字段；首次 Free 不要求既有桌面 Bearer。
	const attach = server.state.calls.find(call => call.path === '/v3/billing/routes/attach')
	assert.deepEqual(attach.body, { claimToken: server.state.claimToken, hostId: 'host_1' })
	assert.equal(attach.auth, '')
})

test('reserve validates reservationId and releases exactly the server-granted bytes', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 100 })
	server.control.maxGrant = 5
	const reservation = await billing.reserve({ pairId: PAIR, direction: 'up', bytes: 10, kind: 'attachmentUpload' })
	assert.equal(reservation.limitBytes, 5, 'the client must follow grantedBytes, not the requested bytes')
	await assert.rejects(billing.charge({ pairId: PAIR, direction: 'up', bytes: 10 }), error => {
		assert.equal(error.code, 'narwal/business-quota-exhausted')
		return true
	})
	await billing.release({ pairId: PAIR, operationId: reservation.operationId })
	const reserve = server.state.calls.find(call => call.path === '/v3/billing/usage/reserve')
	assert.equal(reserve.body.opId.length, 32)
	assert.equal(reserve.body.kind, 'attachmentUpload')
	const settle = server.state.calls.find(call => call.path === '/v3/billing/usage/settle' &&
		call.body.reservationId === reservation.reservationId)
	assert.equal(settle.body.final, true)
})

test('a missing reservationId is a capability error, never a silent success', async () => {
	const billing = new RelayBilling({
		http: {
			billingReserve: async () => ({ ok: true, grantedBytes: 10 }),
		},
		credentials: () => ({ origin: 'http://127.0.0.1:1', desktopToken: DEVICE_TOKEN, routeId: PAIR }),
	})
	billing.bind(PAIR, entitlementSnapshot({ plan: 'plus', limitBytes: 100 }), { routeId: PAIR, connectionGen: 1 })
	await assert.rejects(billing.reserve({ pairId: PAIR, direction: 'up', bytes: 10 }), error => {
		assert.equal(error.code, 'narwal/billing-update-required')
		assert.equal(error.details.reason, 'reservation-receipt')
		return true
	})
})

test('409 quota/busy/revision/capability map to distinct structured errors', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 10 })
	server.control.reject.set('/v3/billing/usage/reserve', {
		status: 409,
		body: { ok: false, error: 'billing_quota_exhausted', code: 'narwal/business-quota-exhausted',
			details: { windowId: '2026-12', usedBytes: 9, limitBytes: 10, resetsAt: '2026-12-31T23:59:59Z',
				plan: 'plus', requiredPlan: 'pro' } },
	})
	await assert.rejects(billing.reserve({ pairId: PAIR, direction: 'up', bytes: 5 }), error => {
		assert.equal(error.code, 'narwal/business-quota-exhausted')
		assert.equal(error.details.usedBytes, 9)
		assert.equal(error.details.requiredPlan, 'pro')
		assert.equal(error.details.resetsAt, Date.parse('2026-12-31T23:59:59Z'))
		return true
	})
	server.control.reject.set('/v3/billing/usage/reserve', { status: 409,
		body: { ok: false, error: 'billing_reservation_busy', code: 'narwal/billing-unavailable', retryable: true,
			details: { resetsAt: '2026-12-31T23:59:59Z' } } })
	await assert.rejects(billing.reserve({ pairId: PAIR, direction: 'up', bytes: 5 }), error => {
		assert.equal(error.code, 'narwal/billing-unavailable')
		assert.equal(error.details.reason, 'reservation-busy')
		return true
	})
	server.control.reject.delete('/v3/billing/usage/reserve')
	server.control.revisionMismatch = 1
	const before = server.state.calls.length
	const reservation = await billing.reserve({ pairId: PAIR, direction: 'up', bytes: 5 })
	assert.ok(reservation.reservationId)
	assert.ok(server.state.calls.length > before, 'revision mismatch triggers an entitlement refresh')
	await billing.release({ pairId: PAIR, operationId: reservation.operationId })
	server.control.reject.set('/v3/billing/usage/reserve', { status: 404, body: { ok: false, error: 'not_found' } })
	await assert.rejects(billing.reserve({ pairId: PAIR, direction: 'up', bytes: 5 }), error => {
		assert.equal(error.code, 'narwal/billing-update-required')
		return true
	})
})

test('cross-path resume rebuilds or releases the meter for the current transport', async t => {
	const bytes = Buffer.from('0123456789abcdefghij')
	const first = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
	const fixture = await uploadsFixture(t, first.billing)
	const device = deviceFor('lan')
	const call = (action, extra = {}) => fixture.uploads.invoke(device, { action, sessionId: 's1', uploadId: 'u1', ...extra })
	await call('open', { name: 'resume.txt', size: bytes.length })
	await call('append', { offset: 0, data: bytes.subarray(0, 5) })
	device.transport = 'relay'
	await call('open', { name: 'resume.txt', size: bytes.length })
	await call('append', { offset: 5, data: bytes.subarray(5) })
	await call('finish')
	assert.equal(first.billing.usage(PAIR).usedBytes, bytes.length - 5, 'only the Relay portion may be metered')

	const second = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
	const relayFixture = await uploadsFixture(t, second.billing)
	const direct = deviceFor('relay')
	const relayCall = (action, extra = {}) => relayFixture.uploads.invoke(direct, { action, sessionId: 's1', uploadId: 'u1', ...extra })
	await relayCall('open', { name: 'resume.txt', size: bytes.length })
	await relayCall('append', { offset: 0, data: bytes.subarray(0, 5) })
	assert.equal(second.billing.usage(PAIR).usedBytes, 5)
	direct.transport = 'tailscale'
	await relayCall('open', { name: 'resume.txt', size: bytes.length })
	await relayCall('append', { offset: 5, data: bytes.subarray(5) })
	await relayCall('finish')
	assert.equal(second.billing.usage(PAIR).usedBytes, 5, 'relay-to-direct resume stops the meter after the sent bytes')
})

test('concurrent appends are serialized behind the reservation gate', async t => {
	const bytes = Buffer.from('abcdefghijklmnopqrstuvwxyz')
	const { billing } = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
	const fixture = await uploadsFixture(t, billing)
	const device = deviceFor('relay')
	const call = (action, extra = {}) => fixture.uploads.invoke(device, { action, sessionId: 's1', uploadId: 'u1', ...extra })
	await call('open', { name: 'parallel.bin', size: bytes.length })
	await Promise.all([
		call('append', { offset: 0, data: bytes.subarray(0, 10) }),
		call('append', { offset: 10, data: bytes.subarray(10, 20) }),
		call('append', { offset: 20, data: bytes.subarray(20) }),
	])
	await call('finish')
	assert.equal(billing.usage(PAIR).usedBytes, bytes.length)
	assert.equal(fixture.service.calls[0].bytes.length, bytes.length)
})

test('prompt detection follows the real content structure without hurting plain text', () => {
	const bridge = { billing: { reserve() {}, assertBusiness() {} } }
	const relay = deviceFor('relay')
	const bypass = (args, ns = 'session', method = 'prompt') => relayBusinessBypass(bridge, relay, ns, method, args)
	const text = 'see https://example.com/a?b=1 and data:image/png;base64,' + 'A'.repeat(8_192)
	assert.equal(bypass({ request: { content: [{ type: 'text', text }] } }), null)
	assert.equal(bypass({ request: { content: [{ type: 'file', receiptId: 'receipt-1' }] } }), null)
	assert.equal(bypass({ request: { attachments: [{ attachmentId: 'sha256:' + 'a'.repeat(64) }] } }), null)
	const shortInline = { request: { content: [{ type: 'image', mediaType: 'image/jpeg', data: 'AAAA', name: 'a.jpg' }] } }
	assert.equal(bypass(shortInline)?.details.reason, 'inline-file-data')
	const nested = { request: { content: [{ type: 'text', text: 'hi' }], attachments: [{ data: 'AAAA' }] } }
	assert.equal(bypass(nested)?.details.reason, 'inline-file-data')
	assert.equal(bypass({ request: { content: [] } }, 'session', 'prompt'), null)
	assert.equal(bypass({ request: { content: [] } }, 'fileUploads', 'upload')?.details.reason, 'metered-upload-required')
})

test('at quota, a real session.prompt text send and an Agent answer still succeed', async t => {
	const { billing } = await billingHarness(t, { plan: 'plus', limitBytes: 0 })
	const sent = []
	const invoked = []
	const bridge = {
		stopping: false, devices: new Map(), billing, deps: {
			invoke: async request => { invoked.push(request); return { ok: true } },
		},
		send: (_device, frame) => sent.push(frame),
	}
	const device = deviceFor('relay')
	device.userQuestions = { answer: async () => true }
	handleDeviceFrame(bridge, device, {
		id: 'i1', ns: 'session', method: 'prompt',
		args: { request: { requestId: 'r1', sessionId: 's1', mode: 'queue', content: [{ type: 'text', text: 'still works' }] } },
	})
	handleDeviceFrame(bridge, device, { id: 'i2', ns: 'narwal', method: 'answerUserQuestion',
		args: { eventId: 'e1', answer: { answers: [] } } })
	await new Promise(resolve => setTimeout(resolve, 20))
	assert.equal(sent.find(frame => frame.id === 'i1')?.ok, true)
	assert.equal(sent.find(frame => frame.id === 'i2')?.ok, true)
	assert.equal(invoked.length, 1)
	assert.equal(billing.usage(PAIR).usedBytes, 0)
})

test('the legacy session.attachment original is gated and metered on Relay only', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 10 })
	const data = Buffer.from('orig')
	let invoked = 0
	const sent = []
	const bridge = {
		stopping: false, devices: new Map(), billing, deps: {
			invoke: async () => { invoked += 1; return { data: data.toString('base64') } },
		},
		send: (_device, frame) => sent.push(frame),
	}
	const device = deviceFor('relay')
	const wait = async id => {
		const deadline = Date.now() + 2_000
		while (Date.now() < deadline) {
			const frame = sent.find(item => item.id === id)
			if (frame) return frame
			await new Promise(resolve => setTimeout(resolve, 2))
		}
		return undefined
	}
	handleDeviceFrame(bridge, device, {
		id: 'i1', ns: 'session', method: 'attachment',
		args: { request: { sessionId: 's1', attachmentId: `sha256:${'a'.repeat(64)}` } },
	})
	const first = await wait('i1')
	assert.equal(first?.ok, true, JSON.stringify(first?.error))
	assert.equal(invoked, 1)
	assert.equal(billing.usage(PAIR).usedBytes, data.length)

	server.control.setSnapshot(entitlementSnapshot({ plan: 'plus', revision: 2, limitBytes: 0 }))
	await billing.sync(PAIR)
	handleDeviceFrame(bridge, device, {
		id: 'i2', ns: 'session', method: 'attachment',
		args: { request: { sessionId: 's1', attachmentId: `sha256:${'a'.repeat(64)}` } },
	})
	const second = await wait('i2')
	assert.equal(second?.ok, false)
	assert.equal(second?.error.code, 'narwal/business-quota-exhausted')
	assert.equal(invoked, 1, 'the exhausted gate must run before the host reads the original')
})

test('prepareRoute works on a never-published profile with no old invite', async t => {
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot({ plan: 'free' }) })
	const { emptyAccessState } = await import('../relay-access-schema.js')
	let state = null
	const access = {
		verify: () => state,
		load: () => state,
		async update(_read, mutate) {
			const result = mutate(structuredClone(state ?? emptyAccessState()))
			state = result?.state ?? result
			return state
		},
	}
	const billing = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000 }),
		credentials: () => {
			const { route, account } = selectedRoute(access.verify() ?? emptyAccessState(), PAIR)
			return route && account?.desktopToken
				? { origin: route.origin, routeId: route.routeId, desktopToken: account.desktopToken } : null
		},
	})
	const relay = { bridge: { store: { getDesktopId: () => 'desk_first' } }, access, http: billing.http, billing }
	const result = await prepareBillingRoute(relay, PAIR, {
		claimToken: server.state.claimToken, relayUrl: server.url, hostId: 'host_first',
	})
	assert.equal(result.routeId, server.state.routeId)
	assert.equal(result.entitlement.plan, 'free')
	assert.equal(state.accountsByOrigin[server.url].ownerId, 'user_1')
	assert.equal(state.accessRoutes[result.routeId].remoteState, 'paused')
})

test('Free NONE receipt persists paused route and renewal extends persisted route expiresAt for dialer', async t => {
	const t0 = 1_700_000_000_000
	const tInitialEnd = t0 + 86_400_000
	const tRenewedEnd = t0 + 31 * 86_400_000
	const freeSnap = entitlementSnapshot({ plan: 'free', revision: 1, now: t0 })
	assert.equal(freeSnap.subscriptionState, 'NONE')
	assert.equal(readEntitlement(freeSnap).subscriptionState, 'NONE')

	const server = await startBillingRelay(t, { snapshot: freeSnap })
	const { emptyAccessState } = await import('../relay-access-schema.js')
	let state = {
		...emptyAccessState(),
		policy: { enabled: true, defaultAllowRelay: true },
		devices: {
			[PAIR]: { phoneKey: 'f'.repeat(64), allowRelay: true, authorityId: '3'.repeat(32), revision: 1,
				authorityState: 'unconfigured', selectedRoute: 'none' },
		},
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
	let dialStarts = 0
	let dialStops = 0
	const relay = {
		bridge: { store: { getDesktopId: () => 'desk_none_upgrade' } },
		access,
		http: new RelayAccessHttp({ timeoutMs: 2_000 }),
		pairings: { paired: id => (id === PAIR ? { id: PAIR, phoneKey: 'f'.repeat(64) } : null) },
		dialer: { stop: () => { dialStops += 1 } },
		startDialer: () => { dialStarts += 1 },
	}
	relay.billing = createRelayBilling(relay)

	// 1. Fresh Free NONE attach succeeds and saves paused route
	const attached = await prepareBillingRoute(relay, PAIR, {
		claimToken: server.state.claimToken, relayUrl: server.url, hostId: 'host_none',
	})
	assert.equal(attached.entitlement.subscriptionState, 'NONE')
	assert.equal(state.accessRoutes[attached.routeId].remoteState, 'paused')

	// 2. First Plus purchase activates route with tInitialEnd
	server.control.setSnapshot({
		...entitlementSnapshot({ plan: 'plus', revision: 2, now: t0 }),
		entitlementEndsAt: new Date(tInitialEnd).toISOString().replace(/\.\d{3}Z$/, 'Z'),
	})
	await relay.billing.sync(PAIR)
	await new Promise(resolve => setTimeout(resolve, 25))
	assert.equal(state.accessRoutes[attached.routeId].remoteState, 'active')
	assert.equal(state.accessRoutes[attached.routeId].expiresAt, tInitialEnd)
	assert.ok(dialStarts >= 1)

	// 3. Monthly renewal extends expiresAt past old deadline
	server.control.setSnapshot({
		...entitlementSnapshot({ plan: 'plus', revision: 3, now: t0 }),
		entitlementEndsAt: new Date(tRenewedEnd).toISOString().replace(/\.\d{3}Z$/, 'Z'),
	})
	await relay.billing.sync(PAIR)
	await new Promise(resolve => setTimeout(resolve, 25))
	assert.equal(state.accessRoutes[attached.routeId].remoteState, 'active')
	assert.equal(state.accessRoutes[attached.routeId].expiresAt, tRenewedEnd)

	// 4. Genuine expiration pauses route and stops dialer
	server.control.setSnapshot({
		...entitlementSnapshot({ plan: 'free', revision: 4, now: tRenewedEnd }),
		subscriptionState: 'EXPIRED',
	})
	await relay.billing.sync(PAIR)
	await new Promise(resolve => setTimeout(resolve, 25))
	assert.equal(state.accessRoutes[attached.routeId].remoteState, 'paused')
	assert.ok(dialStops >= 1)
})

test('rapid terminal burst over Relay coalesces chunks and respects socket backpressure without terminating', async t => {
	const { billing } = await billingHarness(t, { plan: 'plus', limitBytes: 5_000_000 })
	const sent = []
	let terminated = false
	const fakeSocket = {
		outboundBytes: 1_200_000,
		outgoing: [{ body: Buffer.alloc(10) }],
		terminate() { terminated = true },
	}
	const bridge = {
		stopping: false, billing, devices: new Map(),
		send(_device, frame) { sent.push(frame) },
	}
	const device = { ...deviceFor('relay'), socket: fakeSocket }
	for (let i = 1; i <= 120; i += 1) {
		deliverTerminalOutputOverRelay(bridge, device, {
			terminalId: 't1', seq: i, data: `line-${i}\n`, state: 'running', exitCode: null, cols: 80, rows: 24,
		}, Buffer.byteLength(`line-${i}\n`, 'utf8'))
	}
	// Backpressure active: zero premature socket writes or termination
	await new Promise(resolve => setTimeout(resolve, 40))
	assert.equal(terminated, false)
	assert.equal(sent.length, 0)

	// Drain backpressure: coalesced chunks flush cleanly with final seq=120
	fakeSocket.outboundBytes = 0
	fakeSocket.outgoing = []
	const deadline = Date.now() + 2_000
	while (Date.now() < deadline && !(sent.some(f => f.payload?.seq === 120))) {
		await new Promise(resolve => setTimeout(resolve, 15))
	}
	assert.equal(terminated, false)
	assert.ok(sent.length >= 1 && sent.length < 120, `expected coalesced frames, got ${sent.length}`)
	const combined = sent.map(f => f.payload.data).join('')
	assert.ok(combined.includes('line-1\n') && combined.includes('line-120\n'))
	assert.equal(sent.at(-1).payload.seq, 120)
})
