import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { handleCodeReviewRpc } from '../code-review.js'
import { handleDeviceFrame } from '../bridge-rpc.js'
import { buildCompatSnapshot, invokeSessionPageCompat, invokeSessionSearchCompat, isMethodNotFoundError, probeDshCapabilities } from '../dsh-compat.js'
import { createWorkspaceBranchIndex } from '../github-projects/branch-index.js'
import { createProjectEvidence } from '../maid/host/project-evidence.js'
import { createRuntime } from '../maid/host/runtime.js'
import { handleWatchAction } from '../watch-companion-rpc.js'

function makeError(code, message) {
	const err = new Error(message)
	err.code = code
	return err
}

test('package.json declares 0.6.47 and DSH <0.5.0-0 range for 0.4.0-alpha.2', () => {
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	assert.equal(pkg.version, '0.6.47')
	assert.equal(pkg.engines?.dsh, '>=0.2.1-rc.1 <0.5.0-0')
	for (const dep of [
		'@deepseek-ai/dsh-deepseek-auth',
		'@deepseek-ai/dsh-storage-domain',
		'@deepseek-ai/dsh-tools',
	]) {
		assert.equal(pkg.peerDependencies?.[dep], '>=0.2.1-rc.1 <0.5.0-0', dep)
	}
})

test('code-review prefers worktreeUi namespace on DSH 0.4.0 for getWorktreeBases and requestWorktree', async () => {
	const calls = []
	const deps = {
		invoke: async req => {
			calls.push(req)
			if (req.namespace === 'worktreeUi' && req.method === 'worktreeBases') {
				return { current: 'main', local: ['main'], remotes: [] }
			}
			if (req.namespace === 'worktreeUi' && req.method === 'requestWorktree') {
				return { ok: true }
			}
			throw new Error(`unexpected call ${req.namespace}/${req.method}`)
		},
	}

	const bases = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p1',
		method: 'getWorktreeBases',
		args: { sessionId: 'sess-1', query: 'ma' },
	})
	assert.deepEqual(bases, { kind: 'ok', result: { current: 'main', local: ['main'], remotes: [] } })

	const reqRes = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p1',
		method: 'requestWorktree',
		args: { sessionId: 'sess-1', from: 'main', name: 'feat/test' },
	})
	assert.deepEqual(reqRes, { kind: 'ok', result: { ok: true } })

	assert.deepEqual(
		calls.map(c => `${c.namespace}/${c.method}`),
		['worktreeUi/worktreeBases', 'worktreeUi/requestWorktree'],
	)
})

test('code-review falls back to forgePanel when worktreeUi is unavailable (DSH 0.3.x)', async () => {
	const calls = []
	const deps = {
		invoke: async req => {
			calls.push(`${req.namespace}/${req.method}`)
			if (req.namespace === 'worktreeUi') {
				throw makeError('gateway/unknown-namespace', 'worktreeUi not found')
			}
			if (req.namespace === 'forgePanel' && req.method === 'worktreeBases') {
				return { current: 'dev', local: ['dev'], remotes: [] }
			}
			if (req.namespace === 'forgePanel' && req.method === 'requestWorktree') {
				return { created: false }
			}
			throw new Error(`unexpected call ${req.namespace}/${req.method}`)
		},
	}

	const bases = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p2',
		method: 'getWorktreeBases',
		args: { sessionId: 'sess-2', query: '' },
	})
	assert.deepEqual(bases, { kind: 'ok', result: { current: 'dev', local: ['dev'], remotes: [] } })

	const reqRes = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p2',
		method: 'requestWorktree',
		args: { sessionId: 'sess-2', from: null, name: 'fix/legacy' },
	})
	assert.deepEqual(reqRes, { kind: 'ok', result: { created: false } })

	assert.deepEqual(calls, [
		'worktreeUi/worktreeBases',
		'forgePanel/worktreeBases',
		'worktreeUi/requestWorktree',
		'forgePanel/requestWorktree',
	])
})

test('code-review normalizes worktreeUi error codes to forgePanel equivalents with causeCode', async () => {
	for (const suffix of ['branch-exists', 'not-a-checkout', 'restore-failed']) {
		const deps = {
			invoke: async () => {
				throw makeError(`worktreeUi/${suffix}`, `boom ${suffix}`)
			},
		}
		await assert.rejects(
			() => handleCodeReviewRpc({
				ctx: {},
				deps,
				peer: 'p3',
				method: 'requestWorktree',
				args: { sessionId: 'sess-3', from: 'main', name: 'x' },
			}),
			err => {
				assert.equal(err.code, `forgePanel/${suffix}`)
				assert.equal(err.details?.causeCode, `worktreeUi/${suffix}`)
				return true
			},
		)
	}
})

test('maid project-evidence and runtime support DSH 0.4.0 environments.mainDirectory and legacy workspace.path', async () => {
	const dirs = new Map([['env-1', '/tmp/narwal-v4-ws']])
	const workspaceRegistry = {
		environments: {
			mainDirectory: id => dirs.get(id),
		},
		list: () => [
			{ id: 'ws-v4', title: '', defaultEnvironmentId: 'env-1', sessionIds: [] },
			{ id: 'ws-v3', title: '', path: '/tmp/narwal-v3-ws', sessionIds: [] },
			{ id: 'ws-empty', title: '', sessionIds: [] },
		],
	}
	const store = {
		read: () => ({ sessionId: 'maid-main', tasks: [] }),
	}
	const ctx = { workspaceRegistry, logger: { warn() {} } }

	const evidence = createProjectEvidence(ctx, store)
	const scanned = await evidence.scan()
	assert.deepEqual(
		scanned.map(p => ({ id: p.id, title: p.title, path: p.path })),
		[
			{ id: 'ws-v4', title: '/tmp/narwal-v4-ws', path: '/tmp/narwal-v4-ws' },
			{ id: 'ws-v3', title: '/tmp/narwal-v3-ws', path: '/tmp/narwal-v3-ws' },
			{ id: 'ws-empty', title: 'ws-empty', path: '' },
		],
	)

	const runtime = createRuntime(ctx, { store, persona: {}, memory: {}, profile: {} })
	assert.deepEqual(runtime.workspaces(), [
		{ id: 'ws-v4', title: '/tmp/narwal-v4-ws' },
		{ id: 'ws-v3', title: '/tmp/narwal-v3-ws' },
		{ id: 'ws-empty', title: 'ws-empty' },
	])
})

test('github-projects branch-index resolves workspace directories from DSH 0.4.0 environments and legacy path', async () => {
	const seenDirs = []
	const registry = {
		environments: {
			mainDirectory: id => (id === 'env-a' ? '/repo/v4-app' : undefined),
		},
		list: () => [
			{ id: 'w-v4', defaultEnvironmentId: 'env-a' },
			{ id: 'w-v3', path: '/repo/v3-app' },
		],
	}
	const index = createWorkspaceBranchIndex({
		getRegistry: () => registry,
		reader: {
			async read(directories) {
				seenDirs.push(...directories)
				return {
					'/repo/v4-app': { path: '/repo/v4-app', repo: true, branch: 'main', detached: false, commit: 'abc123', readAt: '2026-12-23T00:00:00Z' },
					'/repo/v3-app': { path: '/repo/v3-app', repo: true, branch: 'dev', detached: false, commit: 'def456', readAt: '2026-12-23T00:00:00Z' },
				}
			},
		},
	})
	const snap = await index.read()
	assert.deepEqual(seenDirs, ['/repo/v4-app', '/repo/v3-app'])
	assert.equal(snap.workspaces['w-v4']?.branch, 'main')
	assert.equal(snap.workspaces['w-v4']?.path, '/repo/v4-app')
	assert.equal(snap.workspaces['w-v3']?.branch, 'dev')
	assert.equal(snap.workspaces['w-v3']?.path, '/repo/v3-app')
})

test('isMethodNotFoundError recognizes DSH gateway unavailable codes', () => {
	assert.equal(isMethodNotFoundError(makeError('gateway/invocation-unavailable', 'no active Remote method exports this endpoint')), true)
	assert.equal(isMethodNotFoundError(makeError('gateway/method-unavailable', 'method missing')), true)
	assert.equal(isMethodNotFoundError(makeError('gateway/definition-unavailable', 'def missing')), true)
	assert.equal(isMethodNotFoundError(makeError('gateway/lookup-not-found', 'lookup missing')), true)
	assert.equal(isMethodNotFoundError(makeError('session/not-found', 'session missing')), false)
})

test('invokeSessionPageCompat routes session/page to session/events on DSH 0.4.x and caches selection', async () => {
	// 1. Unknown version falls back on gateway/invocation-unavailable and caches 'events'
	const fallbackCalls = []
	const bridgeFallback = {
		deps: {
			invoke: async req => {
				fallbackCalls.push(`${req.namespace}/${req.method}`)
				if (req.method === 'page') throw makeError('gateway/invocation-unavailable', 'no active Remote method exports this endpoint')
				return { cursor: 5, records: [] }
			},
		},
	}
	assert.deepEqual(await invokeSessionPageCompat(bridgeFallback, 'p1', { request: { address: { kind: 'session', sessionId: 's1' } } }), { cursor: 5, records: [] })
	assert.deepEqual(await invokeSessionPageCompat(bridgeFallback, 'p1', { request: { address: { kind: 'session', sessionId: 's1' } } }), { cursor: 5, records: [] })
	assert.equal(bridgeFallback._sessionPageMethod, 'events')
	assert.deepEqual(fallbackCalls, ['session/page', 'session/events', 'session/events'])

	// 2. DSH 0.4.0-alpha.1 calls session/events directly on first attempt
	const v4Calls = []
	const bridgeV4 = {
		dshVersion: '0.4.0-alpha.1',
		deps: {
			invoke: async req => {
				v4Calls.push(`${req.namespace}/${req.method}`)
				return { cursor: 9, records: [] }
			},
		},
	}
	assert.deepEqual(await invokeSessionPageCompat(bridgeV4, 'p2', { request: {} }), { cursor: 9, records: [] })
	assert.deepEqual(v4Calls, ['session/events'])

	// 3. DSH 0.3.0-rc.5 stays on session/page
	const v3Calls = []
	const bridgeV3 = {
		dshVersion: '0.3.0-rc.5',
		deps: {
			invoke: async req => {
				v3Calls.push(`${req.namespace}/${req.method}`)
				return { cursor: 3, records: [] }
			},
		},
	}
	assert.deepEqual(await invokeSessionPageCompat(bridgeV3, 'p3', { request: {} }), { cursor: 3, records: [] })
	assert.deepEqual(v3Calls, ['session/page'])
})

test('bridge-rpc and watch-companion-rpc handle session/page on DSH 0.4.0-alpha.1 exporting only session/events', async () => {
	const seen = []
	const sampleRecords = [
		{ type: 'event', event: { seq: 1, type: 'user/message', time: 100, data: { content: [{ type: 'text', text: 'hi' }] } } },
		{ type: 'event', event: { seq: 2, type: 'assistant/message', time: 200, data: { message: { content: [{ type: 'text', text: 'hello' }] } } } },
	]
	const bridge = {
		dshVersion: '0.4.0-alpha.1',
		stopping: false,
		ctx: {},
		deps: {
			createPeer: () => ({ principal: { kind: 'owner' }, dispose() {} }),
			invoke: async req => {
				seen.push(`${req.namespace}/${req.method}`)
				if (req.namespace === 'session' && req.method === 'page') {
					throw makeError('gateway/invocation-unavailable', 'no active Remote method exports this endpoint')
				}
				if (req.namespace === 'session' && req.method === 'events') {
					return { cursor: 2, records: sampleRecords }
				}
				throw new Error(`unexpected ${req.namespace}/${req.method}`)
			},
		},
		send(dev, payload) { dev.sent.push(payload) },
	}
	const device = {
		active: true,
		disposed: false,
		peer: { principal: { kind: 'owner' } },
		tokenId: 't1',
		streams: new Map(),
		pendingUnsub: new Set(),
		socket: { readyState: 1, send(raw) { device.sent.push(JSON.parse(raw)) } },
		sent: [],
	}
	// Raw session/page
	handleDeviceFrame(bridge, device, JSON.stringify({ id: 'r1', ns: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 's1' } } } }))
	// Transcript summary session/page
	handleDeviceFrame(bridge, device, JSON.stringify({ id: 'r2', ns: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 's1' } }, narwalTranscript: { mode: 'summary' } } }))
	await new Promise(resolve => setTimeout(resolve, 25))
	const r1 = device.sent.find(m => m.id === 'r1')
	const r2 = device.sent.find(m => m.id === 'r2')
	assert.equal(r1?.ok, true)
	assert.equal(r2?.ok, true)
	assert.equal(r1?.value?.cursor, 2)

	// Watch companion watch/messages
	const watchRes = await handleWatchAction({
		bridge,
		pairId: 'p1',
		scopes: ['read'],
		request: { action: 'watch/messages', sessionId: 's1', maxMessages: 10 },
		stillPaired: () => true,
		isOpen: () => true,
	})
	assert.equal(watchRes.ok, true)
	assert.ok(seen.length >= 3 && seen.every(ep => ep === 'session/events'))
})

function makeStreamHandle(frames, onDispose) {
	let idx = 0
	let returned = false
	const handle = {
		[Symbol.asyncIterator]() { return handle },
		async next() {
			if (returned || idx >= frames.length) return { done: true, value: undefined }
			const value = frames[idx++]
			return { done: false, value }
		},
		async return() {
			returned = true
			return { done: true, value: undefined }
		},
		dispose() {
			onDispose?.()
		},
	}
	return handle
}

test('invokeSessionSearchCompat routes session/search to session/searchStream on DSH 0.4.0-alpha.2+', async () => {
	const calls = []
	let disposed = 0
	const bridge = {
		dshVersion: '0.4.0-alpha.2',
		deps: {
			invoke: async req => {
				calls.push({ kind: 'invoke', req })
				throw new Error('should not invoke unary session/search on 0.4.0-alpha.2')
			},
			stream: async req => {
				calls.push({ kind: 'stream', req })
				return makeStreamHandle([
					{ type: 'matches', items: [{ sessionId: 's1', field: 'title', snippet: 'hit 1', highlights: [{ start: 0, end: 3 }] }] },
					{ type: 'matches', items: [{ sessionId: 's2', field: 'response', snippet: 'hit 2', highlights: [] }] },
					{ type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } },
					{ type: 'matches', items: [{ sessionId: 's3', field: 'title', snippet: 'ignored after done', highlights: [] }] },
				], () => { disposed += 1 })
			},
		},
	}
	const result = await invokeSessionSearchCompat(bridge, 'p1', { request: { query: 'needle' } })
	assert.deepEqual(result, {
		items: [
			{ sessionId: 's1', field: 'title', snippet: 'hit 1', highlights: [{ start: 0, end: 3 }] },
			{ sessionId: 's2', field: 'response', snippet: 'hit 2', highlights: [] },
		],
		hasMore: true,
		available: true,
		complete: false,
		progress: { state: 'indexing' },
	})
	assert.equal(disposed, 1)
	assert.equal(bridge._sessionSearchMethod, 'searchStream')
	assert.equal(calls.length, 1)
	assert.equal(calls[0].kind, 'stream')
	assert.equal(calls[0].req.namespace, 'session')
	assert.equal(calls[0].req.method, 'searchStream')
	assert.deepEqual(calls[0].req.args, { request: { query: 'needle', archived: 'include' } })

	// Preserves explicit archived option from caller
	await invokeSessionSearchCompat(bridge, 'p1', { request: { query: 'needle', archived: 'exclude' } })
	assert.deepEqual(calls[1].req.args, { request: { query: 'needle', archived: 'exclude' } })
	await invokeSessionSearchCompat(bridge, 'p1', { request: { query: 'needle', archived: 'only' } })
	assert.deepEqual(calls[2].req.args, { request: { query: 'needle', archived: 'only' } })
})

test('invokeSessionSearchCompat falls back from session/search to session/searchStream and caches selection', async () => {
	const seen = []
	const bridgeUnknown = {
		deps: {
			invoke: async req => {
				seen.push(`invoke:${req.namespace}/${req.method}`)
				throw makeError('gateway/invocation-unavailable', 'no active Remote method exports this endpoint')
			},
			stream: async req => {
				seen.push(`stream:${req.namespace}/${req.method}`)
				return makeStreamHandle([
					{ type: 'matches', items: [{ sessionId: 's9', field: 'title', snippet: 'found', highlights: [] }] },
					{ type: 'done', hasMore: false, available: true, complete: true },
				])
			},
		},
	}
	const first = await invokeSessionSearchCompat(bridgeUnknown, 'p1', { request: { query: 'abc' } })
	const second = await invokeSessionSearchCompat(bridgeUnknown, 'p1', { request: { query: 'def' } })
	assert.equal(first.items.length, 1)
	assert.equal(second.items.length, 1)
	assert.equal(bridgeUnknown._sessionSearchMethod, 'searchStream')
	assert.deepEqual(seen, [
		'invoke:session/search',
		'stream:session/searchStream',
		'stream:session/searchStream',
	])
})

test('invokeSessionSearchCompat keeps unary session/search on DSH 0.4.0-alpha.1 and 0.3.0-rc.5', async () => {
	for (const version of ['0.4.0-alpha.1', '0.3.0-rc.5']) {
		const seen = []
		const bridge = {
			dshVersion: version,
			deps: {
				invoke: async req => {
					seen.push(`invoke:${req.namespace}/${req.method}`)
					return { items: [{ sessionId: 's1', snippet: 'legacy' }], hasMore: false }
				},
				stream: async () => {
					seen.push('stream:unexpected')
					throw new Error('should not call stream on older DSH')
				},
			},
		}
		const res = await invokeSessionSearchCompat(bridge, 'p1', { request: { query: 'old' } })
		assert.deepEqual(res, { items: [{ sessionId: 's1', snippet: 'legacy' }], hasMore: false })
		assert.equal(bridge._sessionSearchMethod, 'search')
		assert.deepEqual(seen, ['invoke:session/search'])
	}
})

test('invokeSessionSearchCompat propagates non-method-not-found errors without fallback', async () => {
	let streamCalled = false
	const bridge = {
		dshVersion: '0.3.0-rc.5',
		deps: {
			invoke: async () => {
				throw makeError('session/unavailable', 'search index busy')
			},
			stream: async () => {
				streamCalled = true
				return makeStreamHandle([])
			},
		},
	}
	await assert.rejects(
		() => invokeSessionSearchCompat(bridge, 'p1', { request: { query: 'x' } }),
		err => err.code === 'session/unavailable',
	)
	assert.equal(streamCalled, false)
})

test('handleDeviceFrame bridges unary session/search via invokeSessionSearchCompat on DSH 0.4.0-alpha.2', async () => {
	const bridge = {
		dshVersion: '0.4.0-alpha.2',
		stopping: false,
		ctx: {},
		deps: {
			invoke: async () => {
				throw new Error('should not invoke unary session/search')
			},
			stream: async req => {
				assert.equal(req.namespace, 'session')
				assert.equal(req.method, 'searchStream')
				assert.deepEqual(req.args, { request: { query: 'needle', archived: 'include' } })
				return makeStreamHandle([
					{ type: 'matches', items: [{ sessionId: 's-1', field: 'title', snippet: 'needle match', highlights: [{ start: 0, end: 6 }] }] },
					{ type: 'done', hasMore: true, available: true, complete: true },
				])
			},
		},
		send(dev, payload) { dev.sent.push(payload) },
	}
	const device = {
		active: true,
		disposed: false,
		peer: { principal: { kind: 'owner' } },
		tokenId: 't1',
		streams: new Map(),
		pendingUnsub: new Set(),
		socket: { readyState: 1, send(raw) { device.sent.push(JSON.parse(raw)) } },
		sent: [],
	}
	handleDeviceFrame(bridge, device, JSON.stringify({
		id: 'i-search',
		ns: 'session',
		method: 'search',
		args: { request: { query: 'needle' } },
	}))
	await new Promise(resolve => setTimeout(resolve, 25))
	const reply = device.sent.find(m => m.id === 'i-search')
	assert.deepEqual(reply, {
		id: 'i-search',
		ok: true,
		value: {
			items: [{ sessionId: 's-1', field: 'title', snippet: 'needle match', highlights: [{ start: 0, end: 6 }] }],
			hasMore: true,
			available: true,
			complete: true,
		},
	})
})

test('probeDshCapabilities and buildCompatSnapshot expose workspaceMultiDir and cuaAccess as optional extensions', () => {
	// Legacy DSH 0.3.x without environments or cuaAccess must NOT report degradedFeatures
	const legacyCtx = {
		dshVersion: '0.3.0-rc.5',
		connection: { createPeer() {} },
		typertGateway: {
			invoke() {},
			onRemoteEvent() {},
			hasMethod: name => name === 'models/catalog' || name === 'workspace/create',
		},
		subprocess: { spawnTerminal() {} },
		workspaceRegistry: { list: () => [] },
		sessionStatus: {},
		maidConversation: {},
		sessions: {},
		sessionController: {},
		sessionPersistence: {},
		sessionQuery: {},
	}
	const legacyCaps = probeDshCapabilities(legacyCtx, { maidReady: true })
	assert.equal(legacyCaps.workspaceMultiDir, false)
	assert.equal(legacyCaps.cuaAccess, false)
	const legacySnap = buildCompatSnapshot({ ctx: legacyCtx, dshVersion: '0.3.0-rc.5', pluginVersion: '0.6.45' })
	assert.deepEqual(legacySnap.degradedFeatures, [])

	// DSH 0.4.0 with workspaceRegistry.environments and cuaAccess service
	const v4Ctx = {
		...legacyCtx,
		dshVersion: '0.4.0-rc.1',
		workspaceRegistry: { list: () => [], environments: { mainDirectory: () => '/tmp' } },
		cuaAccess: {},
	}
	const v4Caps = probeDshCapabilities(v4Ctx, { maidReady: true })
	assert.equal(v4Caps.workspaceMultiDir, true)
	assert.equal(v4Caps.cuaAccess, true)
	const v4Snap = buildCompatSnapshot({ ctx: v4Ctx, dshVersion: '0.4.0-rc.1', pluginVersion: '0.6.45' })
	assert.deepEqual(v4Snap.degradedFeatures, [])
})
