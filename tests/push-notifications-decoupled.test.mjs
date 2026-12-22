import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { sendLegacyNotice } from '../notification-content.js'
import { createPushNotifications, listenForPushRequests } from '../push-notifications.js'

test('sendLegacyNotice sends narwal/notification to all connected peers regardless of active state', () => {
	const sent = []
	const relaySocket = {}
	const devices = new Map([
		['d1', { active: true, peer: {}, disposed: false, socket: {} }],
		['d2', { active: false, peer: {}, disposed: false, socket: {} }],
		['d3', { active: false, peer: null, disposed: false, socket: {} }],
		['d4', { active: true, peer: {}, disposed: true, socket: {} }],
		['d5', { active: true, peer: {}, disposed: false, socket: relaySocket }],
	])
	sendLegacyNotice({
		devices,
		relay: { socket: relaySocket },
		send(device, frame) { sent.push([device, frame]) },
	}, { kind: 'task-complete', sessionId: 's1', eventId: '10' })

	assert.equal(sent.length, 2)
	assert.equal(sent[0][0], devices.get('d1'))
	assert.equal(sent[1][0], devices.get('d2'))
	assert.equal(sent[0][1].event, 'narwal/notification')
	assert.equal(sent[0][1].payload.sessionId, 's1')
})

test('createPushNotifications initializes without env vars and publishes via mobile-owned sink', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-push-decoupled-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))

	let replyStatus = 202
	const deliveries = []
	const server = createServer(async (req, res) => {
		let body = ''
		for await (const chunk of req) body += chunk
		deliveries.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
		res.statusCode = replyStatus
		res.end()
	})
	await once(server.listen(0, '127.0.0.1'), 'listening')
	t.after(() => server.close())
	const { port } = server.address()

	const push = createPushNotifications({
		ctx: { get: () => null },
		store: { dir },
		log: { warn() {} },
		relayV2: { pairings: { paired: id => id === 'pair-1', list: () => [{ id: 'pair-1', phoneKey: 'k' }] } },
	})
	assert.ok(push)
	t.after(() => push.close())

	const device = { tokenId: 'pair-1', transport: 'lan', peer: {}, active: true }
	const sink = {
		url: `http://127.0.0.1:${port}`,
		binding: 'a'.repeat(32),
		token: 'b'.repeat(64),
		seal: 'c'.repeat(64),
		previewKey: 'd'.repeat(64),
	}
	assert.equal(push.handle(device, 'pushPresence', { foreground: true }), false)
	assert.equal(push.handle(device, 'setPushSink', { sink }), true)

	await push.deliver('pair-1', { kind: 'task-complete', sessionId: 's1', eventId: '1', sessionTitle: 'Chat' })
	assert.equal(deliveries.length, 1)
	assert.equal(deliveries[0].url, `/v1/bindings/${'a'.repeat(32)}/deliveries`)
	assert.equal(deliveries[0].auth, `Bearer ${'b'.repeat(64)}`)
	assert.ok(deliveries[0].body.preview)

	// 409 (mobile muted) must NOT delete sink; 410 (binding revoked) drops sink.
	replyStatus = 409
	await push.deliver('pair-1', { kind: 'task-complete', sessionId: 's1', eventId: '2' })
	assert.equal(push.sinks.has('pair-1'), true)

	replyStatus = 410
	await push.deliver('pair-1', { kind: 'task-complete', sessionId: 's1', eventId: '3' })
	assert.equal(push.sinks.has('pair-1'), false)

	// Rejected non-localhost external URL
	assert.equal(push.handle(device, 'setPushSink', {
		sink: { ...sink, url: 'https://evil.example.com' },
	}), false)
})

test('listenForPushRequests forwards both ws notification and cloud sink publish', () => {
	const sent = []
	const published = []
	const listeners = new Map()
	const bridge = {
		stopping: false,
		ctx: { get: () => null },
		devices: new Map([['d1', { active: true, peer: {}, disposed: false, socket: {} }]]),
		send(device, frame) { sent.push(frame) },
		push: { publish(payload) { published.push(payload) } },
	}
	listenForPushRequests(bridge, (event, fn) => listeners.set(event, fn))
	let nextCalled = false
	listeners.get('approval/request')({ agent: { session: { id: 'sess-1' } } }, () => { nextCalled = true })
	assert.equal(nextCalled, true)
	assert.equal(sent.length, 1)
	assert.equal(sent[0].event, 'narwal/notification')
	assert.equal(sent[0].payload.kind, 'tool-approval')
	assert.equal(published.length, 1)
	assert.equal(published[0].kind, 'tool-approval')
})

test('push.deliver sends watchAlert only when previewKey is enabled and falls back on 422/413', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-push-watch-alert-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))

	let handler = () => ({ status: 202 })
	const deliveries = []
	const server = createServer(async (req, res) => {
		let body = ''
		for await (const chunk of req) body += chunk
		const parsed = JSON.parse(body)
		deliveries.push(parsed)
		const result = handler(parsed, deliveries.length)
		if (typeof result === 'number') {
			res.statusCode = result
		} else {
			res.statusCode = result.status
			if (result.watchPush) res.setHeader('x-narwal-watch-push', result.watchPush)
		}
		res.end()
	})
	await once(server.listen(0, '127.0.0.1'), 'listening')
	t.after(() => server.close())
	const { port } = server.address()

	const push = createPushNotifications({
		ctx: { get: () => null },
		store: { dir },
		log: { warn() {} },
		relayV2: { pairings: { paired: id => id === 'pair-1', list: () => [{ id: 'pair-1', phoneKey: 'k' }] } },
	})
	t.after(() => push.close())

	const device = { tokenId: 'pair-1', transport: 'lan', peer: {}, active: true }
	const sinkWithPreview = {
		url: `http://127.0.0.1:${port}`,
		binding: 'a'.repeat(32),
		token: 'b'.repeat(64),
		seal: 'c'.repeat(64),
		previewKey: 'd'.repeat(64),
		watchEnabled: true,
	}
	assert.equal(push.handle(device, 'setPushSink', { sink: sinkWithPreview }), true)

	// Normal session: title + subtitle + body
	await push.deliver('pair-1', {
		kind: 'task-complete',
		sessionId: 's1',
		eventId: 'e1',
		workspaceTitle: 'Narwal Repo',
		sessionTitle: 'Fix Watch Push',
		preview: 'All tests passed.',
	})
	assert.deepEqual(deliveries[0].watchAlert, {
		title: 'Fix Watch Push',
		subtitle: 'Narwal Repo',
		body: 'All tests passed.',
	})

	// Maid session: senderName as title, no subtitle, summary as body
	await push.deliver('pair-1', {
		kind: 'task-complete',
		sessionId: 's-maid',
		eventId: 'e2',
		isMaid: true,
		senderName: 'Orica',
		workspaceTitle: 'Should Not Appear',
		preview: 'Task finished.',
	})
	assert.deepEqual(deliveries[1].watchAlert, {
		title: 'Orica',
		body: 'Task finished.',
	})

	// 422, 413, and 400 fallbacks strip watchAlert while keeping encrypted preview
	for (const rejectCode of [422, 413, 400]) {
		const before = deliveries.length
		handler = parsed => (parsed.watchAlert ? rejectCode : 202)
		await push.deliver('pair-1', {
			kind: 'task-complete',
			sessionId: 's1',
			eventId: `fb-${rejectCode}`,
			sessionTitle: 'Fallback',
			preview: 'Body',
		})
		assert.equal(deliveries.length, before + 2)
		assert.ok(deliveries[before].watchAlert)
		assert.equal(deliveries[before + 1].watchAlert, undefined)
		assert.ok(deliveries[before + 1].preview)
	}

	// Cascading 413 on both watchAlert and preview falls back to envelope-only delivery
	{
		const before = deliveries.length
		handler = parsed => (parsed.watchAlert || parsed.preview ? 413 : 202)
		await push.deliver('pair-1', {
			kind: 'task-complete',
			sessionId: 's1',
			eventId: 'fb-cascade-413',
			sessionTitle: 'Fallback',
			preview: 'Body',
		})
		assert.equal(deliveries.length, before + 3)
		assert.ok(deliveries[before].watchAlert)
		assert.equal(deliveries[before + 1].watchAlert, undefined)
		assert.ok(deliveries[before + 1].preview)
		assert.equal(deliveries[before + 2].preview, undefined)
	}

	// Phone-only / Android binding (previewKey enabled, watchEnabled omitted): encrypted preview only, NO watchAlert
	handler = () => 202
	const sinkPhoneOnly = {
		url: `http://127.0.0.1:${port}`,
		binding: 'a'.repeat(32),
		token: 'b'.repeat(64),
		seal: 'c'.repeat(64),
		previewKey: 'd'.repeat(64),
	}
	assert.equal(push.handle(device, 'setPushSink', { sink: sinkPhoneOnly }), true)
	const beforePhoneOnly = deliveries.length
	await push.deliver('pair-1', {
		kind: 'task-complete',
		sessionId: 's1',
		eventId: 'phone-only',
		workspaceTitle: 'Private WS',
		sessionTitle: 'Private Title',
		preview: 'Private Body',
	})
	assert.equal(deliveries.length, beforePhoneOnly + 1)
	assert.ok(deliveries[beforePhoneOnly].preview)
	assert.equal(deliveries[beforePhoneOnly].watchAlert, undefined)

	// Without previewKey: omit both preview and watchAlert
	handler = () => 202
	const sinkNoPreview = {
		url: `http://127.0.0.1:${port}`,
		binding: 'a'.repeat(32),
		token: 'b'.repeat(64),
		seal: 'c'.repeat(64),
		watchEnabled: true,
	}
	assert.equal(push.handle(device, 'setPushSink', { sink: sinkNoPreview }), true)
	const beforeNoPreview = deliveries.length
	await push.deliver('pair-1', {
		kind: 'task-complete',
		sessionId: 's1',
		eventId: 'no-preview',
		workspaceTitle: 'Secret WS',
		sessionTitle: 'Secret Title',
		preview: 'Secret Body',
	})
	assert.equal(deliveries.length, beforeNoPreview + 1)
	assert.equal(deliveries[beforeNoPreview].preview, undefined)
	assert.equal(deliveries[beforeNoPreview].watchAlert, undefined)

	// Self-healing: when gateway reports x-narwal-watch-push: unregistered (on 202 or 409),
	// desktop clears watchEnabled from persisted sink and omits watchAlert on subsequent deliveries.
	for (const code of [202, 409]) {
		assert.equal(push.handle(device, 'setPushSink', { sink: sinkWithPreview }), true)
		assert.equal(push.sinks.get('pair-1').watchEnabled, true)
		const before = deliveries.length
		handler = () => ({ status: code, watchPush: 'unregistered' })
		await push.deliver('pair-1', {
			kind: 'task-complete',
			sessionId: 's1',
			eventId: `unreg-1-${code}`,
			sessionTitle: 'First After Mute',
			preview: 'Body 1',
		})
		assert.equal(push.sinks.get('pair-1').watchEnabled, undefined)
		assert.ok(deliveries[before].watchAlert)

		handler = () => ({ status: 202 })
		await push.deliver('pair-1', {
			kind: 'task-complete',
			sessionId: 's1',
			eventId: `unreg-2-${code}`,
			sessionTitle: 'Second After Mute',
			preview: 'Body 2',
		})
		assert.equal(deliveries.length, before + 2)
		assert.ok(deliveries[before + 1].preview)
		assert.equal(deliveries[before + 1].watchAlert, undefined)
	}
})

test('push.deliver suppresses Watch fan-out when phone is foreground and skips delivery for focused session', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-push-presence-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))

	let handler = () => 202
	const deliveries = []
	const server = createServer(async (req, res) => {
		let body = ''
		for await (const chunk of req) body += chunk
		const parsed = JSON.parse(body)
		deliveries.push(parsed)
		res.statusCode = handler(parsed)
		res.end()
	})
	await once(server.listen(0, '127.0.0.1'), 'listening')
	t.after(() => server.close())
	const { port } = server.address()

	let presence = { foreground: false, focusedSessionId: null }
	const push = createPushNotifications({
		ctx: { get: () => null },
		store: { dir },
		log: { warn() {} },
		relayV2: { pairings: { paired: id => id === 'pair-1', list: () => [{ id: 'pair-1', phoneKey: 'k' }] } },
		phonePushPresence: () => presence,
	})
	t.after(() => push.close())

	const device = { tokenId: 'pair-1', transport: 'lan', peer: {}, active: true }
	const sink = {
		url: `http://127.0.0.1:${port}`,
		binding: 'a'.repeat(32),
		token: 'b'.repeat(64),
		seal: 'c'.repeat(64),
		previewKey: 'd'.repeat(64),
		watchEnabled: true,
	}
	assert.equal(push.handle(device, 'setPushSink', { sink }), true)

	// 1. Phone foreground viewing the exact same session -> skip delivery completely (0 HTTP calls).
	presence = { foreground: true, focusedSessionId: 's-focused' }
	await push.deliver('pair-1', {
		kind: 'task-complete',
		sessionId: 's-focused',
		eventId: 'e-focused',
		sessionTitle: 'Reading Now',
		preview: 'Already read',
	})
	assert.equal(deliveries.length, 0)

	// 2. Phone foreground viewing a different session -> send watchSuppressed: true, omit watchAlert, keep preview.
	presence = { foreground: true, focusedSessionId: 'other-session' }
	await push.deliver('pair-1', {
		kind: 'task-complete',
		sessionId: 's-other',
		eventId: 'e-fg-other',
		sessionTitle: 'Other Chat',
		preview: 'Done',
	})
	assert.equal(deliveries.length, 1)
	assert.equal(deliveries[0].watchSuppressed, true)
	assert.equal(deliveries[0].watchAlert, undefined)
	assert.ok(deliveries[0].preview)

	// 3. Phone background / locked / stale -> omit watchSuppressed and include watchAlert.
	presence = { foreground: false, focusedSessionId: null }
	await push.deliver('pair-1', {
		kind: 'task-complete',
		sessionId: 's-other',
		eventId: 'e-bg',
		sessionTitle: 'Background Chat',
		preview: 'Done while locked',
	})
	assert.equal(deliveries.length, 2)
	assert.equal(deliveries[1].watchSuppressed, undefined)
	assert.deepEqual(deliveries[1].watchAlert, {
		title: 'Background Chat',
		body: 'Done while locked',
	})

	// 4. Older gateway rejecting watchSuppressed with 422/400 falls back to baseData.
	presence = { foreground: true, focusedSessionId: null }
	for (const rejectCode of [422, 400]) {
		const before = deliveries.length
		handler = parsed => (parsed.watchSuppressed ? rejectCode : 202)
		await push.deliver('pair-1', {
			kind: 'task-complete',
			sessionId: 's-fallback',
			eventId: `e-fb-${rejectCode}`,
			sessionTitle: 'Fallback',
			preview: 'Body',
		})
		assert.equal(deliveries.length, before + 2)
		assert.equal(deliveries[before].watchSuppressed, true)
		assert.equal(deliveries[before + 1].watchSuppressed, undefined)
		assert.equal(deliveries[before + 1].watchAlert, undefined)
		assert.ok(deliveries[before + 1].preview)
	}
})
