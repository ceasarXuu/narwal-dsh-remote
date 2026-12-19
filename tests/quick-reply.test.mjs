// TDD: 已认证 v2 候选连接上的单发快捷回复协议（#29）。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { STATUS_CODES, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { WebSocket, WebSocketServer } from 'ws'
import { phoneClient } from './helpers/noise-phone.mjs'

import {
	QUICK_REPLY_DEDUPE_MAX_ENTRIES,
	QUICK_REPLY_MAX_TEXT_LENGTH,
	QUICK_REPLY_RESULT_TYPE,
	QUICK_REPLY_TIMEOUT_MS,
	QUICK_REPLY_TYPE,
	QuickReplyHandler,
	quickReplyCapability,
	quickReplyError,
	quickReplyTimeout,
	validateQuickReply,
} from '../quick-reply.js'
import { offerCapabilities } from '../relay-access-session.js'

const noiseDir = process.env.NARWAL_NOISE_DIR
const hasNoise = Boolean(noiseDir)

async function loadNoise() {
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDir), 'node.mjs')).href)
	return loadNodeNoise()
}

/* ---------------- 纯逻辑：能力公布 ---------------- */

test('quickReplyCapability is advertised for authenticated session on wifi and relay only', () => {
	assert.equal(quickReplyCapability('session', 'wifi'), true)
	assert.equal(quickReplyCapability('session', 'relay'), true)
	assert.equal(quickReplyCapability('pair', 'wifi'), false)
	assert.equal(quickReplyCapability('pair', 'relay'), false)
	assert.equal(quickReplyCapability('session', undefined), false)
	assert.equal(quickReplyCapability(undefined, 'wifi'), false)

	assert.equal(offerCapabilities('session', 'wifi').quickReply, true)
	assert.equal(offerCapabilities('session', 'relay').quickReply, true)
	assert.equal(offerCapabilities('session', 'relay').refreshRead, undefined)
	assert.equal(offerCapabilities('pair', 'wifi'), undefined)
})

/* ---------------- 纯逻辑：校验与安全错误 ---------------- */

test('validateQuickReply accepts valid prompt and question payloads and rejects malformed ones', () => {
	assert.deepEqual(
		validateQuickReply({
			type: QUICK_REPLY_TYPE,
			replyId: 'r-1',
			kind: 'prompt',
			sessionId: 'sess-1',
			text: '继续执行测试',
		}),
		{
			replyId: 'r-1',
			kind: 'prompt',
			sessionId: 'sess-1',
			text: '继续执行测试',
		},
	)

	assert.deepEqual(
		validateQuickReply({
			replyId: 'r-2',
			kind: 'question',
			sessionId: 'sess-1',
			questionId: 'ev-42',
			answers: [{ id: 'q1', selected: ['Option A'], custom: 'extra note' }],
		}),
		{
			replyId: 'r-2',
			kind: 'question',
			sessionId: 'sess-1',
			questionId: 'ev-42',
			answers: [{ id: 'q1', selected: ['Option A'], custom: 'extra note' }],
		},
	)

	const invalidCases = [
		['not-object', null],
		['array', []],
		['bad-kind', { replyId: 'r', kind: 'exec', sessionId: 's', text: 'hi' }],
		['empty-replyId', { replyId: '   ', kind: 'prompt', sessionId: 's', text: 'hi' }],
		['long-replyId', { replyId: 'x'.repeat(129), kind: 'prompt', sessionId: 's', text: 'hi' }],
		['empty-sessionId', { replyId: 'r', kind: 'prompt', sessionId: '', text: 'hi' }],
		['empty-text', { replyId: 'r', kind: 'prompt', sessionId: 's', text: '  \n ' }],
		['long-text', { replyId: 'r', kind: 'prompt', sessionId: 's', text: 'a'.repeat(QUICK_REPLY_MAX_TEXT_LENGTH + 1) }],
		['extra-prompt-key', { replyId: 'r', kind: 'prompt', sessionId: 's', text: 'hi', questionId: 'q' }],
		['ctrl-in-sessionId', { replyId: 'r', kind: 'prompt', sessionId: 's\n1', text: 'hi' }],
		['ctrl-in-text', { replyId: 'r', kind: 'prompt', sessionId: 's', text: 'hi\u0000there' }],
		['missing-questionId', { replyId: 'r', kind: 'question', sessionId: 's', answers: [{ id: 'q1', selected: ['A'] }] }],
		['empty-answers', { replyId: 'r', kind: 'question', sessionId: 's', questionId: 'ev', answers: [] }],
		['dup-answer-id', {
			replyId: 'r',
			kind: 'question',
			sessionId: 's',
			questionId: 'ev',
			answers: [{ id: 'q1', selected: ['A'] }, { id: 'q1', selected: ['B'] }],
		}],
		['dup-selected', {
			replyId: 'r',
			kind: 'question',
			sessionId: 's',
			questionId: 'ev',
			answers: [{ id: 'q1', selected: ['A', 'A'] }],
		}],
		['extra-answer-key', {
			replyId: 'r',
			kind: 'question',
			sessionId: 's',
			questionId: 'ev',
			answers: [{ id: 'q1', selected: ['A'], __proto__: {}, extra: 1 }],
		}],
		['blank-custom', {
			replyId: 'r',
			kind: 'question',
			sessionId: 's',
			questionId: 'ev',
			answers: [{ id: 'q1', selected: [], custom: '   ' }],
		}],
	]
	for (const [label, payload] of invalidCases) {
		assert.throws(() => validateQuickReply(payload), err => err?.code === 'gateway/bad-request', label)
	}
})

test('quickReplyError whitelists codes and never leaks internal paths, stack, or arbitrary messages', () => {
	const sentinels = [
		'/Users/alice/secret/tokens.json',
		'Error: boom\n    at internal (/app/foo.js:12:3)',
		'token=deadbeef1234',
		'z'.repeat(1024),
	]
	for (const sentinel of sentinels) {
		for (const code of [
			'gateway/bad-request',
			'narwal/quick-reply-unsupported',
			'narwal/quick-reply-timeout',
			'narwal/quick-reply-failed',
			'narwal/question-not-found',
			'narwal/question-answer-invalid',
			'narwal/internal-secret',
			undefined,
		]) {
			const reply = quickReplyError(Object.assign(new Error(sentinel), code ? { code } : {}), 'reply-1')
			const text = JSON.stringify(reply)
			assert.equal(reply.type, QUICK_REPLY_RESULT_TYPE)
			assert.equal(reply.ok, false)
			assert.equal(reply.replyId, 'reply-1')
			assert.equal(text.includes(sentinel), false)
			assert.ok(reply.error.message.length <= 72)
		}
	}
	assert.equal(quickReplyError(quickReplyTimeout(), 'r-9').error.code, 'narwal/quick-reply-timeout')
	assert.equal(quickReplyError(new Error('secret'), 'x'.repeat(200)).replyId, undefined)
})

/* ---------------- Handler 行为：prompt / question / 去重 ---------------- */

test('QuickReplyHandler dispatches prompt via session/prompt and disposes ephemeral peer', async () => {
	const calls = []
	let disposed = 0
	const fakePeer = { id: 'ephemeral-peer', dispose() { disposed += 1 } }
	const bridge = {
		stopping: false,
		devices: new Map(),
		deps: {
			createPeer(opts) {
				assert.deepEqual(opts, { principal: { kind: 'owner' }, interactions: 'answer' })
				return fakePeer
			},
			async invoke(req) {
				calls.push(req)
				return { accepted: true }
			},
		},
	}
	const handler = new QuickReplyHandler(bridge)
	const result = await handler.handle({
		payload: { replyId: 'rep-1', kind: 'prompt', sessionId: 'sess-9', text: 'Run checks' },
		pairId: 'pair-a',
		stillPaired: () => true,
		isOpen: () => true,
	})
	assert.deepEqual(result, { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: 'rep-1' })
	assert.deepEqual(calls, [{
		namespace: 'session',
		method: 'prompt',
		args: {
			request: {
				requestId: 'rep-1',
				sessionId: 'sess-9',
				mode: 'queue',
				content: [{ type: 'text', text: 'Run checks' }],
			},
		},
		peer: fakePeer,
	}])
	assert.equal(disposed, 1)
})

test('QuickReplyHandler resolves question via matching device answerUserQuestion and falls back to userQuestions/answer', async () => {
	const liveAnswers = []
	const invokes = []
	const devicePeer = { id: 'dev-peer' }
	const bridge = {
		stopping: false,
		devices: new Map([
			['s-other', {
				tokenId: 'pair-b',
				disposed: false,
				peer: { id: 'other-peer' },
				userQuestions: { async answer() { throw new Error('must not cross-pair') } },
			}],
			['s-live', {
				tokenId: 'pair-a',
				disposed: false,
				peer: devicePeer,
				userQuestions: {
					async answer(eventId, answer) {
						liveAnswers.push({ eventId, answer })
						return eventId === 'ev-live'
					},
				},
			}],
		]),
		deps: {
			async invoke(req) {
				invokes.push(req)
				return req.args.callId === 'call-fallback'
			},
		},
	}
	const handler = new QuickReplyHandler(bridge)

	const r1 = await handler.handle({
		payload: {
			replyId: 'q-1',
			kind: 'question',
			sessionId: 'sess-1',
			questionId: 'ev-live',
			answers: [{ id: 'a1', selected: ['Yes'] }],
		},
		pairId: 'pair-a',
	})
	assert.deepEqual(r1, { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: 'q-1' })
	assert.deepEqual(liveAnswers, [{ eventId: 'ev-live', answer: { answers: [{ id: 'a1', selected: ['Yes'] }] } }])
	assert.equal(invokes.length, 0)

	const r2 = await handler.handle({
		payload: {
			replyId: 'q-2',
			kind: 'question',
			sessionId: 'sess-1',
			questionId: 'call-fallback',
			answers: [{ id: 'a2', selected: ['No'], custom: 'wait' }],
		},
		pairId: 'pair-a',
	})
	assert.deepEqual(r2, { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: 'q-2' })
	assert.deepEqual(invokes, [{
		namespace: 'userQuestions',
		method: 'answer',
		args: {
			agentId: 'sess-1',
			callId: 'call-fallback',
			answer: { answers: [{ id: 'a2', selected: ['No'], custom: 'wait' }] },
		},
		peer: devicePeer,
	}])

	await assert.rejects(
		() => handler.handle({
			payload: {
				replyId: 'q-3',
				kind: 'question',
				sessionId: 'sess-1',
				questionId: 'missing-id',
				answers: [{ id: 'a3', selected: ['No'] }],
			},
			pairId: 'pair-a',
		}),
		err => err?.code === 'narwal/question-not-found',
	)
})

test('QuickReplyHandler deduplicates concurrent and retried replyIds within TTL and bounds cache size', async () => {
	let clock = 1_000_000
	let invokeCount = 0
	let release
	const gate = new Promise(resolveGate => { release = resolveGate })
	const bridge = {
		stopping: false,
		devices: new Map(),
		deps: {
			createPeer: () => ({ dispose() {} }),
			async invoke() {
				invokeCount += 1
				if (invokeCount === 1) await gate
				return { accepted: true }
			},
		},
	}
	const handler = new QuickReplyHandler(bridge, {
		now: () => clock,
		dedupeTtlMs: 5 * 60 * 1000,
		dedupeMaxEntries: QUICK_REPLY_DEDUPE_MAX_ENTRIES,
	})

	// Concurrent retry shares the single in-flight execution.
	const p1 = handler.handle({ payload: { replyId: 'dup-1', kind: 'prompt', sessionId: 's', text: 'hi' }, pairId: 'p' })
	const p2 = handler.handle({ payload: { replyId: 'dup-1', kind: 'prompt', sessionId: 's', text: 'hi' }, pairId: 'p' })
	release()
	const [r1, r2] = await Promise.all([p1, p2])
	assert.deepEqual(r1, { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: 'dup-1' })
	assert.deepEqual(r2, { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: 'dup-1' })
	assert.equal(invokeCount, 1)

	// Retry within TTL hits cache without re-invoking.
	clock += 60_000
	const r3 = await handler.handle({ payload: { replyId: 'dup-1', kind: 'prompt', sessionId: 's', text: 'hi' }, pairId: 'p' })
	assert.deepEqual(r3, r1)
	assert.equal(invokeCount, 1)

	// Different pairId is isolated from pair 'p'.
	await handler.handle({ payload: { replyId: 'dup-1', kind: 'prompt', sessionId: 's', text: 'hi' }, pairId: 'p-other' })
	assert.equal(invokeCount, 2)

	// After TTL expires, replyId executes again.
	clock += 5 * 60 * 1000
	await handler.handle({ payload: { replyId: 'dup-1', kind: 'prompt', sessionId: 's', text: 'hi' }, pairId: 'p' })
	assert.equal(invokeCount, 3)

	// Bounded cache evicts oldest entries past 128.
	for (let i = 0; i < QUICK_REPLY_DEDUPE_MAX_ENTRIES + 10; i += 1) {
		await handler.handle({ payload: { replyId: `ev-${i}`, kind: 'prompt', sessionId: 's', text: 'hi' }, pairId: 'p' })
	}
	assert.equal(handler.cache.size, QUICK_REPLY_DEDUPE_MAX_ENTRIES)
})

/* ---------------- 真实加密集成（relay-v2） ---------------- */

async function harness(t, { invokeImpl, quickReplyOptions } = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-quick-reply-'))
	const noise = await loadNoise()
	const calls = { attach: 0, prompts: [] }
	const server = createServer()
	const v2wss = new WebSocketServer({
		noServer: true, maxPayload: 65535, maxFragments: 8, maxBufferedChunks: 128,
		maxPendingAutoPongs: 8, perMessageDeflate: false,
	})
	const bridge = {
		store: { dir }, log: { info() {}, warn() {} }, config: {}, stopping: false,
		devices: new Map(),
		deps: {
			WS: WebSocket,
			WebSocketServer,
			createPeer: () => ({ id: 'ephemeral', dispose() {} }),
			invoke: async req => {
				calls.prompts.push(req)
				return invokeImpl ? invokeImpl(req) : { accepted: true }
			},
		},
		v2wss, push: null,
		attachmentUploads: { revoke() {} },
		todayTokenUsage: { read: async () => ({ totalTokens: 1 }) },
		rejectUpgrade(socket, status) {
			socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
			socket.destroy()
		},
		async attach(adapter) {
			calls.attach += 1
			adapter.on('message', frame => {
				if (frame.method === 'ping') {
					adapter.send(JSON.stringify({ id: frame.id, ok: true, value: { pong: true } }))
				}
			})
		},
	}
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = new RelayV2(bridge, noise, { quickReplyOptions })
	const pending = relay.pairings.create('watch test')
	const phoneKeypair = noise.generateKeypair()
	const claimed = relay.pairings.claim(pending, phoneKeypair.publicKey)
	const pair = {
		id: claimed.record.id,
		phonePrivateKey: phoneKeypair.privateKey,
		desktopPublicKey: relay.pairings.identity.publicKey,
	}
	server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head, new URL(req.url, 'http://127.0.0.1')))
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const port = server.address().port
	const url = `ws://127.0.0.1:${port}/v2/ws?id=${pair.id}`
	t.after(async () => {
		relay.stop()
		v2wss.close()
		await new Promise(done => server.close(done))
		await rm(dir, { recursive: true, force: true })
	})
	return { pair, url, noise, bridge, relay, calls }
}

test('pre-activate quickReply sends prompt, closes candidate, and does not displace active foreground socket', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const env = await harness(t)

	// Activate foreground socket first.
	const fg = phoneClient(env.noise, env.pair, env.pair.id, env.url)
	await fg.handshake()
	const fgOffer = await fg.next()
	assert.equal(fgOffer.capabilities?.quickReply, true)
	fg.send({ type: 'activate' })
	assert.equal((await fg.next()).type, 'activated')
	const activeBefore = env.relay.active.get(env.pair.id)
	const highestBefore = env.relay.highest.get(env.pair.id)
	assert.ok(activeBefore)
	assert.equal(env.calls.attach, 1)

	// Send a large UTF-8 quickReply (~4000 CJK chars = 12KB) on a second candidate.
	const text = '测'.repeat(3000)
	const qr = phoneClient(env.noise, env.pair, env.pair.id, env.url)
	await qr.handshake()
	const qrOffer = await qr.next()
	assert.equal(qrOffer.capabilities?.quickReply, true)
	qr.send({ type: QUICK_REPLY_TYPE, replyId: 'qr-cjk-1', kind: 'prompt', sessionId: 'sess-fg', text })
	const qrReply = await qr.next()
	assert.deepEqual(qrReply, { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: 'qr-cjk-1' })
	await qr.closed

	// Foreground socket and generation remain completely untouched and responsive.
	assert.equal(env.relay.active.get(env.pair.id), activeBefore)
	assert.equal(env.relay.highest.get(env.pair.id), highestBefore)
	assert.equal(env.calls.attach, 1)
	assert.equal(env.calls.prompts.length, 1)
	assert.equal(env.calls.prompts[0].args.request.content[0].text, text)

	fg.sendFrame({ id: 'p1', ns: 'narwal', method: 'ping', args: {} })
	const pong = await fg.next()
	assert.equal(pong.id, 'p1')
	assert.deepEqual(pong.value, { pong: true })

	// Sending quickReply on a candidate forbids subsequent activate on that same candidate.
	const qr2 = phoneClient(env.noise, env.pair, env.pair.id, env.url)
	await qr2.handshake()
	await qr2.next()
	qr2.send({ type: QUICK_REPLY_TYPE, replyId: 'qr-cjk-1', kind: 'prompt', sessionId: 'sess-fg', text })
	const dupReply = await qr2.next()
	assert.deepEqual(dupReply, { type: QUICK_REPLY_RESULT_TYPE, ok: true, replyId: 'qr-cjk-1' })
	assert.equal(env.calls.prompts.length, 1, 'retry with same replyId must not double-send')
	qr2.send({ type: 'activate' })
	await qr2.closed
	assert.equal(env.relay.active.get(env.pair.id), activeBefore)

	fg.socket.terminate()
})

test('pre-activate quickReply returns narwal/quick-reply-timeout when host hangs and never attaches', { skip: !hasNoise, timeout: 25_000 }, async t => {
	assert.equal(QUICK_REPLY_TIMEOUT_MS, 12_000)
	const env = await harness(t, { invokeImpl: () => new Promise(() => {}) })
	const qr = phoneClient(env.noise, env.pair, env.pair.id, env.url)
	await qr.handshake()
	await qr.next()
	const started = Date.now()
	qr.send({ type: QUICK_REPLY_TYPE, replyId: 'qr-timeout-1', kind: 'prompt', sessionId: 'sess-1', text: 'hello' })
	const reply = await qr.next()
	const elapsed = Date.now() - started
	assert.equal(reply.type, QUICK_REPLY_RESULT_TYPE)
	assert.equal(reply.ok, false)
	assert.equal(reply.replyId, 'qr-timeout-1')
	assert.equal(reply.error.code, 'narwal/quick-reply-timeout')
	assert.ok(elapsed >= 11_000 && elapsed < 16_000, `expected ~12s timeout, got ${elapsed}ms`)
	await qr.closed
	assert.equal(env.calls.attach, 0)
})
