import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Context } from './helpers/maid-host-fixture.mjs'
import { buildRepoRelease, jsonResponse, repoFile, sha512Integrity, table, tarGz } from './helpers/updates-fixtures.mjs'
import { phoneClient } from './helpers/noise-phone.mjs'
import { RelayPairingStore } from '../relay-pairing-store.js'

const options = { timeout: 20_000 }
const sessionId = 'session-maid-lifecycle-test'
/* 下一个补丁版本：候选发行版必须严格新于随包版本，升版本时不必再改断言。 */
const nextPatch = version => {
	const [major, minor, patch] = version.split('.').map(Number)
	return `${major}.${minor}.${patch + 1}`
}

async function setup(t, { failRoute = false } = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-maid-host-'))
	const cleanup = []
	const previous = process.env.NARWAL_PROFILE_HOME
	const previousDisableAutostart = process.env.NARWAL_DISABLE_DAEMON_AUTOSTART
	const previousDaemonHome = process.env.NARWAL_DAEMON_HOME
	process.env.NARWAL_PROFILE_HOME = dir
	process.env.NARWAL_DISABLE_DAEMON_AUTOSTART = '1'
	process.env.NARWAL_DAEMON_HOME = join(dir, 'daemon')
	t.after(async () => {
		try { for (const dispose of cleanup.reverse()) await dispose() }
		finally {
			if (previous === undefined) delete process.env.NARWAL_PROFILE_HOME
			else process.env.NARWAL_PROFILE_HOME = previous
			if (previousDisableAutostart === undefined) delete process.env.NARWAL_DISABLE_DAEMON_AUTOSTART
			else process.env.NARWAL_DISABLE_DAEMON_AUTOSTART = previousDisableAutostart
			if (previousDaemonHome === undefined) delete process.env.NARWAL_DAEMON_HOME
			else process.env.NARWAL_DAEMON_HOME = previousDaemonHome
			await rm(dir, { recursive: true, force: true })
		}
	})
	await mkdir(join(dir, 'maid'))
	await writeFile(join(dir, 'maid', 'work.json'), JSON.stringify({ version: 1, sessionId, inputs: [], notes: [], tasks: [] }))
	const context = new Context()
	const routes = new Map(), tools = new Map(), removed = [], installed = []
	function register(map, key, value) {
		assert.ok(!map.has(key), `duplicate registration: ${key}`)
		installed.push(key)
		map.set(key, value)
		return () => {
			assert.ok(map.delete(key), `duplicate disposal: ${key}`)
			removed.push(key)
		}
	}
	const agent = { id: sessionId, ctx: {
		tools: { register: definition => register(tools, definition.name, definition) },
		systemPrompt: { section: () => () => {}, context: () => () => {}, getSectionOrder: () => 0 },
	} }
	const services = {
		profileContext: { dir },
		webServer: { register(row) {
			if (typeof failRoute === 'function' ? failRoute() : failRoute) throw new Error('Maid route collision')
			return register(routes, row.path, row.handler)
		} },
		connection: { createSharedFetchHandler: () => null, createPeer: () => ({ dispose() {} }) }, typertGateway: {},
		agents: { list: () => [agent, { id: 'not-maid' }], get: id => id === sessionId ? agent : undefined },
		sessions: { get: () => undefined }, sessionController: {}, sessionPersistence: { stat: async () => false },
		sessionQuery: {}, tools: {}, systemPrompt: {},
		workspaceRegistry: { list: () => [], get: () => undefined, archivedSessionIds: [] },
	}
	for (const [name, value] of Object.entries(services)) context.provide(name, value)
	const reservation = createServer()
	await new Promise(resolve => reservation.listen(0, '0.0.0.0', resolve))
	const { port } = reservation.address()
	await new Promise(resolve => reservation.close(resolve))
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const boot = async (version, maid = {}, config = {}) => {
		let handle
		const owner = context.plugin({ name: 'narwal-test-owner', inject: Object.keys(services),
			async apply(ctx) {
				handle = await start(ctx, { port, ...config }, { ws, version, maid: { defineTool, ...maid } })
				return () => handle.stop()
			},
		})
		cleanup.push(() => owner.dispose())
		await owner.await()
		return { ...handle, disposeOwner: owner.dispose }
	}
	return { boot, context, dir, port, routes, tools, installed, removed, agent, services, cleanup }
}

async function requestRoute(handler, path, payload) {
	let headers, status, body
	const request = { method: payload ? 'POST' : 'GET', url: path,
		headers: payload ? { 'content-type': 'application/json' } : {}, socket: { remoteAddress: '127.0.0.1' },
		async *iterator() { yield Buffer.from(JSON.stringify(payload)) },
	}
	await handler(request, {
		writeHead(code, values) { status = code; headers = values; return this },
		end(value) { if (value !== undefined) body = JSON.parse(value) },
	}, { kind: 'browser' })
	return { headers, status, body }
}

test('merged releases register scoped Maid routes and tools once per generation and drain them on stop', options, async t => {
	const { boot, context, dir, port, routes, tools, installed, removed, agent } = await setup(t)
	const intervals = []
	const updateTimers = []
	const setInterval = globalThis.setInterval
	t.mock.method(globalThis, 'setInterval', (...args) => {
		const timer = setInterval(...args)
		intervals.push({ timer, delay: args[1] })
		return timer
	})
	const setTimeout = globalThis.setTimeout
	t.mock.method(globalThis, 'setTimeout', (...args) => {
		const timer = setTimeout(...args)
		if (args[1] === 45_000) updateTimers.push(timer)
		return timer
	})
	for (const [generation, version] of ['0.6.5', '0.6.6'].entries()) {
		const handle = await boot(version)
		const route = routes.get('/plugin/maid')
		assert.equal(typeof route, 'function', 'the release must register the Maid API before resolving')
		const { status, headers, body } = await requestRoute(route, '/plugin/maid/attention')
		assert.equal(status, 200)
		assert.equal(headers['X-DSH-Maid-Version'], version)
		assert.equal(body.sessionId, sessionId)
		assert.equal(context.get('maidConversation')?.sessionId, sessionId)
		assert.equal(JSON.parse(await readFile(join(dir, 'maid', 'work.json'))).sessionId, sessionId)
		const tool = tools.get('maid_projects')
		assert.deepEqual(await tool.execute({}, { agent }), [])
		await assert.rejects(tool.execute({}, { agent: { id: 'not-maid' } }), /对应的 Narwal 会话/)
		assert.equal((await fetch(`http://127.0.0.1:${port}/stats`)).status, 200)
		assert.ok(intervals.some(({ delay, timer }) => delay === 2000 && !timer._destroyed), 'Maid started its wake timer')
		assert.equal(updateTimers.length, 0, 'a Maid generation never schedules its own version checks')
		assert.equal(context.events._hooks['agent/created']?.length, 1)
		if (generation === 0) await Promise.all([handle.stop(), handle.stop()])
		else await handle.disposeOwner()
		assert.equal(routes.size, 0)
		assert.equal(tools.size, 0)
		assert.equal(context.get('maidConversation'), undefined)
		for (const event of ['agent/created', 'agent/disposed', 'session/event']) {
			assert.equal(context.events._hooks[event], undefined, `${event} listener was removed`)
		}
		await context.parallel('agent/created', { agent })
		assert.equal(tools.size, 0, 'stopped generation no longer listens for agents')
		assert.deepEqual([...removed].sort(), [...installed].sort())
		assert.equal(installed.filter(key => key === '/plugin/maid').length, generation + 1)
		assert.equal(installed.filter(key => key === 'maid_projects').length, generation + 1)
		assert.ok(intervals.every(({ timer }) => timer._destroyed), 'bridge and Maid interval handles were cleared')
		await assert.rejects(fetch(`http://127.0.0.1:${port}/stats`))
	}
})

test('Maid route registration failure prevents the merged release from becoming ready', options, async t => {
	const { boot, context, port, routes, tools } = await setup(t, { failRoute: true })
	await assert.rejects(boot('0.6.5'), /Maid route collision/)
	assert.equal(routes.size, 0)
	assert.equal(tools.size, 0)
	assert.equal(context.get('maidConversation'), undefined)
	await assert.rejects(fetch(`http://127.0.0.1:${port}/stats`))
})

test('explicitly required native transport prevents readiness when its wrapper is absent or ABI loading fails', options, async t => {
	const { boot, context, dir, port, routes } = await setup(t)
	const nativeOverride = process.env.NARWAL_NOISE_DIR
	delete process.env.NARWAL_NOISE_DIR
	t.after(() => { if (nativeOverride !== undefined) process.env.NARWAL_NOISE_DIR = nativeOverride })
	// Loading failures are distinguished at the startup boundary, before listen.
	const abi = join(dir, 'abi')
	await mkdir(abi)
	await writeFile(join(abi, 'narwal_noise.node'), 'not a loadable native addon')
	await writeFile(join(abi, 'node.mjs'), `import { createRequire } from 'node:module'
		export const loadNodeNoise = () => createRequire(import.meta.url)('./narwal_noise.node')`)
	await assert.rejects(boot('0.6.5', {}, { relayV2: { requireNative: true } }),
		error => /No bundled Noise runtime directory/.test(error.cause?.message))
	for (const [directory, code] of [[join(dir, 'absent'), 'ERR_MODULE_NOT_FOUND'], [abi, 'ERR_DLOPEN_FAILED']]) {
		await assert.rejects(boot('0.6.5', {}, { relayV2: { noiseDirectory: directory } }), error => {
			assert.match(error.message, /encrypted transport requires a working Narwal Noise runtime/i)
			assert.equal(error.cause?.code, code)
			return true
		})
		assert.equal(routes.size, 0)
		assert.equal(context.get('maidConversation'), undefined)
		await assert.rejects(fetch(`http://127.0.0.1:${port}/stats`))
	}
})

test('the package root awaits the merged generation under its real Cordis config', options, async t => {
	const { context, port, routes, tools, cleanup } = await setup(t)
	const { apply, Config, inject } = await import('../index.js')
	const owner = context.plugin({ name: 'narwal-test-package', apply, Config, inject }, {
		port, autoUpdate: false,
	})
	cleanup.push(() => owner.dispose())
	await owner.await()
	const result = await requestRoute(routes.get('/plugin/maid'), '/plugin/maid/plugin-update')
	assert.equal(result.status, 200)
	assert.equal(result.body.autoUpdate, false)
	assert.equal(result.body.locked, true)
	assert.ok(tools.has('maid_chrome_list_pages'))
	assert.equal((await fetch(`http://127.0.0.1:${port}/stats`)).status, 200)
	await owner.dispose()
	assert.equal(routes.size, 0)
	assert.equal(tools.size, 0)
	await assert.rejects(fetch(`http://127.0.0.1:${port}/stats`))
})

test('turning off Narwal automatic checks silences both Narwal and the legacy Maid update path', options, async t => {
	const { context, dir, port, routes, cleanup } = await setup(t)
	const historical = '{"autoUpdate":true}'
	const historicalPath = join(dir, 'maid', 'update.json')
	await writeFile(historicalPath, historical)
	const outbound = [], scheduled = []
	const fetchActual = globalThis.fetch
	const setTimeout = globalThis.setTimeout
	t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
		const handle = setTimeout(fn, ms, ...args)
		if (ms === 30_000 || ms === 45_000) scheduled.push({ fn, handle, ms })
		return handle
	})
	t.mock.method(globalThis, 'fetch', (url, ...args) => {
		if (String(url).startsWith('http://127.0.0.1:')) return fetchActual(url, ...args)
		outbound.push(String(url))
		return Promise.resolve(new Response(null, { status: 503 }))
	})
	const { apply, Config, inject } = await import('../index.js?legacy-update-path-test')
	const owner = context.plugin({ name: 'narwal-test-package', apply, Config, inject }, { port })
	cleanup.push(() => owner.dispose())
	await owner.await()
	const endpoint = `http://127.0.0.1:${port}/plugin-update`
	const setAuto = await fetch(endpoint, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'set-auto', enabled: false }),
	})
	assert.equal(setAuto.status, 200)
	assert.equal((await setAuto.json()).state.autoUpdate, false)
	assert.ok(scheduled.some(({ ms }) => ms === 30_000), 'exercise the Narwal timer originally scheduled while enabled')
	const pending = scheduled.filter(({ handle }) => !handle._destroyed)
	// Exercise a Narwal callback already queued at cancellation and any surviving Maid timer.
	for (const { fn, handle, ms } of scheduled) if (ms === 30_000 || !handle._destroyed) fn()
	const route = routes.get('/plugin/maid')
	const path = '/plugin/maid/plugin-update'
	const read = await requestRoute(route, path)
	const reenable = await requestRoute(route, path, { action: 'set-auto', enabled: true })
	const check = await requestRoute(route, path, { action: 'check' })
	assert.deepEqual(outbound, [], 'neither the legacy timer nor the legacy endpoint may fetch the table or npm')
	assert.equal(pending.length, 0, 'the unified scheduler must cancel its timer immediately')
	assert.equal(read.status, 200)
	assert.equal(read.body.autoUpdate, false)
	assert.equal(reenable.status, 405)
	assert.equal(check.status, 405)
	assert.equal((await fetch(endpoint).then(response => response.json())).autoUpdate, false)
	assert.equal(await readFile(historicalPath, 'utf8'), historical)
})

test('disabling an in-flight automatic check prevents its npm fallback', options, async t => {
	const { context, port, cleanup } = await setup(t)
	const table = Promise.withResolvers(), entered = Promise.withResolvers()
	const outbound = []
	let timer
	const fetchActual = globalThis.fetch
	const setTimeout = globalThis.setTimeout
	t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
		if (ms === 30_000) timer = fn
		return setTimeout(fn, ms, ...args)
	})
	t.mock.method(globalThis, 'fetch', (url, ...args) => {
		if (String(url).startsWith('http://127.0.0.1:')) return fetchActual(url, ...args)
		outbound.push(String(url))
		if (String(url).endsWith('/plugin-compat.json')) {
			entered.resolve()
			return table.promise
		}
		return Promise.resolve(new Response(null, { status: 503 }))
	})
	const { apply, Config, inject } = await import('../index.js?in-flight-update-test')
	const owner = context.plugin({ name: 'narwal-test-package', apply, Config, inject }, { port })
	cleanup.push(() => owner.dispose(), () => table.resolve(new Response(null, { status: 503 })))
	await owner.await()
	assert.equal(typeof timer, 'function')
	timer()
	await entered.promise
	const endpoint = `http://127.0.0.1:${port}/plugin-update`
	const setAuto = await fetch(endpoint, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'set-auto', enabled: false }),
	})
	assert.equal(setAuto.status, 200)
	table.resolve(new Response(null, { status: 503 }))
	const settled = await fetch(endpoint).then(response => response.json())
	assert.notEqual(settled.status, 'checking', 'a stopped check must leave the checking state')
	assert.equal(settled.autoUpdate, false)
	assert.equal(outbound.length, 1, 'only the table request started before toggling off is allowed')
	const manual = await fetch(endpoint, {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"check"}',
	})
	assert.equal(manual.status, 200)
	assert.deepEqual(outbound.slice(-2), [
		'https://registry.npmjs.org/narwal-dsh-remote/latest',
		'https://registry.npmmirror.com/narwal-dsh-remote/latest',
	])
})

test('stopping the merged release reaps its live Chrome MCP subprocess', options, async t => {
	const { boot, dir, tools, agent } = await setup(t)
	const { Client } = await import('@modelcontextprotocol/client')
	const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
	const chromeCli = join(dir, 'stdio-fixture.mjs')
	await writeFile(chromeCli, `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	const result = method === 'initialize'
		? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
		: { content: [{ type: 'text', text: String(process.pid) }] };
	console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
`)
	const handle = await boot('0.6.5', { Client, StdioClientTransport, chromeCli })
	const chrome = tools.get('maid_chrome_list_pages')
	const pid = Number(await chrome.execute({}, { agent }))
	assert.ok(Number.isInteger(pid) && pid > 1 && pid !== process.pid)
	process.kill(pid, 0)
	await handle.stop()
	assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
	await assert.rejects(chrome.execute({}, { agent }), { name: 'AbortError' })
})

// Exercise index.apply's actual HTTP update, stage/import, switch and restore.
// Only the registry network and outer DSH services are substituted.
async function installUpdateFixture(t, env, configuredPort = env.port) {
	const packageDir = join(env.dir, 'installed')
	const manifest = JSON.parse(await repoFile('package.json'))
	delete manifest.private
	for (const path of manifest.files) {
		const dest = join(packageDir, path)
		await mkdir(join(dest, '..'), { recursive: true })
		await writeFile(dest, await repoFile(path))
	}
	await writeFile(join(packageDir, 'package.json'), JSON.stringify(manifest))
	await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(packageDir, 'node_modules'), 'dir')
	/* 候选版本必须严格新于随包版本：从仓库 manifest 推导，升版本时不必再改这些断言。 */
	const bundled = manifest.version
	const version = nextPatch(bundled)
	const release = await buildRepoRelease({ version, impl: Buffer.concat([await repoFile('impl.js'), Buffer.from('\n// release B\n')]) })
	const archive = tarGz(release.files.map(([name, bytes]) => [name, name === 'package.json' ? JSON.stringify({ ...manifest, version }) : bytes]))
	const tarball = `https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-${version}.tgz`
	const integrity = await sha512Integrity(archive)
	const fetchActual = globalThis.fetch
	t.mock.method(globalThis, 'fetch', (url, ...args) => {
		const address = String(url)
		if (address.includes('plugin-compat.json')) return Promise.resolve(table({ latest: version, compatible: [version] }))
		if (address === tarball) return Promise.resolve(new Response(archive))
		if (address === `https://registry.npmjs.org/narwal-dsh-remote/${version}`) {
			return Promise.resolve(jsonResponse({ name: manifest.name, version, dist: { tarball, integrity } }))
		}
		assert.match(address, /^http:\/\/127\.0\.0\.1:/)
		return fetchActual(url, ...args)
	})
	const { apply, inject } = await import(pathToFileURL(join(packageDir, 'index.js')).href)
	const owner = env.context.plugin({ name: 'narwal-test-overlay', apply, inject }, {
		port: configuredPort, autoUpdate: false,
	})
	env.cleanup.push(() => owner.dispose())
	await owner.await()
	const endpoint = `http://127.0.0.1:${env.port}/plugin-update`
	return {
		bundled,
		candidate: version,
		async requestUpdate() {
			const response = await fetch(endpoint, {
				method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
				body: JSON.stringify({ action: 'apply' }),
			})
			assert.equal(response.status, 202, await response.text())
		},
		async settled(status) {
			const deadline = Date.now() + 12_000
			while (Date.now() < deadline) {
				const state = await fetch(endpoint).then(response => response.json()).catch(() => null)
				if (state?.status === status) return state
				await delay(25)
			}
			assert.fail(`runtime did not reach ${status}`)
		},
	}
}

for (const failure of ['route registration', 'port binding']) {
	test(`failed candidate ${failure} rolls back to the original Maid header and bridge port`, options, async t => {
		let fail = false
		const env = await setup(t, { failRoute: () => failure === 'route registration' && fail && !(fail = false) })
		const occupied = createServer()
		await new Promise(done => occupied.listen(0, '0.0.0.0', done))
		t.after(() => new Promise(done => occupied.close(done)))
		const configPort = { get: () => failure === 'port binding' && fail ? occupied.address().port : env.port }
		const update = await installUpdateFixture(t, env, configPort)
		const path = '/plugin/maid/attention'
		const version = () => requestRoute(env.routes.get('/plugin/maid'), path).then(r => r.headers['X-DSH-Maid-Version'])
		assert.equal(await version(), update.bundled)
		const beforeRoutes = new Set(env.routes.keys())
		fail = true
		await update.requestUpdate()
		const state = await update.settled('rolled-back')
		assert.equal(state.activeVersion, update.bundled)
		const persisted = JSON.parse(await readFile(join(env.dir, 'narwal-server', 'runtime', 'update.json')))
		assert.equal(persisted.rejectedVersion, update.candidate)
		assert.equal(await version(), update.bundled)
		assert.equal((await fetch(`http://127.0.0.1:${env.port}/stats`)).status, 200)
		assert.deepEqual([...env.routes.keys()].sort(), [...beforeRoutes].sort(), 'no leaked candidate route')
	})
}

const noiseDirectory = process.env.NARWAL_NOISE_DIR
test('A to B overlay waits for authenticated getMaid and updateMaidMemory side effects', { ...options, skip: !noiseDirectory }, async t => {
	const env = await setup(t)
	const get = Promise.withResolvers(), write = Promise.withResolvers()
	const getEntered = Promise.withResolvers(), writeEntered = Promise.withResolvers()
	const order = []
	const originalRegister = env.services.webServer.register
	env.services.webServer.register = (...args) => { order.push('Maid route'); return originalRegister(...args) }
	env.services.sessionPersistence.stat = async () => true
	env.services.sessionController.resolveAgent = async id => {
		assert.equal(id, sessionId)
		order.push('resolved session')
		return { agent: env.agent }
	}
	const registry = env.services.workspaceRegistry
	registry.archivedSessionIds.push(sessionId)
	registry.unarchiveSession = async id => {
		getEntered.resolve(id)
		await get.promise
		registry.archivedSessionIds.length = 0
		order.push('unarchived')
	}
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDirectory), 'node.mjs')).href)
	const noise = loadNodeNoise()
	const pairings = new RelayPairingStore(join(env.dir, 'narwal-server'), noise)
	const phone = noise.generateKeypair()
	const pending = pairings.create('test phone')
	pairings.claim(pending, phone.publicKey)
	const update = await installUpdateFixture(t, env)
	env.cleanup.push(() => { get.resolve(); write.resolve() })
	const a = env.context.get('maidConversation')
	const { id } = await (await import('../maid/host/memory.js')).openMemory(join(env.dir, 'maid'))
		.then(memory => memory.save({ topic: 'test', fact: 'before' }, 'test'))
	const memoryFile = join(env.dir, 'maid', 'memory', `${id}.md`)
	const updateMemory = a.updateMemory
	a.updateMemory = async args => {
		writeEntered.resolve()
		await write.promise
		const result = await updateMemory(args)
		order.push('memory written')
		return result
	}
	const client = phoneClient(noise, { phonePrivateKey: phone.privateKey, desktopPublicKey: pairings.identity.publicKey },
		pending.id, `ws://127.0.0.1:${env.port}/v2/ws?id=${pending.id}`)
	t.after(() => client.socket.terminate())
	await client.handshake()
	assert.equal((await client.next()).type, 'offer')
	client.send({ type: 'activate' })
	assert.equal((await client.next()).type, 'activated')
	assert.equal((await client.next()).payload.maidSessionId, sessionId)
	client.sendFrame({ id: 'i3', ns: 'narwal', method: 'setActive', args: { active: true, lazyAvatar: true } })
	assert.equal((await client.next()).value.active, true)
	client.sendFrame({ id: 'i1', ns: 'narwal', method: 'getMaid', args: {} })
	client.sendFrame({ id: 'i2', ns: 'narwal', method: 'updateMaidMemory', args: { id, fact: 'after' } })
	assert.equal(await getEntered.promise, sessionId)
	await writeEntered.promise
	await update.requestUpdate()
	await client.closed // A's socket ingress has closed.
	assert.equal((await requestRoute(env.routes.get('/plugin/maid'), '/plugin/maid/attention')).status, 503)
	await delay(50)
	assert.deepEqual(order, ['Maid route'], 'B must not register while A companion calls are blocked')
	get.resolve()
	await delay(50)
	assert.deepEqual(order, ['Maid route', 'unarchived', 'resolved session'], 'B must still wait for the memory write')
	assert.match(await readFile(memoryFile, 'utf8'), /before/)
	write.resolve()
	assert.equal((await update.settled('updated')).activeVersion, update.candidate)
	assert.deepEqual(order, ['Maid route', 'unarchived', 'resolved session', 'memory written', 'Maid route'])
	assert.equal((await requestRoute(env.routes.get('/plugin/maid'), '/plugin/maid/attention')).headers['X-DSH-Maid-Version'], update.candidate)
	assert.notEqual(env.context.get('maidConversation'), a)
	assert.match(await readFile(memoryFile, 'utf8'), /after/)
})
