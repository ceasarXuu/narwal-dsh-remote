import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { defineTool } from '@deepseek-ai/dsh-tools'

import { handleDeviceFrame } from '../bridge-rpc.js'
import {
	buildCompatSnapshot,
	isHostFloorCompatible,
	mountPlugin as compatMountPlugin,
	probeDshCapabilities,
} from '../dsh-compat.js'
import { mountPlugin as indexMountPlugin } from '../index.js'
import { createRuntime } from '../maid/host/runtime.js'

function makeError(code, message, details) {
	const err = new Error(message)
	err.code = code
	if (details !== undefined) err.details = details
	return err
}

function makeDevice() {
	const sent = []
	return {
		active: true,
		disposed: false,
		activityRevision: 1,
		peer: { principal: { kind: 'owner' } },
		tokenId: 't1',
		streams: new Map(),
		pendingUnsub: new Set(),
		socket: { readyState: 1, send(raw) { sent.push(JSON.parse(raw)) } },
		sent,
	}
}

async function waitForReply(device, id, timeoutMs = 500) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const found = device.sent.find(msg => msg.id === id)
		if (found) return found
		await new Promise(resolve => setTimeout(resolve, 10))
	}
	throw new Error(`timed out waiting for reply ${id}`)
}

function createMaidHarness({ presets, mainId = 'session-maid-041-test', flushResult = true } = {}) {
	const session = { id: mainId, header: { title: 'Narwal' } }
	const agent = { id: mainId, session }
	const state = { sessionId: mainId, inputs: [], notes: [], tasks: [], dispatches: [] }
	let flushCalls = 0
	const warnings = []
	const services = new Map([
		['agentPresets', presets],
		['sessionTitle', { rename() {} }],
		['sessionProjections', { snapshot: () => ({ values: { title: 'Narwal' } }) }],
	])
	const ctx = {
		get: name => services.get(name),
		logger: () => ({ warn: message => warnings.push(message), info() {} }),
		sessions: {
			get: id => (id === mainId ? session : undefined),
			flush: async () => {
				flushCalls += 1
				return flushResult
			},
		},
		sessionPersistence: { stat: async () => null },
		sessionController: {
			resolveAgent: async id => (id === mainId ? { agent } : { error: new Error('not found') }),
			create: async ({ sessionId }) => ({ sessionId }),
		},
		workspaceRegistry: {
			list: () => [],
			get: () => undefined,
			archivedSessionIds: [],
		},
		agents: { get: () => undefined },
	}
	const runtime = createRuntime(ctx, {
		store: {
			root: tmpdir(),
			read: () => state,
			mutate: async fn => fn(state),
			settle: async () => {},
		},
		persona: {},
		memory: {},
		profile: { read: () => ({ name: 'Narwal' }) },
	})
	return { runtime, agent, session, warnings, getFlushCalls: () => flushCalls }
}

test('mountPlugin prefers ctx.use over ctx.plugin and falls back to ctx.plugin', () => {
	for (const [label, fn] of [['dsh-compat', compatMountPlugin], ['index', indexMountPlugin]]) {
		const calls = []
		const dual = {
			use(plugin, config) {
				assert.equal(this, dual, `${label} must preserve this on use()`)
				calls.push({ via: 'use', plugin, config, arity: arguments.length })
				return 'handle-use'
			},
			plugin(plugin, config) {
				calls.push({ via: 'plugin', plugin, config, arity: arguments.length })
				return 'handle-plugin'
			},
		}
		const pluginA = { name: 'a' }
		const pluginB = { name: 'b' }
		assert.equal(fn(dual, pluginA, { enabled: true }), 'handle-use')
		assert.equal(fn(dual, pluginB), 'handle-use')
		assert.deepEqual(calls, [
			{ via: 'use', plugin: pluginA, config: { enabled: true }, arity: 2 },
			{ via: 'use', plugin: pluginB, config: undefined, arity: 1 },
		])

		const legacyCalls = []
		const legacy = {
			plugin(plugin, config) {
				assert.equal(this, legacy, `${label} must preserve this on plugin()`)
				legacyCalls.push({ via: 'plugin', plugin, config, arity: arguments.length })
				return 'handle-legacy'
			},
		}
		assert.equal(fn(legacy, pluginA, {}), 'handle-legacy')
		assert.equal(fn(legacy, pluginB), 'handle-legacy')
		assert.deepEqual(legacyCalls, [
			{ via: 'plugin', plugin: pluginA, config: {}, arity: 2 },
			{ via: 'plugin', plugin: pluginB, config: undefined, arity: 1 },
		])

		assert.throws(() => fn({}, pluginA), TypeError)

		// Cordis 4.2.0 Proxy throws when probing an undeclared `use` property without inject.
		const proxyCalls = []
		const cordisLikeProxy = new Proxy({}, {
			get(_target, prop) {
				if (prop === 'use') throw new Error('cannot get property "use" without inject')
				if (prop === 'plugin') {
					return function plugin(p, cfg) {
						assert.equal(this, cordisLikeProxy, `${label} must preserve proxy receiver on plugin()`)
						proxyCalls.push({ p, cfg, arity: arguments.length })
						return 'handle-proxy-plugin'
					}
				}
				return undefined
			},
		})
		assert.equal(fn(cordisLikeProxy, pluginA, {}), 'handle-proxy-plugin')
		assert.deepEqual(proxyCalls, [{ p: pluginA, cfg: {}, arity: 2 }])
	}
})

test('impl.start mounts Maid fiber using ctx.use when available (no ctx.plugin)', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-dsh041-use-'))
	const prevProfile = process.env.NARWAL_PROFILE_HOME
	const prevDisable = process.env.NARWAL_DISABLE_DAEMON_AUTOSTART
	const prevDaemon = process.env.NARWAL_DAEMON_HOME
	process.env.NARWAL_PROFILE_HOME = dir
	process.env.NARWAL_DISABLE_DAEMON_AUTOSTART = '1'
	process.env.NARWAL_DAEMON_HOME = join(dir, 'daemon')
	t.after(async () => {
		if (prevProfile === undefined) delete process.env.NARWAL_PROFILE_HOME
		else process.env.NARWAL_PROFILE_HOME = prevProfile
		if (prevDisable === undefined) delete process.env.NARWAL_DISABLE_DAEMON_AUTOSTART
		else process.env.NARWAL_DISABLE_DAEMON_AUTOSTART = prevDisable
		if (prevDaemon === undefined) delete process.env.NARWAL_DAEMON_HOME
		else process.env.NARWAL_DAEMON_HOME = prevDaemon
		await rm(dir, { recursive: true, force: true })
	})

	const reservation = createServer()
	await new Promise(resolve => reservation.listen(0, '0.0.0.0', resolve))
	const { port } = reservation.address()
	await new Promise(resolve => reservation.close(resolve))

	const used = []
	const services = new Map([
		['profileContext', { dir }],
		['webServer', { register: () => () => {} }],
		['connection', { createSharedFetchHandler: () => null, createPeer: () => ({ dispose() {} }) }],
		['typertGateway', { invoke: async () => ({}) }],
		['agents', { list: () => [], get: () => undefined }],
		['sessions', { get: () => undefined }],
		['sessionController', {}],
		['sessionPersistence', { stat: async () => false }],
		['sessionQuery', {}],
		['workspaceRegistry', { list: () => [], get: () => undefined, archivedSessionIds: [] }],
	])
	const ctx = {
		get: name => services.get(name),
		provide: (name, value) => services.set(name, value),
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		on: () => () => {},
		effect: () => () => {},
		use(spec) {
			used.push(spec.name)
			let run
			const fiber = {
				await: async () => run,
				dispose: async () => {},
			}
			run = Promise.resolve().then(async () => {
				await spec.apply(ctx)
			})
			return fiber
		},
	}

	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const handle = await start(ctx, { port }, { ws, version: '0.6.46', dshVersion: '0.4.1-alpha.1', maid: { defineTool } })
	t.after(() => handle.stop())
	assert.deepEqual(used, ['narwal-maid-release'])
})

test('maid runtime agentPresets.select falls back from standard to ptc, or keeps default when both missing', async () => {
	// 1) standard not-found -> ptc succeeds
	{
		const attempts = []
		let activePreset = 'minimal'
		const presets = {
			presetForSession: () => activePreset,
			select: async (_agent, preset) => {
				attempts.push(preset)
				if (preset === 'standard') throw makeError('agent-preset/not-found', 'standard missing')
				activePreset = preset
			},
		}
		const { runtime, getFlushCalls } = createMaidHarness({ presets })
		const res = await runtime.prepareConversation()
		assert.deepEqual(res, { sessionId: 'session-maid-041-test' })
		assert.deepEqual(attempts, ['standard', 'ptc'])
		assert.equal(activePreset, 'ptc')
		assert.equal(getFlushCalls(), 1)
		await runtime.close()
	}

	// 2) standard not-found and session already on ptc -> no redundant select/flush
	{
		const attempts = []
		const presets = {
			presetForSession: () => 'ptc',
			select: async (_agent, preset) => {
				attempts.push(preset)
				if (preset === 'standard') throw makeError('agent-preset/not-found', 'standard missing')
			},
		}
		const { runtime, getFlushCalls } = createMaidHarness({ presets })
		const res = await runtime.prepareConversation()
		assert.deepEqual(res, { sessionId: 'session-maid-041-test' })
		assert.deepEqual(attempts, ['standard'])
		assert.equal(getFlushCalls(), 0)
		await runtime.close()
	}

	// 3) both standard and ptc not-found -> keep session default without crashing
	{
		const attempts = []
		const presets = {
			presetForSession: () => 'custom-default',
			select: async (_agent, preset) => {
				attempts.push(preset)
				throw makeError('agent-preset/not-found', `${preset} missing`)
			},
		}
		const { runtime, warnings, getFlushCalls } = createMaidHarness({ presets })
		const res = await runtime.prepareConversation()
		assert.deepEqual(res, { sessionId: 'session-maid-041-test' })
		assert.deepEqual(attempts, ['standard', 'ptc'])
		assert.equal(getFlushCalls(), 0)
		assert.ok(warnings.some(w => /standard\/ptc unavailable/i.test(w)))
		await runtime.close()
	}

	// 4) standard locked -> keep existing session without retrying ptc
	{
		const attempts = []
		const presets = {
			presetForSession: () => 'ptc',
			select: async (_agent, preset) => {
				attempts.push(preset)
				throw makeError('agent-preset/locked', 'preset locked after first turn')
			},
		}
		const { runtime, getFlushCalls } = createMaidHarness({ presets })
		const res = await runtime.prepareConversation()
		assert.deepEqual(res, { sessionId: 'session-maid-041-test' })
		assert.deepEqual(attempts, ['standard'])
		assert.equal(getFlushCalls(), 0)
		await runtime.close()
	}

	// 5) unexpected preset error still propagates
	{
		const presets = {
			presetForSession: () => 'custom-default',
			select: async () => {
				throw makeError('internal/boom', 'database offline')
			},
		}
		const { runtime } = createMaidHarness({ presets })
		await assert.rejects(() => runtime.prepareConversation(), err => err.code === 'internal/boom')
		await runtime.close()
	}
})

test('bridge-rpc preserves workspace installation directory fields and errors intact', async () => {
	const received = []
	const installPath = '/opt/example-app/resources'
	const bridge = {
		dshVersion: '0.4.1-alpha.1',
		stopping: false,
		ctx: {},
		deps: {
			invoke: async req => {
				received.push(req)
				if (req.namespace === 'workspace' && (req.method === 'create' || req.method === 'updateEnvironment')) {
					if (req.args?.request?.acceptInstallationDirectory === true) {
						return { ok: true, accepted: true, path: req.args.request.path }
					}
					throw makeError(
						'workspace/installation-directory',
						'Directory is inside the application installation directory',
						{ path: installPath },
					)
				}
				if (req.namespace === 'workspace' && req.method === 'checkResources') {
					return {
						unavailable: [{ kind: 'file', path: '/tmp/missing' }],
						insideInstallationDirectory: [{ kind: 'directory', path: installPath }],
					}
				}
				throw new Error(`unexpected ${req.namespace}/${req.method}`)
			},
		},
		send(dev, payload) { dev.sent.push(payload) },
	}
	const device = makeDevice()

	// workspace/create without acceptInstallationDirectory preserves error + details.path
	handleDeviceFrame(bridge, device, JSON.stringify({
		id: 'ws-create-deny',
		ns: 'workspace',
		method: 'create',
		args: { request: { path: installPath } },
	}))
	assert.deepEqual(await waitForReply(device, 'ws-create-deny'), {
		id: 'ws-create-deny',
		ok: false,
		error: {
			code: 'workspace/installation-directory',
			message: 'Directory is inside the application installation directory',
			details: { path: installPath },
		},
	})

	// workspace/create with acceptInstallationDirectory: true passes through untouched
	handleDeviceFrame(bridge, device, JSON.stringify({
		id: 'ws-create-accept',
		ns: 'workspace',
		method: 'create',
		args: { request: { path: installPath, acceptInstallationDirectory: true } },
	}))
	assert.deepEqual(await waitForReply(device, 'ws-create-accept'), {
		id: 'ws-create-accept',
		ok: true,
		value: { ok: true, accepted: true, path: installPath },
	})

	// workspace/updateEnvironment without acceptInstallationDirectory preserves error + details.path
	handleDeviceFrame(bridge, device, JSON.stringify({
		id: 'ws-upd-deny',
		ns: 'workspace',
		method: 'updateEnvironment',
		args: { request: { workspaceId: 'w1', path: installPath } },
	}))
	assert.deepEqual(await waitForReply(device, 'ws-upd-deny'), {
		id: 'ws-upd-deny',
		ok: false,
		error: {
			code: 'workspace/installation-directory',
			message: 'Directory is inside the application installation directory',
			details: { path: installPath },
		},
	})

	// workspace/updateEnvironment with acceptInstallationDirectory: true passes through untouched
	handleDeviceFrame(bridge, device, JSON.stringify({
		id: 'ws-upd-accept',
		ns: 'workspace',
		method: 'updateEnvironment',
		args: { request: { workspaceId: 'w1', path: installPath, acceptInstallationDirectory: true } },
	}))
	assert.deepEqual(await waitForReply(device, 'ws-upd-accept'), {
		id: 'ws-upd-accept',
		ok: true,
		value: { ok: true, accepted: true, path: installPath },
	})

	// workspace/checkResources preserves insideInstallationDirectory alongside unavailable
	handleDeviceFrame(bridge, device, JSON.stringify({
		id: 'ws-check',
		ns: 'workspace',
		method: 'checkResources',
		args: { request: { workspaceId: 'w1' } },
	}))
	assert.deepEqual(await waitForReply(device, 'ws-check'), {
		id: 'ws-check',
		ok: true,
		value: {
			unavailable: [{ kind: 'file', path: '/tmp/missing' }],
			insideInstallationDirectory: [{ kind: 'directory', path: installPath }],
		},
	})

	assert.equal(received[1].args.request.acceptInstallationDirectory, true)
	assert.equal(received[3].args.request.acceptInstallationDirectory, true)
})

test('dsh-compat supports DSH 0.4.0-rc.2 and 0.4.1-alpha.1', () => {
	for (const version of ['0.4.0-rc.2', '0.4.1-alpha.1']) {
		const ctx = {
			dshVersion: version,
			connection: { createPeer() {} },
			typertGateway: {
				invoke() {},
				onRemoteEvent() {},
				hasMethod: name => ['models/catalog', 'workspace/create', 'workspace/updateEnvironment', 'pluginManager/updateBundle'].includes(name),
			},
			subprocess: { spawnTerminal() {} },
			workspaceRegistry: { list: () => [], environments: { mainDirectory: () => '/tmp' } },
			cuaAccess: {},
			sessionStatus: {},
			maidConversation: {},
			sessions: {},
			sessionController: {},
			sessionPersistence: {},
			sessionQuery: {},
		}
		assert.equal(isHostFloorCompatible(ctx), true, version)
		const caps = probeDshCapabilities(ctx, { maidReady: true })
		assert.equal(caps.remoteTerminal, true, version)
		assert.equal(caps.modelCatalog, true, version)
		assert.equal(caps.maid, true, version)
		assert.equal(caps.workspaceCreate, true, version)
		assert.equal(caps.workspaceMultiDir, true, version)
		assert.equal(caps.cuaAccess, true, version)
		assert.equal(caps.userQuestions, true, version)
		const snap = buildCompatSnapshot({ ctx, dshVersion: version, pluginVersion: '0.6.46' })
		assert.equal(snap.dshVersion, version)
		assert.equal(snap.hostIncompatible, false)
		assert.equal(snap.officialPluginUpdates, true)
		assert.deepEqual(snap.degradedFeatures, [])
	}
})
