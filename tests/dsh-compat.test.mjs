import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const PROFILE_HOME = mkdtempSync(join(tmpdir(), 'narwal-dsh-compat-'))
process.env.NARWAL_PROFILE_HOME = PROFILE_HOME
after(() => { rmSync(PROFILE_HOME, { recursive: true, force: true }) })

async function freePort() {
	const server = createServer()
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const { port } = server.address()
	await new Promise(done => server.close(done))
	return port
}

function createMinimalCtx({
	dshVersion = '0.2.1-rc.1',
	hasCreatePeer = true,
	hasInvoke = true,
	hasPendingRemoteEvents = true,
	hasSubprocess = true,
	hasModelController = false,
	hasMaidServices = false,
	invokeHandler,
} = {}) {
	const services = new Map()
	const connection = hasCreatePeer
		? { createPeer: () => ({ dispose() {} }), createSharedFetchHandler: () => async () => ({ ok: true }) }
		: {}
	const typertGateway = {
		...(hasInvoke ? { invoke: invokeHandler ?? (async () => ({ ok: true })) } : {}),
		...(hasPendingRemoteEvents ? { getPendingRemoteEvents: () => [] } : {}),
		onRemoteEvent: () => () => {},
	}
	services.set('dshVersion', dshVersion)
	services.set('connection', connection)
	services.set('typertGateway', typertGateway)
	services.set('profileContext', { dir: PROFILE_HOME })
	services.set('webServer', { register: () => () => {}, port: 3000 })
	if (hasSubprocess) services.set('subprocess', { spawnTerminal: async () => ({}) })
	if (hasModelController) services.set('modelController', {})
	if (hasMaidServices) {
		for (const key of ['agents', 'sessions', 'sessionController', 'sessionPersistence', 'sessionQuery', 'tools', 'systemPrompt', 'workspaceRegistry']) {
			services.set(key, {})
		}
	}
	return {
		dshVersion,
		connection,
		typertGateway,
		profileContext: services.get('profileContext'),
		webServer: services.get('webServer'),
		get: key => services.get(key),
		on: () => () => {},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		inject: () => ({ dispose: async () => {}, await: async () => {} }),
	}
}

function makeBridgeAndDevice(ctx, { invoke, hostIncompatible = false, maidIncompatible = false } = {}) {
	const sent = []
	const bridge = {
		ctx,
		stopping: false,
		dshVersion: ctx.dshVersion,
		pluginVersion: '0.6.6',
		hostIncompatible,
		maidIncompatible,
		deps: { invoke: invoke ?? ctx.typertGateway.invoke },
		devices: new Map(),
		send: (_device, frame) => sent.push(frame),
		trackMaidRequest: task => task,
	}
	const device = {
		sessionId: 'dev-1',
		tokenId: 'tok-1',
		transport: 'direct',
		peer: { id: 'peer-1' },
		active: true,
		disposed: false,
		activityRevision: 1,
		streams: new Map(),
		pendingUnsub: new Set(),
	}
	return { bridge, device, sent }
}

test('DSH 0.2.1-rc.1 (missing getPendingRemoteEvents) routes session/modelCatalog directly and reports healthy core capabilities', async () => {
	const { probeDshCapabilities } = await import('../dsh-compat.js')
	const { handleDeviceFrame } = await import('../bridge-rpc.js')
	const calls = []
	const ctx = createMinimalCtx({
		dshVersion: '0.2.1-rc.1',
		hasPendingRemoteEvents: false,
		hasModelController: false,
		invokeHandler: async req => {
			calls.push(`${req.namespace}/${req.method}`)
			return { providers: [{ id: 'deepseek' }] }
		},
	})
	const caps = probeDshCapabilities(ctx, { transport: 'direct', maidReady: true })
	assert.deepEqual(caps, {
		remoteTerminal: true,
		modelCatalog: true,
		maid: true,
		workspaceCreate: true,
		userQuestions: true,
	})
	const { bridge, device, sent } = makeBridgeAndDevice(ctx)
	handleDeviceFrame(bridge, device, { id: 'r1', ns: 'session', method: 'modelCatalog', args: {} })
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(calls, ['session/modelCatalog'])
	assert.equal(sent[0].ok, true)
	assert.deepEqual(sent[0].value, { providers: [{ id: 'deepseek' }] })
})

test('DSH 0.2.3-alpha.4 shims session/modelCatalog to models/catalog via modelController and via method-not-found fallback', async () => {
	const { handleDeviceFrame } = await import('../bridge-rpc.js')

	// Case 1: modelController service present -> calls models/catalog directly
	const callsA = []
	const ctxA = createMinimalCtx({
		dshVersion: '0.2.3-alpha.4',
		hasModelController: true,
		invokeHandler: async req => {
			callsA.push(`${req.namespace}/${req.method}`)
			return { providers: [{ id: 'v2-models' }] }
		},
	})
	const a = makeBridgeAndDevice(ctxA)
	handleDeviceFrame(a.bridge, a.device, { id: 'r2', ns: 'session', method: 'modelCatalog', args: {} })
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(callsA, ['models/catalog'])
	assert.equal(a.sent[0].ok, true)
	assert.deepEqual(a.sent[0].value, { providers: [{ id: 'v2-models' }] })

	// Case 2: modelController absent on ctx, session/modelCatalog returns unknown method -> falls back to models/catalog
	const callsB = []
	const ctxB = createMinimalCtx({
		dshVersion: '0.2.3-alpha.4',
		hasModelController: false,
		invokeHandler: async req => {
			callsB.push(`${req.namespace}/${req.method}`)
			if (req.namespace === 'session') throw Object.assign(new Error('Unknown method session/modelCatalog'), { code: 'METHOD_NOT_FOUND' })
			return { providers: [{ id: 'fallback-models' }] }
		},
	})
	const b = makeBridgeAndDevice(ctxB)
	handleDeviceFrame(b.bridge, b.device, { id: 'r3', ns: 'session', method: 'modelCatalog', args: {} })
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(callsB, ['session/modelCatalog', 'models/catalog'])
	assert.equal(b.sent[0].ok, true)
	assert.deepEqual(b.sent[0].value, { providers: [{ id: 'fallback-models' }] })

	// Case 3: both missing -> structured narwal/dsh-upgrade-required
	const ctxC = createMinimalCtx({
		dshVersion: '0.2.0-rc.2',
		hasModelController: false,
		invokeHandler: async () => { throw Object.assign(new Error('Method not found'), { code: 'UNKNOWN_METHOD' }) },
	})
	const c = makeBridgeAndDevice(ctxC)
	handleDeviceFrame(c.bridge, c.device, { id: 'r4', ns: 'session', method: 'modelCatalog', args: {} })
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(c.sent[0].ok, false)
	assert.equal(c.sent[0].error.code, 'narwal/dsh-upgrade-required')
	assert.deepEqual(c.sent[0].error.details, {
		feature: 'modelCatalog',
		currentDshVersion: '0.2.0-rc.2',
		minDshVersion: '0.2.1-rc.1',
	})
})

test('Missing subprocess or workspace/create returns narwal/dsh-upgrade-required', async () => {
	const { handleDeviceFrame } = await import('../bridge-rpc.js')
	const ctx = createMinimalCtx({
		dshVersion: '0.2.0-rc.1',
		hasSubprocess: false,
		invokeHandler: async () => { throw new Error('Unknown method workspace/create') },
	})
	const { bridge, device, sent } = makeBridgeAndDevice(ctx)
	handleDeviceFrame(bridge, device, { id: 'r5', ns: 'narwal', method: 'openRemoteTerminal', args: { cols: 80, rows: 24 } })
	handleDeviceFrame(bridge, device, { id: 'r6', ns: 'workspace', method: 'create', args: { path: '/tmp' } })
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(sent[0].error.code, 'narwal/dsh-upgrade-required')
	assert.equal(sent[0].error.details.feature, 'remoteTerminal')
	assert.equal(sent[1].error.code, 'narwal/dsh-upgrade-required')
	assert.equal(sent[1].error.details.feature, 'workspaceCreate')
})

test('Maid optional degradation: core bridge boots cleanly when Maid host services are absent', async t => {
	const ws = await import('ws')
	const { start, helloCapabilities } = await import('../impl.js')
	const { handleDeviceFrame } = await import('../bridge-rpc.js')
	const port = await freePort()
	const ctx = createMinimalCtx({ dshVersion: '0.2.1-rc.5', hasMaidServices: false })
	const handle = await start(ctx, { port }, { ws, maid: null, version: '0.6.6', updates: null })
	t.after(() => handle.stop())

	assert.equal(handle.bridge.hostIncompatible, false)
	assert.equal(handle.bridge.maidIncompatible, true)
	const caps = helloCapabilities(handle.bridge, 'direct')
	assert.equal(caps.dshVersion, '0.2.1-rc.5')
	assert.equal(caps.pluginVersion, '0.6.6')
	assert.equal(caps.minDshVersion, '0.2.1-rc.1')
	assert.equal(caps.dshCapabilities.maid, false)
	assert.equal(caps.dshCapabilities.remoteTerminal, true)

	const res = await fetch(`http://127.0.0.1:${port}/stats`)
	assert.equal(res.status, 200)
	const stats = await res.json()
	assert.equal(stats.compat.hostIncompatible, false)
	assert.deepEqual(stats.compat.degradedFeatures, ['maid'])

	const sent = []
	const fakeBridge = { ...handle.bridge, send: (_d, frame) => sent.push(frame), trackMaidRequest: x => x }
	const device = { sessionId: 'd1', tokenId: 't1', transport: 'direct', peer: { id: 'p1' }, active: true, disposed: false, activityRevision: 1, streams: new Map(), pendingUnsub: new Set() }
	handleDeviceFrame(fakeBridge, device, { id: 'r7', ns: 'narwal', method: 'getMaid', args: {} })
	handleDeviceFrame(fakeBridge, device, { id: 'r8', ns: 'narwal', method: 'getMaidProfile', args: {} })
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(sent[0].ok, true)
	assert.equal(sent[0].value.kind, 'unavailable')
	assert.equal(sent[0].value.reason, 'dsh-upgrade-required')
	assert.equal(sent[1].ok, false)
	assert.equal(sent[1].error.code, 'narwal/dsh-upgrade-required')
	assert.equal(sent[1].error.details.feature, 'maid')
})

test('DSH <= 0.2.0 floor self-check: boots degraded upgrade-notice mode and returns narwal/dsh-upgrade-required', async t => {
	const ws = await import('ws')
	const { start, helloCapabilities } = await import('../impl.js')
	const { handleDeviceFrame } = await import('../bridge-rpc.js')
	const port = await freePort()
	const ctx = createMinimalCtx({ dshVersion: '0.2.0-rc.2', hasCreatePeer: false, hasInvoke: false, hasSubprocess: false })
	const handle = await start(ctx, { port }, { ws, maid: null, version: '0.6.6', updates: null })
	t.after(() => handle.stop())

	assert.equal(handle.bridge.hostIncompatible, true)
	const caps = helloCapabilities(handle.bridge, 'direct')
	assert.equal(caps.hostIncompatible, true)
	assert.equal(caps.minDshVersion, '0.2.1-rc.1')
	assert.deepEqual(caps.dshCapabilities, {
		remoteTerminal: false,
		modelCatalog: false,
		maid: false,
		workspaceCreate: false,
		userQuestions: false,
	})

	const res = await fetch(`http://127.0.0.1:${port}/stats`)
	const stats = await res.json()
	assert.equal(stats.compat.hostIncompatible, true)
	assert.deepEqual(stats.compat.degradedFeatures, ['core'])

	const sent = []
	const fakeBridge = { ...handle.bridge, send: (_d, frame) => sent.push(frame) }
	const device = { sessionId: 'd2', tokenId: 't2', transport: 'direct', peer: null, active: true, disposed: false, activityRevision: 1, streams: new Map(), pendingUnsub: new Set() }
	handleDeviceFrame(fakeBridge, device, { id: 'r9', ns: 'session', method: 'list', args: {} })
	assert.equal(sent[0].ok, false)
	assert.equal(sent[0].error.code, 'narwal/dsh-upgrade-required')
	assert.equal(sent[0].error.details.feature, 'core')
	assert.equal(sent[0].error.details.currentDshVersion, '0.2.0-rc.2')
	assert.equal(sent[0].error.details.minDshVersion, '0.2.1-rc.1')
})
