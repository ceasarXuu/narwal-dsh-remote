import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { WebSocket, WebSocketServer } from 'ws'

import { handleDeviceFrame } from '../bridge-rpc.js'
import { RelayAccessController } from '../relay-access-controller.js'
import { RelayAccessStore } from '../relay-access-store.js'
import { emptyAccessState } from '../relay-access-schema.js'
import { RelayPairingStore } from '../relay-pairing-store.js'
import {
	WatchCompanionManager,
	watchAccessDigestHex,
	watchCompanionPrologue,
} from '../watch-companion.js'

const CANDIDATE_NOISE_DIRS = [
	process.env.NARWAL_NOISE_DIR,
	resolve(import.meta.dirname, '../../Narwal/packages/relay-crypto/dist/node'),
].filter(Boolean)

const NOISE_DIR = CANDIDATE_NOISE_DIRS.find(dir => existsSync(join(dir, 'node.mjs'))) ?? null

async function loadNoise() {
	if (!NOISE_DIR) return null
	const { loadNodeNoise } = await import(pathToFileURL(join(NOISE_DIR, 'node.mjs')).href)
	return loadNodeNoise()
}

function expectedDigest(role, secretHex) {
	return createHash('sha256')
		.update(`narwal-relay/access/v1/${role}\0`, 'utf8')
		.update(Buffer.from(secretHex, 'hex'))
		.digest('hex')
}

async function createMockRelayServer(t) {
	const wsUpgrades = []
	const wss = new WebSocketServer({ noServer: true })
	const socketsByRoute = new Map()
	const server = createServer((_req, res) => {
		res.writeHead(404).end()
	})
	server.on('upgrade', (req, socket, head) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		if (url.pathname !== '/v3/ws/host') {
			socket.destroy()
			return
		}
		const routeId = req.headers['x-narwal-route-id']
		wsUpgrades.push({
			path: url.pathname,
			authorization: req.headers.authorization,
			routeId,
			hasResume: Object.hasOwn(req.headers, 'x-narwal-relay-resume'),
		})
		wss.handleUpgrade(req, socket, head, ws => {
			socketsByRoute.set(routeId, ws)
			ws.on('close', () => {
				if (socketsByRoute.get(routeId) === ws) socketsByRoute.delete(routeId)
			})
		})
	})
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const origin = `http://127.0.0.1:${server.address().port}`
	t.after(async () => {
		for (const ws of wss.clients) ws.terminate()
		await new Promise(done => wss.close(() => done()))
		await new Promise(done => server.close(() => done()))
	})
	return {
		origin,
		wsUpgrades,
		waitForSocket(routeId, timeoutMs = 3_000) {
			const existing = socketsByRoute.get(routeId)
			if (existing && existing.readyState === 1) return Promise.resolve(existing)
			return new Promise((resolvePromise, rejectPromise) => {
				const started = Date.now()
				const timer = setInterval(() => {
					const ws = socketsByRoute.get(routeId)
					if (ws && ws.readyState === 1) {
						clearInterval(timer)
						resolvePromise(ws)
					} else if (Date.now() - started > timeoutMs) {
						clearInterval(timer)
						rejectPromise(new Error(`Timed out waiting for WS route ${routeId}`))
					}
				}, 15)
			})
		},
		waitForClose(ws, timeoutMs = 3_000) {
			if (ws.readyState === 3) return Promise.resolve()
			return new Promise((resolvePromise, rejectPromise) => {
				const timer = setTimeout(() => rejectPromise(new Error('Timed out waiting for WS close')), timeoutMs)
				ws.once('close', () => {
					clearTimeout(timer)
					resolvePromise()
				})
			})
		},
	}
}

async function createFixture(t, noise, { scopesDefault } = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-watch-companion-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const relay = await createMockRelayServer(t)

	const pairings = new RelayPairingStore(dir, noise, { format: 3 })
	const pending = pairings.create('Watch Test Phone')
	const phoneKeypair = noise.generateKeypair()
	const record = pairings.claim(pending, phoneKeypair.publicKey).record
	const pairId = record.id

	const parentRouteId = 'a'.repeat(32)
	const desktopToken = 'd'.repeat(64)
	const expiresAt = Date.now() + 60 * 60 * 1000
	const accessState = {
		...emptyAccessState(),
		policy: { enabled: true, defaultAllowRelay: true, explicit: true },
		targetOrigin: relay.origin,
		accountsByOrigin: {
			[relay.origin]: {
				ownerId: 'owner-1',
				relayDesktopId: 'desktop-1',
				desktopToken,
				accountEpoch: 1,
				desktopEpoch: 1,
				verificationState: 'verified',
			},
		},
		accessRoutes: {
			[parentRouteId]: {
				routeId: parentRouteId,
				origin: relay.origin,
				ownerId: 'owner-1',
				relayDesktopId: 'desktop-1',
				pairId,
				routeEpoch: 1,
				remoteState: 'active',
				expiresAt,
			},
		},
		devices: {
			[pairId]: {
				phoneKey: phoneKeypair.publicKey,
				allowRelay: true,
				authorityState: 'granted',
				revision: 1,
				selectedRoute: { kind: 'access', origin: relay.origin, routeId: parentRouteId },
			},
		},
	}

	const httpCalls = []
	const fetchImpl = async (url, init = {}) => {
		const parsed = new URL(url)
		const body = init.body ? JSON.parse(init.body) : undefined
		httpCalls.push({
			method: init.method ?? 'GET',
			path: parsed.pathname,
			authorization: init.headers?.authorization,
			redirect: init.redirect,
			body,
		})
		if (init.method === 'PUT') {
			return new Response(JSON.stringify({
				data: {
					companionRouteId: body.companionRouteId,
					parentRouteId,
					companionEpoch: 1,
					scopes: body.scopes,
					state: 'active',
				},
			}), { status: 200, headers: { 'content-type': 'application/json' } })
		}
		if (init.method === 'DELETE') {
			return new Response(JSON.stringify({
				data: { parentRouteId, state: 'revoked' },
			}), { status: 200, headers: { 'content-type': 'application/json' } })
		}
		return new Response('{}', { status: 404 })
	}

	const invocations = []
	const sessions = Array.from({ length: 15 }, (_, idx) => ({
		sessionId: `sess-${idx + 1}`,
		updatedAt: 1_000 + idx * 10,
		running: idx === 14,
		blank: idx === 13,
		cwd: '/tmp/project',
		projections: { values: { title: `Session ${idx + 1}` } },
	}))
	const bridge = {
		store: { dir },
		log: { info() {}, warn() {} },
		stopping: false,
		hostIncompatible: false,
		devices: new Map(),
		deps: {
			WS: WebSocket,
			createPeer: () => ({ dispose() {} }),
			invoke: async req => {
				invocations.push(req)
				if (req.namespace === 'session' && req.method === 'list') {
					return { items: sessions }
				}
				if (req.namespace === 'session' && req.method === 'page') {
					return {
						records: [
							{
								type: 'event',
								event: {
									type: 'user/message',
									seq: 1,
									time: 1001,
									data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Status check?' }] },
								},
							},
							{
								type: 'event',
								event: {
									type: 'assistant/message',
									seq: 2,
									time: 1002,
									data: {
										turn: 1,
										step: 1,
										message: { id: 'a1', source: { provider: 'test', model: 'm1' }, content: [{ type: 'text', text: 'All green.' }] },
									},
								},
							},
							{
								type: 'event',
								event: {
									type: 'user/message',
									seq: 3,
									time: 1003,
									data: { source: { kind: 'system' }, content: [{ type: 'text', text: 'Hidden internal' }] },
								},
							},
						],
						hasMore: false,
					}
				}
				if (req.namespace === 'session' && req.method === 'prompt') {
					return { ok: true }
				}
				if (req.namespace === 'userQuestions' && req.method === 'answer') {
					return true
				}
				throw new Error(`unexpected rpc ${req.namespace}/${req.method}`)
			},
		},
		getWatchPendingQuestions: () => ([
			{ sessionId: 'sess-15', questionId: 'q-1', prompt: 'Deploy now?', createdAt: 2000 },
		]),
	}

	const relayV2 = {
		noise,
		pairings,
		access: { verify: () => accessState },
		closed: false,
	}
	bridge.relayV2 = relayV2

	const manager = new WatchCompanionManager(bridge, {
		relayV2,
		noise,
		fetch: fetchImpl,
		allowLoopbackPlaintext: true,
		...(scopesDefault ? { scopesDefault } : {}),
	})
	bridge.watchCompanion = manager
	t.after(() => manager.stopAll())

	return {
		dir,
		relay,
		pairings,
		pairId,
		parentRouteId,
		desktopToken,
		accessState,
		httpCalls,
		invocations,
		bridge,
		manager,
	}
}

async function watchHandshake(noise, ws, entry) {
	const session = noise.createSession({
		pattern: 'session',
		initiator: true,
		privateKey: entry.watchPrivateKey,
		remotePublicKey: entry.desktopPublicKey,
		prologue: entry.prologue,
	})
	const msg1 = Buffer.from(noise.handshakeWrite(session), 'base64')
	assert.equal(msg1.length, 48)
	const msg2Promise = new Promise((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error('Handshake msg2 timeout')), 3_000)
		ws.once('message', data => {
			clearTimeout(timer)
			resolvePromise(Buffer.from(data))
		})
	})
	ws.send(msg1, { binary: true })
	const msg2 = await msg2Promise
	assert.equal(msg2.length, 48)
	noise.handshakeRead(session, msg2.toString('base64'))
	assert.equal(noise.isHandshakeFinished(session), true)
	return session
}

async function watchRpc(noise, ws, session, payload) {
	const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
	const ciphertext = Buffer.from(noise.encrypt(session, plaintext.toString('base64')), 'base64')
	const replyPromise = new Promise((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error(`Watch RPC timeout for ${payload.action ?? payload.method}`)), 3_000)
		ws.once('message', data => {
			clearTimeout(timer)
			resolvePromise(Buffer.from(data))
		})
	})
	ws.send(ciphertext, { binary: true })
	const encReply = await replyPromise
	const decReply = Buffer.from(noise.decrypt(session, encReply.toString('base64')), 'base64')
	return JSON.parse(decReply.toString('utf8'))
}

test('watchAccessDigestHex matches Relay SHA256 domain separation', () => {
	const secret = '1'.repeat(64)
	assert.equal(watchAccessDigestHex('watch_companion', secret), expectedDigest('watch_companion', secret))
	assert.equal(watchAccessDigestHex('resume', secret), expectedDigest('resume', secret))
	assert.notEqual(watchAccessDigestHex('watch_companion', secret), watchAccessDigestHex('resume', secret))
	assert.throws(() => watchAccessDigestHex('phone', secret))
	assert.throws(() => watchAccessDigestHex('watch_companion', 'not-hex'))
	assert.equal(watchCompanionPrologue('a'.repeat(32)), `narwal-watch-v1:${'a'.repeat(32)}`)
})

test('provision, rotation, real Noise_KK E2EE RPCs, forbidden_scope, revocation, and zero phone interference', { skip: !NOISE_DIR }, async t => {
	const noise = await loadNoise()
	const fx = await createFixture(t, noise)

	// Zero overhead before provisioning.
	assert.equal(fx.manager.entries.size, 0)
	assert.equal(fx.relay.wsUpgrades.length, 0)

	// Simulate an active primary phone WebSocket on parentRouteId.
	let primaryTerminated = false
	let primaryClosed = false
	const primarySocket = {
		readyState: 1,
		sent: [],
		send(data) { this.sent.push(data) },
		terminate() { primaryTerminated = true },
		close() { primaryClosed = true },
	}
	const primaryDevice = {
		sessionId: 'primary-1',
		tokenId: fx.pairId,
		transport: 'relay',
		active: true,
		activityRevision: 1,
		disposed: false,
		peer: { dispose() {} },
		socket: primarySocket,
		send: () => {},
	}
	fx.bridge.devices.set('primary-1', primaryDevice)
	fx.bridge.send = (_dev, frame) => { primarySocket.sent.push(frame) }

	// Provision via encrypted mobile bridge RPC narwal/watchCompanion.
	handleDeviceFrame(fx.bridge, primaryDevice, { id: 'i1', ns: 'narwal', method: 'watchCompanion', args: {} })
	await new Promise(done => setTimeout(done, 50))
	const provReply = primarySocket.sent.find(f => f.id === 'i1')
	assert.equal(provReply?.ok, true)
	const bundle = provReply.value
	assert.equal(bundle.version, 1)
	const { entry } = bundle
	assert.equal(entry.pairingId, fx.pairId)
	assert.equal(entry.parentRouteId, fx.parentRouteId)
	assert.notEqual(entry.companionRouteId, fx.parentRouteId)
	assert.equal(entry.relayOrigin, fx.relay.origin)
	assert.match(entry.watchToken, /^[0-9a-f]{64}$/)
	assert.match(entry.resumeToken, /^[0-9a-f]{64}$/)
	assert.match(entry.watchPrivateKey, /^[0-9a-f]{64}$/)
	assert.equal(entry.desktopPublicKey, fx.pairings.identity.publicKey)
	assert.equal(entry.prologue, `narwal-watch-v1:${entry.companionRouteId}`)
	assert.deepEqual(entry.scopes, ['read', 'reply'])
	assert.ok(entry.expiresAt > Date.now())

	// Verify exact PUT payload & redirect: 'error' sent to Relay.
	assert.equal(fx.httpCalls.length, 1)
	const putCall = fx.httpCalls[0]
	assert.equal(putCall.method, 'PUT')
	assert.equal(putCall.path, `/v3/routes/${fx.parentRouteId}/watch-companion`)
	assert.equal(putCall.authorization, `Bearer ${fx.desktopToken}`)
	assert.equal(putCall.redirect, 'error')
	assert.equal(putCall.body.companionRouteId, entry.companionRouteId)
	assert.equal(putCall.body.watchDigest, expectedDigest('watch_companion', entry.watchToken))
	assert.equal(putCall.body.resumeDigest, expectedDigest('resume', entry.resumeToken))
	assert.deepEqual(putCall.body.scopes, ['read', 'reply'])

	// Re-fetching without rotate reuses active companion (no extra Relay PUT).
	const again = await fx.manager.provision(fx.pairId)
	assert.equal(again.entry.companionRouteId, entry.companionRouteId)
	assert.equal(fx.httpCalls.length, 1)

	// Companion WebSocket connected to /v3/ws/host with X-Narwal-Route-Id and NO resume header.
	const ws = await fx.relay.waitForSocket(entry.companionRouteId)
	const upgrade = fx.relay.wsUpgrades.find(u => u.routeId === entry.companionRouteId)
	assert.ok(upgrade)
	assert.equal(upgrade.path, '/v3/ws/host')
	assert.equal(upgrade.authorization, `Bearer ${fx.desktopToken}`)
	assert.equal(upgrade.hasResume, false)

	// Real Noise_KK handshake (Watch initiator <-> Desktop responder).
	const watchSession = await watchHandshake(noise, ws, entry)
	t.after(() => { try { noise.close(watchSession) } catch {} })

	// 1. watch/snapshot (bounded <= 12, blank skipped, sorted desc, includes pendingQuestions).
	const snap = await watchRpc(noise, ws, watchSession, { action: 'watch/snapshot' })
	assert.equal(snap.ok, true)
	assert.equal(snap.action, 'watch/snapshot')
	assert.equal(snap.snapshot.sessions.length, 12)
	assert.equal(snap.snapshot.sessions[0].sessionId, 'sess-15')
	assert.ok(!snap.snapshot.sessions.some(s => s.sessionId === 'sess-14'))
	assert.equal(snap.snapshot.pendingQuestions.length, 1)
	assert.equal(snap.snapshot.pendingQuestions[0].questionId, 'q-1')

	// 2. watch/messages (projects DSH messages & excludes hidden system messages).
	const msgs = await watchRpc(noise, ws, watchSession, { action: 'watch/messages', sessionId: 'sess-15', limit: 10 })
	assert.equal(msgs.ok, true)
	assert.equal(msgs.action, 'watch/messages')
	assert.equal(msgs.sessionId, 'sess-15')
	assert.equal(msgs.messages.length, 2)
	assert.equal(msgs.messages[0].role, 'user')
	assert.equal(msgs.messages[0].text, 'Status check?')
	assert.equal(msgs.messages[1].role, 'assistant')
	assert.equal(msgs.messages[1].text, 'All green.')

	// 3. watch/reply prompt & question.
	const promptReply = await watchRpc(noise, ws, watchSession, {
		action: 'watch/reply',
		requestId: 'req-prompt-1',
		kind: 'prompt',
		sessionId: 'sess-15',
		text: 'Proceed with release',
	})
	assert.deepEqual(promptReply, {
		action: 'watch/reply',
		ok: true,
		requestId: 'req-prompt-1',
		replyId: 'req-prompt-1',
	})
	assert.ok(fx.invocations.some(i => i.namespace === 'session' && i.method === 'prompt' && i.args.request.requestId === 'req-prompt-1'))

	const questionReply = await watchRpc(noise, ws, watchSession, {
		action: 'watch/reply',
		requestId: 'req-q-1',
		kind: 'question',
		sessionId: 'sess-15',
		questionId: 'q-1',
		answers: [{ id: 'a1', selected: ['Yes'] }],
	})
	assert.deepEqual(questionReply, {
		action: 'watch/reply',
		ok: true,
		requestId: 'req-q-1',
		replyId: 'req-q-1',
	})
	assert.ok(fx.invocations.some(i => i.namespace === 'userQuestions' && i.method === 'answer' && i.args.callId === 'q-1'))

	// 4. Forbidden methods are explicitly rejected with forbidden_scope.
	for (const forbidden of [
		{ action: 'session/create' },
		{ action: 'terminal/open' },
		{ action: 'pairing/create' },
		{ action: 'localWeb/open' },
		{ action: 'narwal/watchCompanion' },
		{ method: 'workspace/delete' },
	]) {
		const res = await watchRpc(noise, ws, watchSession, forbidden)
		assert.equal(res.ok, false)
		assert.equal(res.error, 'forbidden_scope')
	}

	// 5. Watch reconnect (fresh Noise_KK handshake on same companion WS) works cleanly.
	const reconnectSession = await watchHandshake(noise, ws, entry)
	t.after(() => { try { noise.close(reconnectSession) } catch {} })
	const snapAfterReconnect = await watchRpc(noise, ws, reconnectSession, { action: 'watch/snapshot' })
	assert.equal(snapAfterReconnect.ok, true)

	// 6. Rotation mints fresh route/keys/tokens and tears down previous socket.
	const rotated = await fx.manager.provision(fx.pairId, { rotate: true, scopes: ['read'] })
	assert.notEqual(rotated.entry.companionRouteId, entry.companionRouteId)
	assert.notEqual(rotated.entry.watchToken, entry.watchToken)
	assert.notEqual(rotated.entry.watchPrivateKey, entry.watchPrivateKey)
	await fx.relay.waitForClose(ws)
	assert.equal(fx.httpCalls.length, 2)

	// Read-only scope rejects watch/reply with forbidden_scope.
	const wsRotated = await fx.relay.waitForSocket(rotated.entry.companionRouteId)
	const roSession = await watchHandshake(noise, wsRotated, rotated.entry)
	t.after(() => { try { noise.close(roSession) } catch {} })
	const deniedReply = await watchRpc(noise, wsRotated, roSession, {
		action: 'watch/reply',
		requestId: 'req-ro',
		kind: 'prompt',
		sessionId: 'sess-15',
		text: 'Should be blocked',
	})
	assert.equal(deniedReply.ok, false)
	assert.equal(deniedReply.error, 'forbidden_scope')

	// 7. Revocation via encrypted bridge RPC calls DELETE and tears down companion socket.
	handleDeviceFrame(fx.bridge, primaryDevice, { id: 'i2', ns: 'narwal', method: 'revokeWatchCompanion', args: {} })
	await new Promise(done => setTimeout(done, 50))
	const revReply = primarySocket.sent.find(f => f.id === 'i2')
	assert.equal(revReply?.ok, true)
	assert.equal(revReply.value.revoked, true)
	assert.equal(revReply.value.remoteRevoked, true)
	const deleteCall = fx.httpCalls[2]
	assert.equal(deleteCall.method, 'DELETE')
	assert.equal(deleteCall.path, `/v3/routes/${fx.parentRouteId}/watch-companion`)
	assert.equal(deleteCall.authorization, `Bearer ${fx.desktopToken}`)
	await fx.relay.waitForClose(wsRotated)
	assert.equal(fx.manager.entries.size, 0)

	// Primary phone WS was NEVER evicted, terminated, or closed.
	assert.equal(primaryTerminated, false)
	assert.equal(primaryClosed, false)
})

test('bridge-rpc rejects narwal/watchCompanion on non-E2EE connections', async () => {
	const replies = []
	const bridge = {
		stopping: false,
		devices: new Map(),
		send: (_dev, frame) => replies.push(frame),
		watchCompanion: { provision: () => { throw new Error('must not be called') } },
	}
	const insecureDevice = {
		sessionId: 'plain-1',
		tokenId: 'a'.repeat(32),
		transport: undefined,
		active: true,
		activityRevision: 1,
		disposed: false,
		peer: null,
	}
	handleDeviceFrame(bridge, insecureDevice, JSON.stringify({ id: 'i9', ns: 'narwal', method: 'watchCompanion', args: {} }))
	assert.equal(replies.length, 1)
	assert.equal(replies[0].ok, false)
	assert.equal(replies[0].error.code, 'narwal/watch-companion-e2ee-required')
})

test('RelayAccessController stops companion sockets on stop and revokePairing', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-watch-ctl-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const store = new RelayAccessStore(dir)
	const stoppedIds = []
	let stopAllCount = 0
	const bridge = {
		log: { info() {}, warn() {} },
		watchCompanion: {
			stopCompanionSocket(id) { stoppedIds.push(id) },
			stopAll() { stopAllCount += 1 },
		},
	}
	const controller = new RelayAccessController({
		store,
		http: {},
		pairings: () => ({ list: () => [], paired: () => null }),
		dialer: () => ({ stop() {}, start() {} }),
		defaultOrigin: () => 'http://127.0.0.1:1',
		bridge,
		terminate: () => {},
		converged: () => true,
	})
	const pairId = 'b'.repeat(32)
	await controller.revokePairing(pairId)
	assert.deepEqual(stoppedIds, [pairId])
	await controller.stop()
	assert.equal(stopAllCount, 1)
})
