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
		readAloud: false,
		sideChat: false,
		codeReview: false,
		pluginManager: false,
		pluginMarket: false,
		pluginRegistryProbe: false,
		settings: false,
		timeline: false,
		sessionAutoResume: false,
		sessionReadState: false,
		workspaceMultiDir: false,
		cuaAccess: false,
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
	assert.deepEqual(stats.compat.degradedFeatures, ['maid', 'sessionReadState'])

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

test('DSH 0.3.0-rc.1 compatibility: manifest range, catalog shim, tools.getAll, and sessionProjections.getProjectionsFromCache', async () => {
	const { readFileSync } = await import('node:fs')
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	assert.equal(pkg.engines.dsh, '>=0.2.1-rc.1 <0.5.0-0')
	assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], '>=0.2.1-rc.1 <0.5.0-0')
	assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-storage-domain'], '>=0.2.1-rc.1 <0.5.0-0')
	assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-deepseek-auth'], '>=0.2.1-rc.1 <0.5.0-0')

	const { isHostFloorCompatible, probeDshCapabilities } = await import('../dsh-compat.js')
	const { handleDeviceFrame } = await import('../bridge-rpc.js')
	const { attachTools, listAgentToolNames } = await import('../maid/host/tools.js')
	const { createProjectEvidence } = await import('../maid/host/project-evidence.js')

	const calls = []
	const ctx030 = createMinimalCtx({
		dshVersion: '0.3.0-rc.1',
		hasModelController: true,
		hasMaidServices: true,
		invokeHandler: async req => {
			calls.push(`${req.namespace}/${req.method}`)
			return { providers: [{ id: 'dsh-030' }] }
		},
	})
	assert.equal(isHostFloorCompatible(ctx030), true)
	const caps = probeDshCapabilities(ctx030, { transport: 'direct', maidReady: true })
	assert.equal(caps.modelCatalog, true)
	assert.equal(caps.remoteTerminal, true)
	assert.equal(caps.maid, true)

	const { bridge, device, sent } = makeBridgeAndDevice(ctx030)
	handleDeviceFrame(bridge, device, { id: 'r-030', ns: 'session', method: 'modelCatalog', args: {} })
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(calls, ['models/catalog'])
	assert.equal(sent[0].ok, true)
	assert.deepEqual(sent[0].value, { providers: [{ id: 'dsh-030' }] })

	// DSH 0.3.0 removes ctx.tools.definitions(agent) and provides ctx.tools.getAll(agent)
	assert.deepEqual(
		listAgentToolNames({ getAll: () => [{ name: 'bash' }, { name: 'apply_patch' }, { name: 'bash' }] }, { id: 'a1' }),
		['bash', 'apply_patch'],
	)
	assert.deepEqual(
		listAgentToolNames({ definitions: () => [{ name: 'read' }] }, { id: 'a1' }),
		['read'],
	)
	assert.deepEqual(
		listAgentToolNames({ getAll: () => { throw new Error('TOOL_REGISTRY_UNAVAILABLE') } }, { id: 'a1' }),
		[],
	)

	const registered = new Map()
	const fakeAgent = {
		id: 'sess-main',
		session: { header: { cwd: '/tmp' }, snapshotEvents: () => [] },
		ctx: {
			tools: {
				register: tool => { registered.set(tool.name, tool); return () => {} },
				getAll: () => [{ name: 'bash' }, { name: 'apply_patch' }, { name: 'bash' }, { name: 'skill' }],
			},
			systemPrompt: { getSectionOrder: () => 10, section: () => () => {}, context: () => () => {} },
			get: name => name === 'skills'
				? { snapshot: async () => ({ complete: true, skills: [{ name: 'dsh-doc', invocation: { modelInvocable: true } }] }) }
				: undefined,
		},
	}
	const runtimeStub = {
		main: 'sess-main',
		settings: () => ({ sessionMessages: false }),
		persona: { read: () => 'helpful' },
		profile: { read: () => ({ name: 'Orica' }) },
		workspaces: () => [],
		memory: { search: async () => [] },
		schedules: { available: () => false },
		store: { root: '/tmp', read: () => ({ tasks: [], notes: [] }) },
	}
	const disposeTools = attachTools(fakeAgent, runtimeStub, { defineTool: def => def })
	try {
		const capTool = registered.get('maid_capabilities')
		assert.ok(capTool, 'maid_capabilities should be registered')
		const result = await capTool.execute({ query: '' }, { agent: fakeAgent })
		assert.deepEqual(result.tools, ['apply_patch', 'bash', 'skill'])
		assert.deepEqual(result.skills, ['dsh-doc'])
	} finally {
		await disposeTools()
	}

	// DSH 0.3.0 sessionProjections.getProjectionsFromCache supersedes sessionProjectionCache.cachedSnapshot
	const ctxEvidence030 = {
		workspaceRegistry: { list: () => [{ id: 'w1', title: 'W1', path: '/tmp', sessionIds: ['s1'] }] },
		sessions: { get: () => undefined },
		sessionPersistence: { stat: async () => ({ header: { id: 's1' }, revision: 'rev1', eventCount: undefined }) },
		get: name => name === 'sessionProjections'
			? { getProjectionsFromCache: () => ({ values: { title: 'Title 030' }, asOfSeq: 9 }) }
			: undefined,
	}
	const ev030 = createProjectEvidence(ctxEvidence030, { read: () => ({ sessionId: 'main', tasks: [] }) })
	const projects030 = await ev030.scan()
	assert.equal(projects030[0].sources[0].title, 'Title 030')
	assert.equal(projects030[0].sources[0].seq, 10)

	// DSH 0.3.0 sessionProjections.getProjectionsFromCache falls back to lower-format title records
	const ctxEvidence030Legacy = {
		workspaceRegistry: { list: () => [{ id: 'w1', title: 'W1', path: '/tmp', sessionIds: ['s1b'] }] },
		sessions: { get: () => undefined },
		sessionPersistence: { stat: async () => ({ header: { id: 's1b' }, revision: 'rev1b', eventCount: undefined }) },
		get: name => name === 'sessionProjections'
			? {
				getProjectionsFromCache: (_header, keys, options) => {
					if (options?.acceptLowerFormatVersion === true && Array.isArray(keys) && keys.includes('title')) {
						return { values: { title: 'Legacy 02x Title' }, asOfSeq: 3 }
					}
					return undefined
				},
			}
			: undefined,
	}
	const ev030Legacy = createProjectEvidence(ctxEvidence030Legacy, { read: () => ({ sessionId: 'main', tasks: [] }) })
	const projects030Legacy = await ev030Legacy.scan()
	assert.equal(projects030Legacy[0].sources[0].title, 'Legacy 02x Title')
	assert.equal(projects030Legacy[0].sources[0].seq, 4)

	// DSH 0.2.x fallback to sessionProjectionCache.cachedSnapshot remains intact
	const ctxEvidence02x = {
		workspaceRegistry: { list: () => [{ id: 'w1', title: 'W1', path: '/tmp', sessionIds: ['s2'] }] },
		sessions: { get: () => undefined },
		sessionPersistence: { stat: async () => ({ header: { id: 's2' }, revision: 'rev2', eventCount: undefined }) },
		get: name => name === 'sessionProjectionCache'
			? { cachedSnapshot: () => ({ values: { title: 'Title 02x' }, asOfSeq: 4 }) }
			: undefined,
	}
	const ev02x = createProjectEvidence(ctxEvidence02x, { read: () => ({ sessionId: 'main', tasks: [] }) })
	const projects02x = await ev02x.scan()
	assert.equal(projects02x[0].sources[0].title, 'Title 02x')

	// Embedded agent-team handles ctx.tools.getAll without ctx.tools.definitions
	const { registerHooks } = await import('node:module')
	const stubUrl = 'data:text/javascript,' + encodeURIComponent(
		'export const defineDomain = spec => spec; export const domainTable = schema => schema;',
	)
	const storageHook = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === '@deepseek-ai/dsh-storage-domain') {
				return { shortCircuit: true, url: stubUrl }
			}
			return nextResolve(specifier, context)
		},
	})
	let teamMod
	let Context
	try {
		try {
			teamMod = await import('../agent-team/lib/index.js')
		} finally {
			storageHook.deregister?.()
		}
		;({ Context } = await import('@deepseek-ai/cordis'))
	} catch (err) {
		if (err?.code === 'ERR_MODULE_NOT_FOUND' && String(err?.message || '').includes('@deepseek-ai/')) {
			return
		}
		throw err
	}
	const TeamPlugin = teamMod.default
	const makeTable = initial => {
		const map = new Map(initial)
		return {
			entries: () => map.entries(),
			get: key => map.get(key),
			put: async (key, value) => { map.set(key, value) },
			delete: async key => { map.delete(key) },
			update: async (key, updater) => { map.set(key, updater(map.get(key))) },
		}
	}
	const snapshot = {
		team: {
			id: 'team-1',
			revision: 1,
			name: 'T1',
			roles: [{
				id: 'worker-1',
				name: 'Worker',
				kind: 'worker',
				description: 'Worker role',
				models: [],
				maxInstances: 1,
				promptOverride: null,
				preferredSkills: [],
			}],
		},
		generation: 'gen-1',
		prompts: {},
	}
	const tables = {
		teams: makeTable(),
		snapshots: makeTable([['team-root-1', snapshot], ['gen-1', snapshot]]),
		bindings: makeTable([['team-worker-1', { rootId: 'team-root-1', roleId: 'worker-1', generation: 'gen-1' }]]),
	}
	const root = new Context()
	root.provide('agents', { list: () => [], get: () => undefined })
	root.provide('agentPresets', { acquireScope: async () => ({ key: 'team', [Symbol.asyncDispose]: async () => {} }) })
	root.provide('agentTeams', { setEnabled: async () => {}, isEnabled: () => true, listTasks: () => [] })
	root.provide('llm', {})
	root.provide('sessionController', {})
	root.provide('skills', { list: async () => [] })
	root.provide('sessions', { get: () => undefined, flush: async () => {} })
	root.provide('storageDomain', { open: async () => ({ table: name => tables[name], close: async () => {} }) })
	root.provide('subagents', {})
	root.provide('systemPrompt', { getSectionOrder: () => 10, section: () => () => {} })
	root.provide('tools', { register: () => () => {} })
	root.provide('typert', {})
	root.provide('workspaceRegistry', { get: () => undefined })
	const teamFork = root.plugin(TeamPlugin)
	await teamFork.await()
	try {
		const pluginInstance = root.get('teamConfig')
		assert.ok(pluginInstance?.runtime, 'AgentTeamConfig runtime should initialize on Cordis context')
		const restrictedTo = []
		const guarded = []
		const teamAgent = {
			id: 'team-worker-1',
			model: { current: () => undefined, select: () => {} },
			ctx: {
				tools: {
					getAll: () => [{ name: 'bash' }, { name: 'apply_patch' }, { name: 'team_spawn' }, { name: 'list_agents' }, { name: 'team_spawn' }],
					restrict: opts => { restrictedTo.push(opts); return () => {} },
					guard: fn => { guarded.push(fn); return () => {} },
				},
				systemPrompt: { getSectionOrder: () => 10, section: () => () => {} },
				on: () => () => {},
			},
		}
		await pluginInstance.runtime.attach(teamAgent, false)
		assert.equal(restrictedTo.length, 1)
		assert.deepEqual(restrictedTo[0].allow, ['bash', 'apply_patch', 'list_agents'])
		assert.equal(guarded.length, 1)
	} finally {
		await teamFork.dispose()
	}
})

test('DSH 0.3.0 staggered boot: Maid waits for sessionController and injects all MAID_SESSION_SERVICES', async t => {
	const { mkdtempSync: mkdtemp } = await import('node:fs')
	let Context
	try {
		;({ Context } = await import('@deepseek-ai/cordis'))
	} catch (err) {
		if (err?.code === 'ERR_MODULE_NOT_FOUND' && String(err?.message || '').includes('@deepseek-ai/')) {
			t.skip('optional peer @deepseek-ai/cordis unavailable in standalone CI')
			return
		}
		throw err
	}
	const ws = await import('ws')
	const { start } = await import('../impl.js')

	const prevProfileHome = process.env.NARWAL_PROFILE_HOME
	const staggeredHome = mkdtemp(join(PROFILE_HOME, 'staggered-'))
	process.env.NARWAL_PROFILE_HOME = staggeredHome
	const port = await freePort()

	const ctx = new Context()
	ctx.provide('dshVersion', '0.3.0-rc.1')
	ctx.provide('profileContext', { dir: staggeredHome })
	ctx.provide('webServer', { register: () => () => {}, port: 3000 })
	ctx.provide('connection', {
		createPeer: () => ({ dispose() {} }),
		createSharedFetchHandler: () => async () => ({ ok: true }),
	})
	ctx.provide('typertGateway', {
		invoke: async () => ({ ok: true }),
		getPendingRemoteEvents: () => [],
		onRemoteEvent: () => () => {},
	})

	const handle = await start(ctx, { port }, {
		ws,
		maid: { defineTool: d => d },
		version: '0.6.6',
		updates: null,
	})
	t.after(async () => {
		try {
			await handle.stop()
		} finally {
			await ctx.stop?.()
			process.env.NARWAL_PROFILE_HOME = prevProfileHome
		}
	})

	assert.equal(ctx.get('maidConversation'), undefined)
	assert.equal(handle.bridge.maidIncompatible, true)

	// Stage 2: provide workspaceRegistry & remaining session services, intentionally omitting sessionController
	const liveSessions = new Map()
	ctx.provide('agents', { list: () => [], get: () => undefined })
	ctx.provide('workspaceRegistry', { list: () => [], get: () => undefined, archivedSessionIds: [], unarchiveSession: async () => {} })
	ctx.provide('sessions', { get: id => liveSessions.get(id), flush: async () => true })
	ctx.provide('sessionPersistence', { stat: async id => (liveSessions.has(id) ? { header: { id } } : undefined) })
	ctx.provide('sessionQuery', { observeSession: async () => ({ events: [], [Symbol.dispose]() {} }) })

	for (let i = 0; i < 10; i += 1) {
		await new Promise(resolve => setImmediate(resolve))
	}
	assert.equal(ctx.get('maidConversation'), undefined, 'Maid must wait for sessionController before mounting')
	assert.equal(handle.bridge.maidIncompatible, true)

	// Stage 3: sessionController arrives later (mirrors DSH 0.3.0-rc.1 boot order)
	ctx.provide('sessionController', {
		create: async ({ sessionId }) => {
			liveSessions.set(sessionId, { id: sessionId, header: {}, snapshotEvents: () => [] })
			return { sessionId }
		},
		resolveAgent: async sessionId => ({
			agent: { id: sessionId, session: { header: {} } },
		}),
		list: async () => ({ items: [] }),
		prompt: async () => ({ accepted: true }),
		cancel: async () => {},
	})

	const deadline = Date.now() + 5000
	while ((!ctx.get('maidConversation') || handle.bridge.maidIncompatible !== false) && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 20))
	}

	const maid = ctx.get('maidConversation')
	assert.ok(maid, 'maidConversation should be provided once sessionController is available')
	assert.equal(handle.bridge.maidIncompatible, false)

	const res = await fetch(`http://127.0.0.1:${port}/stats`)
	assert.equal(res.status, 200)
	const stats = await res.json()
	assert.equal(stats.compat.capabilities.maid, true)
	assert.equal(stats.compat.degradedFeatures.includes('maid'), false)

	const prepared = await maid.prepare()
	assert.equal(typeof prepared.sessionId, 'string')
	assert.ok(prepared.sessionId.length > 0)
})

test('DSH 0.2.2-rc.5 staggered boot: dynamically resolves connection/typertGateway, clears hostIncompatible, and closes degraded sockets', async t => {
	const ws = await import('ws')
	const { start, helloCapabilities } = await import('../impl.js')
	const port = await freePort()

	const services = new Map([
		['dshVersion', '0.2.2-rc.5'],
		['profileContext', { dir: PROFILE_HOME }],
		['webServer', { register: () => () => {}, port: 3000 }],
	])
	const injectHandlers = []
	let disposedInjects = 0
	const ctx = {
		get: key => services.get(key),
		on: () => () => {},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		inject(deps, cb) {
			if (Array.isArray(deps) && deps.includes('connection') && deps.includes('typertGateway')) {
				injectHandlers.push(cb)
			}
			return {
				dispose: async () => { disposedInjects += 1 },
				await: async () => {},
			}
		},
	}

	const handle = await start(ctx, { port }, { ws, maid: null, version: '0.6.31', updates: null })
	t.after(() => handle.stop())

	// Initially degraded because connection and typertGateway have not mounted yet
	assert.equal(handle.bridge.hostIncompatible, true)
	assert.equal(helloCapabilities(handle.bridge, 'direct').hostIncompatible, true)
	assert.equal(handle.bridge.deps.createPeer({}), null)
	assert.equal(handle.bridge.deps.invoke({ namespace: 'session', method: 'list' }), undefined)
	assert.equal(injectHandlers.length, 1, 'should register one-shot inject for connection/typertGateway')

	// Track a degraded socket (no peer) and a healthy socket (with peer)
	const degradedCloses = []
	const healthyCloses = []
	handle.bridge.devices.set('dev-degraded', {
		sessionId: 'dev-degraded',
		tokenId: 'tok-1',
		transport: 'direct',
		peer: null,
		disposed: false,
		active: true,
		streams: new Map(),
		pendingUnsub: new Set(),
		socket: { close: (code, reason) => degradedCloses.push({ code, reason }) },
	})
	handle.bridge.devices.set('dev-healthy', {
		sessionId: 'dev-healthy',
		tokenId: 'tok-2',
		transport: 'direct',
		peer: { dispose() {} },
		disposed: false,
		active: true,
		streams: new Map(),
		pendingUnsub: new Set(),
		socket: { close: (code, reason) => healthyCloses.push({ code, reason }) },
	})

	// Mount connection and typertGateway late (staggered boot)
	let sharedFetchCalls = 0
	let watchPolls = 0
	const fakePeer = { id: 'peer-live', dispose() {} }
	const fakeQuestionRpc = { fetch: async () => ({ ok: true }) }
	const fakeConnection = {
		createPeer: () => fakePeer,
		createSharedFetchHandler: () => {
			sharedFetchCalls += 1
			return fakeQuestionRpc
		},
	}
	const fakeStream = { stream: true }
	const fakeGateway = {
		invoke: async req => ({ invoked: `${req.namespace}/${req.method}` }),
		stream: () => fakeStream,
		getPendingRemoteEvents: () => {
			watchPolls += 1
			return []
		},
		wireStream: { open: async () => (async function* () {})() },
	}
	services.set('connection', fakeConnection)
	services.set('typertGateway', fakeGateway)

	// Live getter immediately reflects newly mounted services
	assert.equal(handle.bridge.hostIncompatible, false)
	assert.equal(helloCapabilities(handle.bridge, 'direct').hostIncompatible, undefined)
	assert.equal(handle.bridge.deps.createPeer({}), fakePeer)
	assert.deepEqual(await handle.bridge.deps.invoke({ namespace: 'session', method: 'list' }), { invoked: 'session/list' })
	assert.equal(handle.bridge.deps.stream({}), fakeStream)

	// openQuestionEvents caches questionRpc per connection object in WeakMap
	const qDeviceA = { peer: fakePeer, tokenId: 'tok-a' }
	const qDeviceB = { peer: fakePeer, tokenId: 'tok-b' }
	const evA = handle.bridge.deps.openQuestionEvents(qDeviceA)
	const evB = handle.bridge.deps.openQuestionEvents(qDeviceB)
	assert.equal(sharedFetchCalls, 1)
	evA.dispose()
	evB.dispose()

	// Fire inject callback once -> logs recovery, disposes inject handle, kicks only !device.peer sockets
	injectHandlers[0]()
	assert.equal(disposedInjects, 1)
	assert.deepEqual(degradedCloses, [{ code: 4000, reason: 'host-ready' }])
	assert.deepEqual(healthyCloses, [])

	// Second invocation is a no-op (one-shot guard)
	injectHandlers[0]()
	assert.deepEqual(degradedCloses, [{ code: 4000, reason: 'host-ready' }])

	// Override setter still works for tests that assign hostIncompatible directly
	handle.bridge.hostIncompatible = true
	assert.equal(handle.bridge.hostIncompatible, true)
	handle.bridge.hostIncompatible = false
	assert.equal(handle.bridge.hostIncompatible, false)
	assert.equal(watchPolls, 0)

	// Stopping guard: if bridge is stopping when inject callback fires, sockets are not closed
	const port2 = await freePort()
	const services2 = new Map([
		['dshVersion', '0.2.2-rc.5'],
		['profileContext', { dir: PROFILE_HOME }],
		['webServer', { register: () => () => {}, port: 3000 }],
	])
	const injectHandlers2 = []
	const ctx2 = {
		get: key => services2.get(key),
		on: () => () => {},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		inject(deps, cb) {
			if (Array.isArray(deps) && deps.includes('connection') && deps.includes('typertGateway')) {
				injectHandlers2.push(cb)
			}
			return { dispose: async () => {}, await: async () => {} }
		},
	}
	const handle2 = await start(ctx2, { port: port2 }, { ws, maid: null, version: '0.6.31', updates: null })
	const stopCloses = []
	handle2.bridge.devices.set('dev-stop', {
		sessionId: 'dev-stop',
		tokenId: 'tok-stop',
		transport: 'direct',
		peer: null,
		disposed: false,
		active: true,
		streams: new Map(),
		pendingUnsub: new Set(),
		socket: { close: (code, reason) => stopCloses.push({ code, reason }) },
	})
	handle2.bridge.stopping = true
	services2.set('connection', fakeConnection)
	services2.set('typertGateway', fakeGateway)
	injectHandlers2[0]()
	assert.deepEqual(stopCloses, [])
	handle2.bridge.stopping = false
	await handle2.stop()
})
