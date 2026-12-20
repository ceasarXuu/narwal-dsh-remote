import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { handleDeviceFrame } from '../bridge-rpc.js'
import { probeDshCapabilities } from '../dsh-compat.js'
import { start } from '../impl.js'
import {
	getPluginUiLists,
	guardPluginManagerCall,
	MAX_DETAIL_IMAGE_BYTES,
	readPluginDetailFile,
	SELF_BUNDLE_NAMES,
	SELF_ROW_TOKENS,
} from '../plugin-manager-bridge.js'

const TEMP_HOME = mkdtempSync(join(tmpdir(), 'narwal-pm-bridge-'))
after(() => { rmSync(TEMP_HOME, { recursive: true, force: true }) })

function makeBridge({ invoke, fetch, connection, ctxServices = {} } = {}) {
	const sent = []
	const services = new Map(Object.entries(ctxServices))
	if (connection) services.set('connection', connection)
	const bridge = {
		stopping: false,
		hostIncompatible: false,
		maidIncompatible: false,
		dshVersion: '0.3.0-rc.4',
		pluginVersion: '0.6.11',
		devices: new Map(),
		ctx: {
			get: key => services.get(key),
		},
		deps: {
			invoke: invoke ?? (async () => ({ ok: true })),
			...(fetch ? { fetch } : {}),
		},
		send: (_device, frame) => sent.push(frame),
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

async function flush() {
	for (let i = 0; i < 6; i += 1) {
		await new Promise(resolve => setImmediate(resolve))
	}
}

test('SELF_BUNDLE_NAMES and SELF_ROW_TOKENS include Narwal bridge identifiers', () => {
	assert.equal(SELF_BUNDLE_NAMES.has('narwal-dsh-remote'), true)
	assert.equal(SELF_BUNDLE_NAMES.has('@narwalapp/dsh-server'), true)
	assert.ok(SELF_ROW_TOKENS.includes('narwal-server'))
	assert.ok(SELF_ROW_TOKENS.includes('narwal-dsh-remote'))
	assert.ok(SELF_ROW_TOKENS.includes('@narwalapp/dsh-server'))
})

test('guardPluginManagerCall blocks disabling or removing self bundles and allows re-enabling and unrelated bundles', async () => {
	const { bridge, device } = makeBridge()

	for (const name of ['narwal-dsh-remote', '@narwalapp/dsh-server']) {
		await assert.rejects(
			guardPluginManagerCall(bridge, device, 'setBundleEnabled', { name, enabled: false }),
			err => err?.code === 'narwal/bridge-self-protected' && err?.details?.bundle === name,
		)
		await assert.rejects(
			guardPluginManagerCall(bridge, device, 'removeBundle', { name }),
			err => err?.code === 'narwal/bridge-self-protected' && err?.details?.bundle === name,
		)
		await assert.rejects(
			guardPluginManagerCall(bridge, device, 'updateBundle', { name }),
			err => err?.code === 'narwal/bridge-self-protected' && err?.details?.bundle === name,
		)
		await assert.doesNotReject(
			guardPluginManagerCall(bridge, device, 'setBundleEnabled', { name, enabled: true }),
		)
	}

	await assert.doesNotReject(
		guardPluginManagerCall(bridge, device, 'setBundleEnabled', { name: 'some-other-bundle', enabled: false }),
	)
	await assert.doesNotReject(
		guardPluginManagerCall(bridge, device, 'removeBundle', { name: 'some-other-bundle' }),
	)
	await assert.doesNotReject(
		guardPluginManagerCall(bridge, device, 'updateBundle', { name: 'some-other-bundle' }),
	)
})

test('guardPluginManagerCall protects self rows via token match, listBundles, and listPlugins', async () => {
	// 1. Quick token match (never calls invoke)
	{
		let invokeCalls = 0
		const { bridge, device } = makeBridge({
			invoke: async () => {
				invokeCalls += 1
				return []
			},
		})
		for (const id of ['narwal-server', 'bundle:narwal-dsh-remote', '@narwalapp/dsh-server#main']) {
			await assert.rejects(
				guardPluginManagerCall(bridge, device, 'setPluginEnabled', { id, enabled: false }),
				err => err?.code === 'narwal/bridge-self-protected',
			)
		}
		assert.equal(invokeCalls, 0)
		await assert.doesNotReject(
			guardPluginManagerCall(bridge, device, 'setPluginEnabled', { id: 'narwal-server', enabled: true }),
		)
	}

	// 2. Match via listBundles row.entryId (and avoids calling listPlugins)
	{
		const methods = []
		const { bridge, device } = makeBridge({
			invoke: async req => {
				methods.push(`${req.namespace}/${req.method}`)
				assert.deepEqual(req.args, {})
				if (req.method === 'listBundles') {
					return [
						{
							name: 'narwal-dsh-remote',
							rows: [{ rowId: 'bridge', moduleName: './impl.js', entryId: 'opaque-entry-42' }],
						},
					]
				}
				return []
			},
		})
		await assert.rejects(
			guardPluginManagerCall(bridge, device, 'setPluginEnabled', { id: 'opaque-entry-42', enabled: false }),
			err => err?.code === 'narwal/bridge-self-protected' && err?.details?.bundle === 'narwal-dsh-remote',
		)
		assert.deepEqual(methods, ['pluginManager/listBundles'])
	}

	// 3. Fallback to listPlugins when listBundles throws or does not list the entry
	{
		const methods = []
		const { bridge, device } = makeBridge({
			invoke: async req => {
				methods.push(`${req.namespace}/${req.method}`)
				if (req.method === 'listBundles') throw new Error('listBundles unavailable')
				if (req.method === 'listPlugins') {
					return [{ entryId: 'opaque-plugin-99', moduleName: '@narwalapp/dsh-server' }]
				}
				return []
			},
		})
		await assert.rejects(
			guardPluginManagerCall(bridge, device, 'setPluginEnabled', { id: 'opaque-plugin-99', enabled: false }),
			err => err?.code === 'narwal/bridge-self-protected' && err?.details?.moduleName === '@narwalapp/dsh-server',
		)
		assert.deepEqual(methods, ['pluginManager/listBundles', 'pluginManager/listPlugins'])
	}

	// 4. Unrelated entry is allowed
	{
		const { bridge, device } = makeBridge({
			invoke: async req => {
				if (req.method === 'listBundles') {
					return [
						{
							name: 'other-bundle',
							rows: [{ rowId: 'other', moduleName: 'other-bundle', entryId: 'entry-other' }],
						},
					]
				}
				return [{ entryId: 'entry-other', moduleName: 'other-bundle' }]
			},
		})
		await assert.doesNotReject(
			guardPluginManagerCall(bridge, device, 'setPluginEnabled', { id: 'entry-other', enabled: false }),
		)
	}

	// 5. Fail closed when both listBundles and listPlugins fail for an unknown id
	{
		const { bridge, device } = makeBridge({
			invoke: async () => { throw new Error('pluginManager unavailable') },
		})
		await assert.rejects(
			guardPluginManagerCall(bridge, device, 'setPluginEnabled', { id: 'unknown-entry-1', enabled: false }),
			err => err?.code === 'narwal/bridge-self-protected' && err?.details?.reason === 'identity-verification-failed',
		)
	}
})

test('getPluginUiLists returns normalized arrays, selfBundleNames, and platform', async () => {
	const { bridge } = makeBridge()
	const lists = await getPluginUiLists(bridge)
	assert.ok(lists.source === 'host' || lists.source === 'fallback')
	assert.deepEqual(lists.selfBundleNames, ['narwal-dsh-remote', '@narwalapp/dsh-server'])
	assert.equal(lists.platform, process.platform)
	for (const key of ['hiddenBundles', 'desktopOnlyBundles', 'extensionBundles', 'moreBundles', 'experimentalBundles']) {
		assert.equal(Array.isArray(lists[key]), true, `${key} should be an array`)
	}
})

test('readPluginDetailFile returns dataUrl for valid PNG and filters sources', async () => {
	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
	const requestedUrls = []
	let receivedPeer = null
	const { bridge, device } = makeBridge({
		connection: {
			createSharedFetchHandler(prefix) {
				assert.equal(prefix, '/api')
				return {
					async fetch(request, peer) {
						requestedUrls.push(request.url)
						receivedPeer = peer
						return new Response(pngBytes, {
							status: 200,
							headers: {
								'content-type': 'image/png; charset=binary',
								'content-length': String(pngBytes.length),
							},
						})
					},
				}
			},
		},
	})

	const result = await readPluginDetailFile(bridge, {
		kind: 'bundle',
		bundle: '@example/demo',
		document: 'README.md',
		path: 'assets/logo.png',
		sources: ['npmmirror', 'evil-cdn', 'jsdelivr'],
	}, device)

	assert.equal(receivedPeer, device.peer)
	assert.equal(result.contentType, 'image/png')
	assert.equal(result.byteLength, pngBytes.length)
	assert.equal(result.dataUrl, `data:image/png;base64,${pngBytes.toString('base64')}`)
	const parsed = new URL(requestedUrls[0])
	assert.equal(parsed.pathname, '/api/plugin-manager/detail-file')
	assert.equal(parsed.searchParams.get('bundle'), '@example/demo')
	assert.equal(parsed.searchParams.get('document'), 'README.md')
	assert.equal(parsed.searchParams.get('path'), 'assets/logo.png')
	assert.equal(parsed.searchParams.get('sources'), 'npmmirror,jsdelivr')

	const marketResult = await readPluginDetailFile(bridge, {
		kind: 'market',
		document: 'doc-123',
		path: 'images/banner.png',
	}, device)
	assert.equal(marketResult.contentType, 'image/png')
	const marketUrl = new URL(requestedUrls[1])
	assert.equal(marketUrl.pathname, '/api/plugin-market/detail-file')
	assert.equal(marketUrl.searchParams.get('document'), 'doc-123')
	assert.equal(marketUrl.searchParams.get('path'), 'images/banner.png')
})

test('readPluginDetailFile rejects invalid kinds, path traversal, disallowed MIME, and oversized bodies', async () => {
	const { bridge, device } = makeBridge({
		fetch: async () => new Response('ok', { status: 200, headers: { 'content-type': 'image/png' } }),
	})

	// Invalid kind
	await assert.rejects(
		readPluginDetailFile(bridge, { kind: 'other', document: 'README.md', path: 'a.png' }, device),
		err => err?.code === 'narwal/detail-file-invalid',
	)

	// Missing bundle for kind=bundle
	await assert.rejects(
		readPluginDetailFile(bridge, { kind: 'bundle', document: 'README.md', path: 'a.png' }, device),
		err => err?.code === 'narwal/detail-file-invalid',
	)

	// Traversal, absolute, scheme, NUL, encoded traversal
	for (const badPath of [
		'../secret.png',
		'assets/../../secret.png',
		'assets\\..\\secret.png',
		'/etc/passwd',
		'\\windows\\system32\\a.png',
		'https://evil.example/a.png',
		'data:image/png;base64,AAAA',
		'assets/bad\0.png',
		'%2e%2e/secret.png',
		'%2fetc/passwd',
		'',
	]) {
		await assert.rejects(
			readPluginDetailFile(bridge, { kind: 'market', document: 'doc-1', path: badPath }, device),
			err => err?.code === 'narwal/detail-file-invalid',
			`expected invalid path error for ${JSON.stringify(badPath)}`,
		)
	}

	// Disallowed MIME
	for (const badMime of ['text/html; charset=utf-8', 'application/octet-stream']) {
		const b = makeBridge({
			fetch: async () => new Response('<script/>', { status: 200, headers: { 'content-type': badMime } }),
		})
		await assert.rejects(
			readPluginDetailFile(b.bridge, { kind: 'market', document: 'doc-1', path: 'a.png' }, b.device),
			err => err?.code === 'narwal/detail-file-unsupported-type',
		)
	}

	// Oversized via Content-Length
	{
		const b = makeBridge({
			fetch: async () => new Response('small', {
				status: 200,
				headers: {
					'content-type': 'image/png',
					'content-length': String(MAX_DETAIL_IMAGE_BYTES + 1),
				},
			}),
		})
		await assert.rejects(
			readPluginDetailFile(b.bridge, { kind: 'market', document: 'doc-1', path: 'huge.png' }, b.device),
			err => err?.code === 'narwal/detail-file-too-large',
		)
	}

	// Oversized via actual streamed body (no Content-Length)
	{
		const tooLarge = new Uint8Array(MAX_DETAIL_IMAGE_BYTES + 16)
		const b = makeBridge({
			fetch: async () => new Response(tooLarge, {
				status: 200,
				headers: { 'content-type': 'image/webp' },
			}),
		})
		await assert.rejects(
			readPluginDetailFile(b.bridge, { kind: 'market', document: 'doc-1', path: 'stream-huge.webp' }, b.device),
			err => err?.code === 'narwal/detail-file-too-large',
		)
	}

	// Missing fetch handler
	{
		const b = makeBridge()
		await assert.rejects(
			readPluginDetailFile(b.bridge, { kind: 'market', document: 'doc-1', path: 'a.png' }, b.device),
			err => err?.code === 'narwal/detail-file-unavailable',
		)
	}

	// Non-streaming response (no body.getReader) must fail closed
	{
		const b = makeBridge({
			fetch: async () => ({
				ok: true,
				status: 200,
				headers: new Headers({ 'content-type': 'image/png', 'content-length': '4' }),
				body: null,
				arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
			}),
		})
		await assert.rejects(
			readPluginDetailFile(b.bridge, { kind: 'market', document: 'doc-1', path: 'a.png' }, b.device),
			err => err?.code === 'narwal/detail-file-unavailable',
		)
	}
})

test('bridge-rpc routes getPluginUiLists, readPluginDetailFile, and guards pluginManager mutating RPCs', async () => {
	const invoked = []
	const pngBytes = Buffer.from([1, 2, 3, 4])
	const { bridge, device, sent } = makeBridge({
		invoke: async req => {
			invoked.push(req)
			return { changed: true, application: 'applied', stage: 'enable', target: req.args.name }
		},
		fetch: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
	})

	handleDeviceFrame(bridge, device, { id: 'r1', ns: 'narwal', method: 'getPluginUiLists', args: {} })
	handleDeviceFrame(bridge, device, {
		id: 'r2',
		ns: 'narwal',
		method: 'readPluginDetailFile',
		args: { kind: 'market', document: 'doc-1', path: 'logo.png' },
	})
	handleDeviceFrame(bridge, device, {
		id: 'r3',
		ns: 'pluginManager',
		method: 'setBundleEnabled',
		args: { name: 'narwal-dsh-remote', enabled: false },
	})
	handleDeviceFrame(bridge, device, {
		id: 'r4',
		ns: 'pluginManager',
		method: 'removeBundle',
		args: { name: '@narwalapp/dsh-server' },
	})
	handleDeviceFrame(bridge, device, {
		id: 'r5',
		ns: 'pluginManager',
		method: 'setBundleEnabled',
		args: { name: 'other-plugin', enabled: false },
	})

	await flush()

	const byId = new Map(sent.map(frame => [frame.id, frame]))
	assert.equal(byId.get('r1')?.ok, true)
	assert.deepEqual(byId.get('r1')?.value?.selfBundleNames, ['narwal-dsh-remote', '@narwalapp/dsh-server'])

	assert.equal(byId.get('r2')?.ok, true)
	assert.equal(byId.get('r2')?.value?.dataUrl, `data:image/png;base64,${pngBytes.toString('base64')}`)

	assert.equal(byId.get('r3')?.ok, false)
	assert.equal(byId.get('r3')?.error?.code, 'narwal/bridge-self-protected')

	assert.equal(byId.get('r4')?.ok, false)
	assert.equal(byId.get('r4')?.error?.code, 'narwal/bridge-self-protected')

	assert.equal(byId.get('r5')?.ok, true)
	assert.equal(invoked.length, 1)
	assert.equal(invoked[0].namespace, 'pluginManager')
	assert.equal(invoked[0].method, 'setBundleEnabled')
	assert.equal(invoked[0].args.name, 'other-plugin')
})

test('probeDshCapabilities detects pluginManager, pluginMarket, pluginRegistryProbe, and settings', () => {
	const emptyCaps = probeDshCapabilities({ get: () => undefined })
	assert.equal(emptyCaps.pluginManager, false)
	assert.equal(emptyCaps.pluginMarket, false)
	assert.equal(emptyCaps.pluginRegistryProbe, false)
	assert.equal(emptyCaps.settings, false)

	const services = new Map([
		['pluginManager', { listBundles: async () => [] }],
		['pluginMarket', { listIndexes: async () => [] }],
		['pluginRegistryProbe', { fastest: async () => null }],
		['settings', { get: () => null }],
	])
	const serviceCaps = probeDshCapabilities({ get: key => services.get(key) })
	assert.equal(serviceCaps.pluginManager, true)
	assert.equal(serviceCaps.pluginMarket, true)
	assert.equal(serviceCaps.pluginRegistryProbe, true)
	assert.equal(serviceCaps.settings, true)

	const gateway = {
		invoke: async () => ({}),
		hasMethod: name => [
			'pluginManager/listBundles',
			'pluginMarket/listIndexes',
			'pluginRegistryProbe/fastest',
			'settings/update',
		].includes(name),
	}
	const gatewayCaps = probeDshCapabilities({
		get: key => (key === 'typertGateway' ? gateway : undefined),
	})
	assert.equal(gatewayCaps.pluginManager, true)
	assert.equal(gatewayCaps.pluginMarket, true)
	assert.equal(gatewayCaps.pluginRegistryProbe, true)
	assert.equal(gatewayCaps.settings, true)
})

test('impl forwards the 6 plugin, market, and settings host events and unsubscribes on dispose', async t => {
	const prevProfile = process.env.NARWAL_PROFILE_HOME
	process.env.NARWAL_PROFILE_HOME = TEMP_HOME
	t.after(() => {
		if (prevProfile === undefined) delete process.env.NARWAL_PROFILE_HOME
		else process.env.NARWAL_PROFILE_HOME = prevProfile
	})

	const emitter = new EventEmitter()
	const activeUnsub = new Set()
	const ctx = {
		get(key) {
			if (key === 'dshVersion') return '0.3.0-rc.4'
			if (key === 'connection') return { createPeer: () => ({ dispose() {} }) }
			if (key === 'typertGateway') return { invoke: async () => ({}) }
			return undefined
		},
		on(name, handler) {
			emitter.on(name, handler)
			const token = { name, handler }
			activeUnsub.add(token)
			return () => {
				activeUnsub.delete(token)
				emitter.off(name, handler)
			}
		},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
	}

	const server = createServer()
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const { port } = server.address()
	await new Promise(done => server.close(done))

	const ws = await import('ws')
	const handle = await start(ctx, { port }, { ws, maid: null, version: '0.6.11', updates: null })
	const received = []
	handle.bridge.devices.set('d-active', {
		sessionId: 'd-active',
		tokenId: 't-1',
		active: true,
		disposed: false,
		transport: undefined,
		streams: new Map(),
		socket: { send: data => received.push(JSON.parse(data)), close() {} },
	})
	handle.bridge.devices.set('d-inactive', {
		sessionId: 'd-inactive',
		tokenId: 't-2',
		active: false,
		disposed: false,
		transport: undefined,
		streams: new Map(),
		socket: { send: () => assert.fail('inactive device must not receive plugin events'), close() {} },
	})

	const pluginEvents = [
		'plugin-manager/changed',
		'plugin-manager/install-log',
		'plugin-manager/install-state',
		'plugin-manager/update-state',
		'plugin-market/changed',
		'settings/document-updated',
	]
	for (const event of pluginEvents) {
		emitter.emit(event, { event, ok: true })
	}

	assert.deepEqual(
		received.map(frame => frame.event),
		pluginEvents,
	)

	await handle.stop()
	assert.equal(activeUnsub.size, 0, 'all event listeners must be unsubscribed on dispose')
})
