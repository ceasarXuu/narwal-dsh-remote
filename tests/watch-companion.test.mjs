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
import { normalizeWatchMessages } from '../watch-companion-rpc.js'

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
	const server = createServer((_req, res) => { res.writeHead(404).end() })
	server.on('upgrade', (req, socket, head) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		if (url.pathname !== '/v3/ws/host') { socket.destroy(); return }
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
			return new Promise((res, rej) => {
				const started = Date.now()
				const timer = setInterval(() => {
					const ws = socketsByRoute.get(routeId)
					if (ws && ws.readyState === 1) { clearInterval(timer); res(ws) }
					else if (Date.now() - started > timeoutMs) { clearInterval(timer); rej(new Error(`Timed out waiting for WS route ${routeId}`)) }
				}, 15)
			})
		},
		waitForClose(ws, timeoutMs = 3_000) {
			if (ws.readyState === 3) return Promise.resolve()
			return new Promise((res, rej) => {
				const timer = setTimeout(() => rej(new Error('Timed out waiting for WS close')), timeoutMs)
				ws.once('close', () => { clearTimeout(timer); res() })
			})
		},
	}
}

async function createFixture(t, noise, { fetchHook } = {}) {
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
		const entry = {
			method: init.method ?? 'GET',
			path: parsed.pathname,
			authorization: init.headers?.authorization,
			redirect: init.redirect,
			body,
		}
		httpCalls.push(entry)
		if (fetchHook) await fetchHook(entry)
		if (init.method === 'PUT') {
			return new Response(JSON.stringify({
				data: { companionRouteId: body.companionRouteId, parentRouteId, companionEpoch: 1, scopes: body.scopes, state: 'active' },
			}), { status: 200, headers: { 'content-type': 'application/json' } })
		}
		if (init.method === 'DELETE') {
			return new Response(JSON.stringify({ data: { parentRouteId, state: 'revoked' } }), { status: 200, headers: { 'content-type': 'application/json' } })
		}
		return new Response('{}', { status: 404 })
	}

	const invocations = []
	let nextPageMode = 'valid'
	const sessions = Array.from({ length: 15 }, (_, idx) => ({
		sessionId: `sess-${idx + 1}`,
		updatedAt: 1_000 + idx * 10,
		running: idx === 0 || idx === 14,
		blank: idx === 13,
		cwd: '/tmp/project',
		projections: {
			values: {
				title: `Session ${idx + 1}`,
				...(idx === 0 ? {
					userQuestions: {
						active: [{
							callId: 'call-deploy-1',
							state: 'open',
							questions: [{
								id: 'q-deploy-1',
								question: 'Deploy now?',
								options: [{ label: 'Yes' }, { label: 'No' }],
							}],
						}],
					},
				} : {}),
				...(idx === 14 ? {
					inbox: { 'next-step': [{ source: { kind: 'user-question-reply', callId: 'call-answered' } }] },
					userQuestions: {
						active: [
							{ callId: 'call-answered', state: 'open', questions: [{ id: 'q-done', question: 'Old?' }] },
							{ callId: 'call-approval', state: 'open', questions: [{ id: 'q-appr', question: 'Approve?', intent: { kind: 'approval' } }] },
						],
					},
				} : {}),
			},
		},
	}))
	const bridge = {
		store: { dir },
		config: { language: 'zh-CN' },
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
					// Strictly enforce real DSH session/page request contract.
					const r = req.args?.request
					assert.ok(r && typeof r === 'object', 'session/page requires args.request')
					assert.ok(r.address && (r.address.kind === 'session' || r.address.kind === 'subagent'), 'session/page requires request.address')
					assert.ok(Number.isSafeInteger(r.maxMessages) && r.maxMessages > 0, 'session/page requires request.maxMessages')
					if (nextPageMode === 'invalid') return { records: 'not-an-array' }
					return {
						records: [
							{
								type: 'event',
								event: {
									type: 'user/message', seq: 1, time: 1001,
									data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Status check?' }] },
								},
							},
							{
								type: 'event',
								event: {
									type: 'assistant/message', seq: 2, time: 1002,
									data: {
										turn: 1, step: 1,
										message: { id: 'a1', source: { provider: 'test', model: 'm1' }, content: [{ type: 'text', text: 'All green.' }] },
									},
								},
							},
							{
								type: 'event',
								event: {
									type: 'assistant/message', seq: 4, time: 1004, ignorable: true,
									data: {
										turn: 1, step: 2,
										message: { id: 'a2', source: { provider: 'test', model: 'm1' }, content: [{ type: 'text', text: 'Ignorable noise' }] },
									},
								},
							},
							{
								type: 'event',
								event: {
									type: 'user/message', seq: 3, time: 1003,
									data: { source: { kind: 'system' }, content: [{ type: 'text', text: 'Hidden internal' }] },
								},
							},
						],
						hasMore: false,
					}
				}
				if (req.namespace === 'session' && req.method === 'prompt') {
					assert.ok(req.args?.request?.requestId && req.args?.request?.sessionId && Array.isArray(req.args?.request?.content))
					return { ok: true }
				}
				if (req.namespace === 'userQuestions' && req.method === 'answer') {
					assert.ok(req.args?.agentId && req.args?.callId && Array.isArray(req.args?.answer?.answers))
					return true
				}
				throw new Error(`unexpected rpc ${req.namespace}/${req.method}`)
			},
		},
	}

	const relayV2 = { noise, pairings, access: { verify: () => accessState }, closed: false }
	bridge.relayV2 = relayV2

	const manager = new WatchCompanionManager(bridge, { relayV2, noise, fetch: fetchImpl, allowLoopbackPlaintext: true })
	bridge.watchCompanion = manager
	t.after(() => manager.dispose())

	return {
		dir, relay, pairings, pairId, parentRouteId, desktopToken, accessState, httpCalls, invocations, bridge, manager,
		setPageMode(mode) { nextPageMode = mode },
	}
}

async function watchHandshake(noise, ws, entry) {
	const session = noise.createSession({
		pattern: 'session', initiator: true, privateKey: entry.watchPrivateKey,
		remotePublicKey: entry.desktopPublicKey, prologue: entry.prologue,
	})
	const msg1 = Buffer.from(noise.handshakeWrite(session), 'base64')
	const msg2Promise = new Promise((res, rej) => {
		const timer = setTimeout(() => rej(new Error('Handshake msg2 timeout')), 3_000)
		ws.once('message', data => { clearTimeout(timer); res(Buffer.from(data)) })
	})
	ws.send(msg1, { binary: true })
	const msg2 = await msg2Promise
	noise.handshakeRead(session, msg2.toString('base64'))
	assert.equal(noise.isHandshakeFinished(session), true)
	return session
}

async function watchRpc(noise, ws, session, payload) {
	const ciphertext = Buffer.from(noise.encrypt(session, Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')), 'base64')
	const replyPromise = new Promise((res, rej) => {
		const timer = setTimeout(() => rej(new Error(`Watch RPC timeout for ${payload.action ?? payload.method}`)), 3_000)
		ws.once('message', data => { clearTimeout(timer); res(Buffer.from(data)) })
	})
	ws.send(ciphertext, { binary: true })
	return JSON.parse(Buffer.from(noise.decrypt(session, (await replyPromise).toString('base64')), 'base64').toString('utf8'))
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

test('normalizeWatchMessages fails closed on malformed transcript page', () => {
	assert.throws(() => normalizeWatchMessages(null, 10))
	assert.throws(() => normalizeWatchMessages({ records: 'bad' }, 10))
})

test('provision, rotation, real Noise_KK Swift-contract RPCs, forbidden_scope, revocation, and zero phone interference', { skip: !NOISE_DIR }, async t => {
	const noise = await loadNoise()
	const fx = await createFixture(t, noise)
	const expectedScope = `desktop:${fx.pairId}`

	assert.equal(fx.manager.entries.size, 0)
	assert.equal(fx.relay.wsUpgrades.length, 0)

	let primaryTerminated = false
	let primaryClosed = false
	const primarySocket = {
		readyState: 1, sent: [],
		send(data) { this.sent.push(data) },
		terminate() { primaryTerminated = true },
		close() { primaryClosed = true },
	}
	const primaryDevice = {
		sessionId: 'primary-1', tokenId: fx.pairId, transport: 'relay', active: true,
		activityRevision: 1, disposed: false, peer: { dispose() {} }, socket: primarySocket,
	}
	fx.bridge.devices.set('primary-1', primaryDevice)
	fx.bridge.send = (_dev, frame) => { primarySocket.sent.push(frame) }

	// Provision via encrypted mobile bridge RPC.
	handleDeviceFrame(fx.bridge, primaryDevice, { id: 'i1', ns: 'narwal', method: 'watchCompanion', args: {} })
	await new Promise(done => setTimeout(done, 50))
	const provReply = primarySocket.sent.find(f => f.id === 'i1')
	assert.equal(provReply?.ok, true)
	const { version, entry } = provReply.value
	assert.equal(version, 1)
	assert.equal(entry.pairingId, fx.pairId)
	assert.equal(entry.parentRouteId, fx.parentRouteId)
	assert.notEqual(entry.companionRouteId, fx.parentRouteId)
	assert.equal(entry.prologue, `narwal-watch-v1:${entry.companionRouteId}`)
	assert.deepEqual(entry.scopes, ['read', 'reply'])
	assert.ok(entry.expiresAt > Date.now())

	const putCall = fx.httpCalls[0]
	assert.equal(putCall.method, 'PUT')
	assert.equal(putCall.path, `/v3/routes/${fx.parentRouteId}/watch-companion`)
	assert.equal(putCall.redirect, 'error')
	assert.equal(putCall.body.watchDigest, expectedDigest('watch_companion', entry.watchToken))
	assert.equal(putCall.body.resumeDigest, expectedDigest('resume', entry.resumeToken))

	// Reuse active entry (no extra PUT).
	assert.equal((await fx.manager.provision(fx.pairId)).entry.companionRouteId, entry.companionRouteId)
	assert.equal(fx.httpCalls.length, 1)

	const ws = await fx.relay.waitForSocket(entry.companionRouteId)
	const upgrade = fx.relay.wsUpgrades.find(u => u.routeId === entry.companionRouteId)
	assert.equal(upgrade.path, '/v3/ws/host')
	assert.equal(upgrade.authorization, `Bearer ${fx.desktopToken}`)
	assert.equal(upgrade.hasResume, false)

	const watchSession = await watchHandshake(noise, ws, entry)
	t.after(() => { try { noise.close(watchSession) } catch {} })

	// 1. watch/snapshot matches NarwalWatchApp.swift Snapshot Decodable schema & counts across ALL sessions.
	const snap = await watchRpc(noise, ws, watchSession, { action: 'watch/snapshot' })
	assert.equal(snap.ok, true)
	assert.equal(snap.snapshot.state, 'waiting')
	assert.equal(snap.snapshot.pending, 1)
	assert.equal(snap.snapshot.waitingCount, 1)
	assert.equal(snap.snapshot.runningCount, 2)
	assert.equal(snap.snapshot.language, 'zh-CN')
	assert.equal(snap.snapshot.lockScreenReplyEnabled, true)
	assert.ok(Number.isFinite(snap.snapshot.updatedAt))
	assert.equal(snap.snapshot.questions.length, 1)
	assert.equal(snap.snapshot.questions[0].id, 'q-deploy-1')
	assert.equal(snap.snapshot.questions[0].callId, 'call-deploy-1')
	assert.equal(snap.snapshot.questions[0].sessionId, 'sess-1')
	assert.equal(snap.snapshot.recentSessions.length, 12)
	assert.equal(snap.snapshot.recentSessions[0].sessionId, 'sess-15')
	assert.equal(snap.snapshot.recentSessions[0].scope, expectedScope)
	assert.ok(!snap.snapshot.recentSessions.some(s => s.sessionId === 'sess-14'))
	assert.ok(!snap.snapshot.recentSessions.some(s => s.sessionId === 'sess-1'))

	// 2. watch/messages uses real DSH session/page address+maxMessages and returns scope + time + lastReply.
	const msgs = await watchRpc(noise, ws, watchSession, { action: 'watch/messages', sessionId: 'sess-15', maxMessages: 10 })
	assert.equal(msgs.ok, true)
	assert.equal(msgs.scope, expectedScope)
	assert.equal(msgs.sessionId, 'sess-15')
	assert.equal(msgs.lastReply, 'All green.')
	assert.equal(msgs.updatedAt, 1002)
	assert.deepEqual(msgs.messages, [
		{ role: 'user', text: 'Status check?', time: 1001 },
		{ role: 'assistant', text: 'All green.', time: 1002 },
	])

	// Fail-closed when transcript page cannot be projected.
	fx.setPageMode('invalid')
	const badMsgs = await watchRpc(noise, ws, watchSession, { action: 'watch/messages', sessionId: 'sess-15' })
	assert.equal(badMsgs.ok, false)
	assert.equal(badMsgs.error, 'watch_messages_failed')
	fx.setPageMode('valid')

	// 3. watch/reply prompt & Swift selectedOptions question format (resolves distinct callId, omits custom when selectedOptions present).
	const promptReply = await watchRpc(noise, ws, watchSession, {
		action: 'watch/reply', requestId: 'req-p1', kind: 'prompt', sessionId: 'sess-15', text: 'Proceed',
	})
	assert.deepEqual(promptReply, { action: 'watch/reply', ok: true, requestId: 'req-p1', replyId: 'req-p1' })

	const questionReply = await watchRpc(noise, ws, watchSession, {
		action: 'watch/reply', requestId: 'req-q1', kind: 'question',
		sessionId: 'sess-1', questionId: 'q-deploy-1', selectedOptions: ['Yes'], text: 'Should be omitted',
	})
	assert.deepEqual(questionReply, { action: 'watch/reply', ok: true, requestId: 'req-q1', replyId: 'req-q1' })
	const qCall = fx.invocations.find(i => i.namespace === 'userQuestions' && i.method === 'answer' && i.args.callId === 'call-deploy-1')
	assert.ok(qCall, 'expected resolved callId call-deploy-1')
	assert.deepEqual(qCall.args.answer, { answers: [{ id: 'q-deploy-1', selected: ['Yes'] }] })

	const customReply = await watchRpc(noise, ws, watchSession, {
		action: 'watch/reply', requestId: 'req-q2', kind: 'question',
		sessionId: 'sess-1', questionId: 'q-deploy-1', selectedOptions: [], text: 'Go ahead',
	})
	assert.deepEqual(customReply, { action: 'watch/reply', ok: true, requestId: 'req-q2', replyId: 'req-q2' })
	const qCustomCalls = fx.invocations.filter(i => i.namespace === 'userQuestions' && i.method === 'answer')
	assert.deepEqual(qCustomCalls[1].args.answer, { answers: [{ id: 'q-deploy-1', selected: [], custom: 'Go ahead' }] })

	// Unresolved questionId (including whitespace-only eventId/callId) fails closed with question_not_found without invoking userQuestions/answer.
	const answerCountBefore = fx.invocations.filter(i => i.namespace === 'userQuestions' && i.method === 'answer').length
	const missingQuestionReply = await watchRpc(noise, ws, watchSession, {
		action: 'watch/reply', requestId: 'req-q-missing', kind: 'question',
		sessionId: 'sess-1', questionId: 'q-does-not-exist', eventId: '   ', callId: '   ', selectedOptions: ['Yes'],
	})
	assert.deepEqual(missingQuestionReply, { action: 'watch/reply', ok: false, error: 'question_not_found', requestId: 'req-q-missing' })
	assert.equal(fx.invocations.filter(i => i.namespace === 'userQuestions' && i.method === 'answer').length, answerCountBefore)

	// 4. Forbidden methods rejected with forbidden_scope.
	for (const forbidden of [
		{ action: 'session/create' }, { action: 'terminal/open' }, { action: 'pairing/create' },
		{ action: 'localWeb/open' }, { action: 'narwal/watchCompanion' }, { method: 'workspace/delete' },
	]) {
		const res = await watchRpc(noise, ws, watchSession, forbidden)
		assert.equal(res.ok, false)
		assert.equal(res.error, 'forbidden_scope')
	}

	// 5. Watch reconnect handshake on same companion WS.
	const reconnectSession = await watchHandshake(noise, ws, entry)
	t.after(() => { try { noise.close(reconnectSession) } catch {} })
	assert.equal((await watchRpc(noise, ws, reconnectSession, { action: 'watch/snapshot' })).ok, true)

	// 6. Rotation mints fresh route & read-only scope blocks watch/reply.
	const rotated = await fx.manager.provision(fx.pairId, { rotate: true, scopes: ['read'] })
	assert.notEqual(rotated.entry.companionRouteId, entry.companionRouteId)
	await fx.relay.waitForClose(ws)
	const wsRotated = await fx.relay.waitForSocket(rotated.entry.companionRouteId)
	const roSession = await watchHandshake(noise, wsRotated, rotated.entry)
	t.after(() => { try { noise.close(roSession) } catch {} })
	assert.equal((await watchRpc(noise, wsRotated, roSession, {
		action: 'watch/reply', requestId: 'req-ro', kind: 'prompt', sessionId: 'sess-15', text: 'Blocked',
	})).error, 'forbidden_scope')

	// 7. Terminal entry is never reused dead — re-provision mints fresh entry.
	fx.manager.entries.get(fx.pairId).terminal = true
	const replaced = await fx.manager.provision(fx.pairId, { scopes: ['read'] })
	assert.notEqual(replaced.entry.companionRouteId, rotated.entry.companionRouteId)
	const wsReplaced = await fx.relay.waitForSocket(replaced.entry.companionRouteId)

	// 8. stopAll() does NOT permanently wedge manager; re-enabling provisions cleanly.
	fx.manager.stopAll()
	await fx.relay.waitForClose(wsReplaced)
	const reEnabled = await fx.manager.provision(fx.pairId)
	assert.ok(reEnabled.entry.companionRouteId)
	const wsReEnabled = await fx.relay.waitForSocket(reEnabled.entry.companionRouteId)

	// 9. Background revokeWatchCompanion works on inactive encrypted phone bridge.
	primaryDevice.active = false
	handleDeviceFrame(fx.bridge, primaryDevice, { id: 'i-prov-inactive', ns: 'narwal', method: 'watchCompanion', args: {} })
	assert.equal(primarySocket.sent.find(f => f.id === 'i-prov-inactive')?.error?.code, 'narwal/device-inactive')
	handleDeviceFrame(fx.bridge, primaryDevice, { id: 'i-rev-inactive', ns: 'narwal', method: 'revokeWatchCompanion', args: {} })
	await new Promise(done => setTimeout(done, 50))
	const revReply = primarySocket.sent.find(f => f.id === 'i-rev-inactive')
	assert.equal(revReply?.ok, true)
	assert.equal(revReply.value.revoked, true)
	assert.equal(revReply.value.remoteRevoked, true)
	await fx.relay.waitForClose(wsReEnabled)
	assert.equal(fx.manager.entries.size, 0)
	assert.equal(primaryTerminated, false)
	assert.equal(primaryClosed, false)
})

test('authorization gates and TOCTOU revoke-during-PUT abort cleanly with DELETE', { skip: !NOISE_DIR }, async t => {
	const noise = await loadNoise()
	let revokeDuringPut = false
	let fx
	fx = await createFixture(t, noise, {
		fetchHook: async entry => {
			if (revokeDuringPut && entry.method === 'PUT') {
				revokeDuringPut = false
				fx.accessState.devices[fx.pairId].allowRelay = false
			}
		},
	})

	// Rejects when policy disabled or allowRelay disabled or phoneKey mismatched.
	fx.accessState.policy.enabled = false
	await assert.rejects(() => fx.manager.provision(fx.pairId), /Relay policy is disabled/)
	fx.accessState.policy.enabled = true
	fx.accessState.devices[fx.pairId].allowRelay = false
	await assert.rejects(() => fx.manager.provision(fx.pairId), /Relay is disabled/)
	fx.accessState.devices[fx.pairId].allowRelay = true
	const savedPhoneKey = fx.accessState.devices[fx.pairId].phoneKey
	fx.accessState.devices[fx.pairId].phoneKey = 'f'.repeat(64)
	await assert.rejects(() => fx.manager.provision(fx.pairId), /Relay is disabled/)
	fx.accessState.devices[fx.pairId].phoneKey = savedPhoneKey

	// TOCTOU: allowRelay turned off while PUT is in flight -> best-effort DELETE & throw.
	revokeDuringPut = true
	await assert.rejects(() => fx.manager.provision(fx.pairId), { code: 'narwal/watch-companion-revoked' })
	assert.equal(fx.manager.entries.size, 0)
	assert.equal(fx.httpCalls.length, 2)
	assert.equal(fx.httpCalls[0].method, 'PUT')
	assert.equal(fx.httpCalls[1].method, 'DELETE')

	// Queued pre-revoke provision aborts cleanly after revoke bumps epoch BEFORE dequeue.
	fx.accessState.devices[fx.pairId].allowRelay = true
	const first = fx.manager.provision(fx.pairId)
	const queued = fx.manager.provision(fx.pairId, { rotate: true })
	const rev = fx.manager.revoke(fx.pairId)
	await assert.rejects(() => first, { code: 'narwal/watch-companion-revoked' })
	await assert.rejects(() => queued, { code: 'narwal/watch-companion-revoked' })
	await rev
	assert.equal(fx.manager.entries.size, 0)

	// dispose() permanently blocks future provisioning.
	fx.manager.dispose()
	await assert.rejects(() => fx.manager.provision(fx.pairId), { code: 'narwal/watch-companion-unavailable' })
})

test('bridge-rpc rejects narwal/watchCompanion and revokeWatchCompanion on non-E2EE connections', async () => {
	const replies = []
	const bridge = {
		stopping: false, devices: new Map(),
		send: (_dev, frame) => replies.push(frame),
		watchCompanion: {
			provision: () => { throw new Error('must not be called') },
			revoke: () => { throw new Error('must not be called') },
		},
	}
	const insecureDevice = {
		sessionId: 'plain-1', tokenId: 'a'.repeat(32), transport: undefined,
		active: true, activityRevision: 1, disposed: false, peer: null,
	}
	handleDeviceFrame(bridge, insecureDevice, JSON.stringify({ id: 'i9', ns: 'narwal', method: 'watchCompanion', args: {} }))
	handleDeviceFrame(bridge, insecureDevice, JSON.stringify({ id: 'i10', ns: 'narwal', method: 'revokeWatchCompanion', args: {} }))
	assert.equal(replies.length, 2)
	assert.equal(replies[0].error.code, 'narwal/watch-companion-e2ee-required')
	assert.equal(replies[1].error.code, 'narwal/watch-companion-e2ee-required')
})

test('RelayAccessController stops companion sockets on stop and revokePairing', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-watch-ctl-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const store = new RelayAccessStore(dir)
	const stoppedIds = []
	let stopAllCount = 0
	const bridge = {
		log: { info() {}, warn() {} },
		watchCompanion: { stopCompanionSocket(id) { stoppedIds.push(id) }, stopAll() { stopAllCount += 1 } },
	}
	const controller = new RelayAccessController({
		store, http: {}, pairings: () => ({ list: () => [], paired: () => null }),
		dialer: () => ({ stop() {}, start() {} }), defaultOrigin: () => 'http://127.0.0.1:1',
		bridge, terminate: () => {}, converged: () => true,
	})
	const pairId = 'b'.repeat(32)
	await controller.revokePairing(pairId)
	assert.deepEqual(stoppedIds, [pairId])
	await controller.stop()
	assert.equal(stopAllCount, 1)
})
