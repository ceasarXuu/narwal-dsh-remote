import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createPushNotifications, listenForPushRequests } from '../push-notifications.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000) {
	const start = Date.now()
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
		await delay(10)
	}
}

test('global Live Activity pushes running, waiting, and completed updates via v2 sink', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-live-global-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))

	const deliveries = []
	let nextStatus = 204
	const server = createServer(async (req, res) => {
		let raw = ''
		for await (const chunk of req) raw += chunk
		deliveries.push({
			method: req.method,
			url: req.url,
			auth: req.headers.authorization,
			body: raw ? JSON.parse(raw) : undefined,
		})
		res.statusCode = nextStatus
		res.end()
	})
	await once(server.listen(0, '127.0.0.1'), 'listening')
	t.after(() => server.close())
	const { port } = server.address()

	const sessionMap = new Map([
		['s1', { id: 's1', updatedAt: 200, header: { origin: 'chat' } }],
		['s2', { id: 's2', updatedAt: 100, header: { origin: 'chat' } }],
	])
	const agentStatus = new Map([
		['s1', 'running'],
		['s2', 'running'],
	])
	const titles = new Map([
		['s1', 'Build feature'],
		['s2', 'Run tests'],
	])
	const workspaces = [{ title: 'Narwal', sessionIds: ['s1', 's2'] }]
	const ctx = {
		get(name) {
			if (name === 'sessions') return { get: id => sessionMap.get(id), list: () => [...sessionMap.values()] }
			if (name === 'agents') return { get: id => ({ status: agentStatus.get(id) ?? 'idle' }) }
			if (name === 'workspaceRegistry') return { archivedSessionIds: [], list: () => workspaces }
			if (name === 'sessionProjections') return {
				snapshot: session => ({ values: { title: titles.get(session.id), userQuestions: { active: [] }, inbox: {} } }),
			}
			return null
		},
	}

	const listeners = new Map()
	const push = createPushNotifications({
		ctx,
		store: { dir },
		log: { warn() {} },
		relayV2: { pairings: { paired: id => id === 'pair-1', list: () => [{ id: 'pair-1', phoneKey: 'k' }] } },
	})
	assert.ok(push)
	t.after(() => push.close())
	listenForPushRequests({ ctx, stopping: false, devices: new Map(), send() {}, push }, (event, fn) => {
		listeners.set(event, fn)
	})

	const device = { tokenId: 'pair-1', transport: 'lan', peer: {}, active: true }
	const sink = {
		url: `http://127.0.0.1:${port}`,
		binding: 'a'.repeat(32),
		token: 'b'.repeat(64),
		seal: 'c'.repeat(64),
		previewKey: 'd'.repeat(64),
	}
	assert.equal(push.handle(device, 'setPushSink', { sink }), true)

	const activityId = 'e'.repeat(32)
	const tracked = await push.handle(device, 'trackLiveActivity', {
		activityId,
		sessionId: '__global__',
		mode: 'global',
		managedByPhone: true,
		version: 100,
		language: 'zh',
		preview: true,
	})
	assert.equal(tracked.state, 'running')
	assert.equal(tracked.pending, 0)

	// Wait for debounced initial global running delivery.
	await waitFor(() => deliveries.length >= 1, 2000)
	assert.equal(deliveries.length, 1)
	assert.equal(deliveries[0].method, 'POST')
	assert.equal(deliveries[0].url, `/v1/bindings/${'a'.repeat(32)}/activity/deliveries`)
	assert.equal(deliveries[0].auth, `Bearer ${'b'.repeat(64)}`)
	assert.equal(deliveries[0].body.activityId, activityId)
	assert.equal(deliveries[0].body.state, 'running')
	assert.equal(deliveries[0].body.pending, 0)
	assert.equal(deliveries[0].body.workspace, '2 个任务运行中')
	assert.equal(deliveries[0].body.title, 'Build feature')
	assert.match(deliveries[0].body.summary, /Run tests/)

	// Trigger a user question on s2 -> waiting overrides running.
	let resolveQuestion
	const questionPromise = listeners.get('user-questions/request')(
		{
			agent: { session: sessionMap.get('s2') },
			wait: { callId: 'call-1' },
			questions: [{ id: 'q1', question: 'Allow deploy?' }],
		},
		() => new Promise(resolve => { resolveQuestion = resolve }),
	)
	await waitFor(() => deliveries.length >= 2, 2000)
	assert.equal(deliveries.length, 2)
	assert.equal(deliveries[1].body.state, 'waiting')
	assert.equal(deliveries[1].body.pending, 1)
	assert.equal(deliveries[1].body.title, 'Run tests')
	assert.equal(deliveries[1].body.summary, 'Allow deploy?')

	// Resolve question and finish both tasks -> emits completed and clears watch.
	resolveQuestion()
	await questionPromise
	agentStatus.set('s1', 'idle')
	agentStatus.set('s2', 'idle')
	listeners.get('session/event')(sessionMap.get('s1'), {
		type: 'turn/end',
		data: { turn: 1, reason: { kind: 'completed' } },
	})
	await waitFor(() => deliveries.length >= 3 && !push.activities.has('pair-1'), 2000)
	assert.equal(deliveries.length, 3)
	assert.equal(deliveries[2].body.state, 'completed')
	assert.equal(deliveries[2].body.pending, 0)
	assert.equal(push.activities.has('pair-1'), false)
})

test('global Live Activity clears watch cleanly on 410 Gone', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-live-gone-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))

	const server = createServer((req, res) => {
		res.statusCode = 410
		res.end()
	})
	await once(server.listen(0, '127.0.0.1'), 'listening')
	t.after(() => server.close())
	const { port } = server.address()

	const s1 = { id: 's1', updatedAt: 100, header: { origin: 'chat' } }
	const ctx = {
		get(name) {
			if (name === 'sessions') return { get: () => s1, list: () => [s1] }
			if (name === 'agents') return { get: () => ({ status: 'running' }) }
			if (name === 'workspaceRegistry') return { archivedSessionIds: [], list: () => [] }
			if (name === 'sessionProjections') return { snapshot: () => ({ values: { title: 'Task' } }) }
			return null
		},
	}

	const push = createPushNotifications({
		ctx,
		store: { dir },
		log: { warn() {} },
		relayV2: { pairings: { paired: id => id === 'pair-1', list: () => [{ id: 'pair-1', phoneKey: 'k' }] } },
	})
	t.after(() => push.close())

	const device = { tokenId: 'pair-1', transport: 'lan', peer: {}, active: true }
	push.handle(device, 'setPushSink', {
		sink: {
			url: `http://127.0.0.1:${port}`,
			binding: 'a'.repeat(32),
			token: 'b'.repeat(64),
			seal: 'c'.repeat(64),
		},
	})
	await push.handle(device, 'trackLiveActivity', {
		activityId: 'f'.repeat(32),
		sessionId: '__global__',
		mode: 'global',
		managedByPhone: true,
		version: 1,
		language: 'en',
		preview: true,
	})
	await waitFor(() => !push.activities.has('pair-1'), 2000)
	assert.equal(push.activities.has('pair-1'), false)
})
