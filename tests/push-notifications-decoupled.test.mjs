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
