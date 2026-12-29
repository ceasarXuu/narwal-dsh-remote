import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { maidHostFixture } from './helpers/maid-host-fixture.mjs'

const PROFILE_HOME = mkdtempSync(join(tmpdir(), 'narwal-standby-handoff-'))
process.env.NARWAL_PROFILE_HOME = PROFILE_HOME
process.env.NARWAL_DISABLE_DAEMON_AUTOSTART = '1'
after(() => {
	rmSync(PROFILE_HOME, { recursive: true, force: true })
})

import { NarwalDaemon } from '../daemon/daemon.js'
import { ALLOWED_IPC_ACTIONS, createIpcClient } from '../daemon/ipc.js'
import { createStandbyServer } from '../daemon/standby-server.js'
import { requestDaemonStandbyRelease } from '../index.js'

function makeTempDir(t, prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}

function makePaths(root) {
	const daemonHome = join(root, 'daemon')
	const pluginStatusDir = join(root, 'narwal-server')
	return {
		profileHome: root,
		pluginStatusDir,
		pluginStatusFile: join(pluginStatusDir, 'status.json'),
		daemonHome,
		stateFile: join(daemonHome, 'daemon.json'),
		configFile: join(daemonHome, 'config.json'),
		lockFile: join(daemonHome, 'daemon.lock'),
		shutdownMarkerFile: join(daemonHome, 'shutdown-marker.json'),
		logFile: join(daemonHome, 'daemon.log'),
		binDir: join(daemonHome, 'bin'),
	}
}

async function freePort(host = '0.0.0.0') {
	const server = createServer()
	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, host, resolve)
	})
	const { port } = server.address()
	await new Promise(resolve => server.close(resolve))
	return port
}

async function bindServer(port, host = '0.0.0.0') {
	const server = createServer((_req, res) => {
		res.writeHead(200, { 'content-type': 'text/plain' })
		res.end('ok')
	})
	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(port, host, resolve)
	})
	return server
}

function closeServer(server) {
	if (!server || !server.listening) return Promise.resolve()
	return new Promise(resolve => server.close(() => resolve()))
}

function statusOf(port) {
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: '/stats', method: 'GET' }, (res) => {
			res.resume()
			res.on('end', () => resolve(res.statusCode))
		})
		req.on('error', reject)
		req.end()
	})
}

function makeDaemon(paths, { port, nowRef }) {
	return new NarwalDaemon({
		paths,
		bridgePort: port,
		launchOnBoot: false,
		enableTray: false,
		enableStandby: true,
		standbyHost: '0.0.0.0',
		standbyFactory: createStandbyServer,
		relayStandbyFactory: () => ({ active: false, stop() {} }),
		enableSleepGuard: false,
		enableWakeWatchdog: false,
		enableAutoUpdateCheck: false,
		pollIntervalMs: 60_000,
		clock: () => nowRef.value,
		autostart: {
			getStatus: async () => ({ installed: false }),
			install: async () => ({ ok: true }),
			uninstall: async () => ({ ok: true }),
		},
		launcher: {
			probeProcess: async () => ({ running: false, pid: null }),
			probeHealth: async () => ({ healthy: false, reachable: false, port, deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => false,
		},
	})
}

test('daemon release-standby IPC action closes standby, sets cooldown, and frees port immediately', async t => {
	assert.ok(ALLOWED_IPC_ACTIONS.has('release-standby'))

	const root = makeTempDir(t, 'narwal-daemon-release-')
	const paths = makePaths(root)
	mkdirSync(paths.pluginStatusDir, { recursive: true })
	writeFileSync(paths.pluginStatusFile, JSON.stringify({ ok: false }), 'utf8')
	const port = await freePort('0.0.0.0')
	const nowRef = { value: 1_700_000_000_000 }
	const daemon = makeDaemon(paths, { port, nowRef })
	t.after(() => daemon.stop({ writeMarker: false }))

	await daemon.start()
	const client = createIpcClient({ stateFile: paths.stateFile, timeoutMs: 2_000 })

	const before = await client.getStatus()
	assert.equal(before.ok, true)
	assert.equal(before.status.standby.lanActive, true, 'standby LAN server should be active when DSH is stopped')

	// Confirm port is actually occupied before release.
	await assert.rejects(bindServer(port, '0.0.0.0'), { code: 'EADDRINUSE' })

	const res = await client.sendAction('release-standby')
	assert.equal(res.ok, true)
	assert.equal(res.result?.released, true)
	assert.ok(daemon.launchCooldownUntil > nowRef.value, 'cooldown should be set into the future')
	assert.equal(daemon.launchCooldownUntil, nowRef.value + 15_000)

	// Port must be bindable immediately without waiting.
	const probe = await bindServer(port, '0.0.0.0')
	await closeServer(probe)

	// Next monitor tick inside cooldown window must not re-bind standby.
	nowRef.value += 5_000
	await daemon.tick()
	const duringCooldown = await client.getStatus()
	assert.equal(duringCooldown.ok, true)
	assert.equal(duringCooldown.status.standby.lanActive, false)
})

test('requestDaemonStandbyRelease handles no-daemon, disabled env, new daemon, legacy daemon, and errors', async t => {
	const root = makeTempDir(t, 'narwal-release-helper-')
	const emptyDaemonHome = join(root, 'empty-daemon')

	// 1) Missing daemon.json returns skipped immediately.
	const missing = await requestDaemonStandbyRelease({ daemonHome: emptyDaemonHome })
	assert.deepEqual(missing, { ok: true, skipped: 'no-daemon' })

	// 2) Test env disable skips silently when no explicit daemonHome / createClient is supplied.
	const disabled = await requestDaemonStandbyRelease()
	assert.deepEqual(disabled, { ok: true, skipped: 'disabled' })

	// 3) Succeeds against a real daemon IPC server implementing release-standby.
	const liveRoot = makeTempDir(t, 'narwal-release-live-')
	const paths = makePaths(liveRoot)
	const port = await freePort('0.0.0.0')
	const nowRef = { value: Date.now() }
	const daemon = makeDaemon(paths, { port, nowRef })
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()

	const released = await requestDaemonStandbyRelease({ daemonHome: paths.daemonHome, timeoutMs: 2_000 })
	assert.deepEqual(released, { ok: true, released: true })
	const freed = await bindServer(port, '0.0.0.0')
	await closeServer(freed)

	// 4) Legacy daemon returning unknown-action with lanActive=true: quit-daemon + poll until gone.
	const legacyCalls = []
	let legacyAlive = true
	let statusPolls = 0
	const legacyActive = await requestDaemonStandbyRelease({
		createClient: () => ({
			sendAction: async (action) => {
				legacyCalls.push(action)
				if (action === 'release-standby') return { ok: false, error: 'unknown-action', status: 400 }
				if (action === 'quit-daemon') {
					setTimeout(() => { legacyAlive = false }, 120)
					return { ok: true }
				}
				return { ok: false, error: 'unexpected' }
			},
			getStatus: async () => {
				statusPolls++
				if (!legacyAlive) return { ok: false, error: 'fetch failed' }
				return { ok: true, status: { standby: { lanActive: true } } }
			},
		}),
	})
	assert.deepEqual(legacyActive, { ok: true, released: true, legacyQuit: true })
	assert.deepEqual(legacyCalls, ['release-standby', 'quit-daemon'])
	assert.ok(statusPolls >= 2, 'should poll getStatus until legacy daemon exits')
	assert.equal(legacyAlive, false)

	// 5) Legacy daemon returning unknown-action with lanActive=false: must NOT quit daemon.
	const idleCalls = []
	const legacyIdle = await requestDaemonStandbyRelease({
		createClient: () => ({
			sendAction: async (action) => {
				idleCalls.push(action)
				if (action === 'release-standby') return { ok: false, error: 'unknown-action', status: 400 }
				throw new Error(`should not send action ${action}`)
			},
			getStatus: async () => ({ ok: true, status: { standby: { lanActive: false } } }),
		}),
	})
	assert.deepEqual(legacyIdle, { ok: true, skipped: 'legacy-not-standby' })
	assert.deepEqual(idleCalls, ['release-standby'])

	// 6) Fail-open when client throws.
	const logs = []
	const errored = await requestDaemonStandbyRelease({
		log: (msg) => logs.push(msg),
		createClient: () => ({
			sendAction: async () => { throw new Error('ipc boom') },
			getStatus: async () => ({ ok: false }),
		}),
	})
	assert.equal(errored.ok, false)
	assert.match(String(errored.skipped), /ipc boom/)
	assert.ok(logs.length >= 1)
})

test('impl.start() succeeds when releaseStandby frees the occupied port before first bind', async t => {
	const port = await freePort('0.0.0.0')
	const holder = await bindServer(port, '0.0.0.0')
	t.after(() => closeServer(holder))

	let releaseCalls = 0
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	const handle = await start(maid.ctx, { ...maid.config, port }, {
		...maid.runtime,
		ws,
		updates: null,
		releaseStandby: async () => {
			releaseCalls++
			await closeServer(holder)
		},
	})
	t.after(() => handle.stop())

	assert.equal(releaseCalls, 1)
	assert.equal(await statusOf(port), 200)
	await handle.stop()
	await assert.rejects(statusOf(port))
})

test('impl.start() retries past transient EADDRINUSE and keeps narwal-maid-release mounted', async t => {
	const port = await freePort('0.0.0.0')
	const transient = await bindServer(port, '0.0.0.0')
	const closeTimer = setTimeout(() => { void closeServer(transient) }, 220)
	t.after(() => {
		clearTimeout(closeTimer)
		return closeServer(transient)
	})

	let releaseCalls = 0
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	const handle = await start(maid.ctx, { ...maid.config, port }, {
		...maid.runtime,
		ws,
		updates: null,
		releaseStandby: async () => {
			releaseCalls++
		},
		listenRetryOptions: {
			maxAttempts: 8,
			delays: [100, 100, 100, 150, 150, 150, 150],
		},
	})
	t.after(() => handle.stop())

	assert.ok(releaseCalls >= 2, 'releaseStandby should be called before initial bind and retried on first EADDRINUSE')
	assert.equal(await statusOf(port), 200)
	assert.ok(maid.ctx.get('maidConversation'), 'narwal-maid-release should remain mounted after retry succeeds')
	await handle.stop()
	await assert.rejects(statusOf(port))
})

test('impl.start() fails cleanly with EADDRINUSE after maxAttempts and tolerates throwing releaseStandby', async t => {
	const port = await freePort('0.0.0.0')
	const blocker = await bindServer(port, '0.0.0.0')
	t.after(() => closeServer(blocker))

	let releaseCalls = 0
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	await assert.rejects(
		start(maid.ctx, { ...maid.config, port }, {
			...maid.runtime,
			ws,
			updates: null,
			releaseStandby: async () => {
				releaseCalls++
				throw new Error('standby release failed')
			},
			listenRetryOptions: {
				maxAttempts: 3,
				delays: [20, 20],
			},
		}),
		{ code: 'EADDRINUSE' },
	)
	assert.equal(releaseCalls, 2, 'releaseStandby called initially and once more on attempt 1')
	assert.equal(maid.ctx.get('maidConversation'), undefined, 'failed bind must dispose narwal-maid-release fiber')
})
