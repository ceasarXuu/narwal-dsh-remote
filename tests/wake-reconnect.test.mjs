import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { handlePanelRequest } from '../bridge-panel.js'
import { NarwalDaemon } from '../daemon/daemon.js'
import { notifyPluginWake } from '../daemon/dsh-launcher.js'
import { resolveDaemonPaths } from '../daemon/paths.js'
import { RelayDialer } from '../relay-dialer.js'
import { RelayV2 } from '../relay-v2.js'

const ORIGIN = 'https://relay.example.test'
const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const TOKEN = 'c'.repeat(64)
const RESUME = 'd'.repeat(64)
const PAIR_1 = '1'.repeat(32)
const PAIR_2 = '2'.repeat(32)
const PAIR_3 = '3'.repeat(32)
const PAIR_4 = '4'.repeat(32)

function fakeScheduler(startAt = 1_000_000) {
	const pending = []
	let nextId = 1
	let now = startAt
	const schedule = (fn, delay) => {
		const id = nextId++
		const at = now + delay
		pending.push({ id, at, fn })
		pending.sort((a, b) => a.at - b.at || a.id - b.id)
		return id
	}
	const cancel = id => {
		const idx = pending.findIndex(item => item.id === id)
		if (idx >= 0) pending.splice(idx, 1)
	}
	return {
		now: () => now,
		schedule,
		cancel,
		pending,
		advance(ms) {
			now += ms
			for (;;) {
				const idx = pending.findIndex(item => item.at <= now)
				if (idx < 0) return
				const [{ fn }] = pending.splice(idx, 1)
				fn()
			}
		},
	}
}

function controlWs() {
	const created = []
	class FakeWs {
		constructor(url, options) {
			this.url = String(url)
			this.options = options
			this.readyState = 0
			this.listeners = new Map()
			this.terminated = false
			this.pings = 0
			this.pingImpl = null
			created.push(this)
		}
		on(name, handler) {
			this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler])
			return this
		}
		once(name, handler) {
			const wrapper = (...args) => {
				this.off(name, wrapper)
				handler(...args)
			}
			wrapper.listener = handler
			return this.on(name, wrapper)
		}
		off(name, handler) {
			const list = this.listeners.get(name)
			if (!list) return this
			const next = list.filter(fn => fn !== handler && fn.listener !== handler)
			if (next.length) this.listeners.set(name, next)
			else this.listeners.delete(name)
			return this
		}
		removeListener(name, handler) {
			return this.off(name, handler)
		}
		listenerCount(name) {
			return this.listeners.get(name)?.length ?? 0
		}
		emit(name, ...args) {
			for (const handler of [...(this.listeners.get(name) ?? [])]) handler(...args)
		}
		open() {
			this.readyState = 1
			this.emit('open')
		}
		ping() {
			this.pings += 1
			if (this.pingImpl) this.pingImpl()
		}
		terminate() {
			if (this.terminated) return
			this.terminated = true
			this.readyState = 3
			this.emit('close', 1006, Buffer.from(''))
		}
	}
	return { created, FakeWs }
}

function makeAccess(clock, pairIds) {
	const devices = {}
	for (const id of pairIds) {
		devices[id] = {
			phoneKey: KEY_B,
			allowRelay: true,
			selectedRoute: { kind: 'legacy', origin: ORIGIN },
			legacy: {
				origin: ORIGIN,
				hostToken: TOKEN,
				hostResume: RESUME,
				expiresAt: clock.now() + 3_600_000,
			},
		}
	}
	return {
		policy: { enabled: true, defaultAllowRelay: false },
		devices,
	}
}

function createDialerFixture(t, clock, { pairIds = [PAIR_1], canDial = () => true } = {}) {
	const wsControl = controlWs()
	const readyCallbacks = new Map()
	const recordMap = new Map(pairIds.map(id => [id, { id, phoneKey: KEY_B }]))
	const pairings = {
		paired: id => recordMap.get(id) ?? null,
		list: () => [...recordMap.values()],
	}
	const access = makeAccess(clock, pairIds)
	const dialer = new RelayDialer({
		bridge: { deps: { WS: wsControl.FakeWs } },
		pairings,
		readAccess: () => access,
		accept: (_socket, _mode, record, _transport, onReady) => {
			readyCallbacks.set(record.id, onReady)
		},
		now: clock.now,
		schedule: clock.schedule,
		cancel: clock.cancel,
		canDial,
	})
	t.after(() => dialer.stopAll())
	return { dialer, created: wsControl.created, readyCallbacks, recordMap, access }
}

function createMockRes() {
	let statusCode = 200
	let headers = {}
	const chunks = []
	let ended = false
	return {
		destroyed: false,
		headersSent: false,
		writableEnded: false,
		writeHead(code, nextHeaders = {}) {
			statusCode = code
			headers = Object.fromEntries(
				Object.entries(nextHeaders).map(([k, v]) => [k.toLowerCase(), v]),
			)
			this.headersSent = true
			return this
		},
		end(chunk = '') {
			if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
			ended = true
			this.writableEnded = true
		},
		snapshot() {
			const body = Buffer.concat(chunks).toString('utf8')
			return {
				statusCode,
				headers,
				body,
				ended,
				json: body ? JSON.parse(body) : null,
			}
		},
	}
}

test('RelayDialer.reconnectAll cancels long backoff and dials immediately', t => {
	const clock = fakeScheduler()
	const { dialer, created } = createDialerFixture(t, clock)
	dialer.start({ id: PAIR_1, phoneKey: KEY_B })
	assert.equal(created.length, 1)

	const entry = dialer.entries.get(PAIR_1)
	entry.attempts = 8
	created[0].terminate()
	assert.ok(entry.timer !== null, 'expected backoff timer to be queued')
	assert.ok(entry.delay >= 25)

	const result = dialer.reconnectAll()
	assert.deepEqual(result, { ok: true, reconnected: 1, probed: 0, started: 0 })
	assert.equal(entry.attempts, 0)
	assert.equal(created.length, 2, 'must dial immediately without waiting for backoff timer')
})

test('RelayDialer.reconnectAll terminates stuck non-activated socket for quick reconnect', t => {
	const clock = fakeScheduler()
	const { dialer, created } = createDialerFixture(t, clock)
	dialer.start({ id: PAIR_1, phoneKey: KEY_B })
	assert.equal(created.length, 1)

	created[0].open()
	assert.equal(dialer.entries.get(PAIR_1).activated, false)

	const result = dialer.reconnectAll()
	assert.deepEqual(result, { ok: true, reconnected: 1, probed: 0, started: 0 })
	assert.equal(created[0].terminated, true)

	// Quick reconnect ceiling is 250ms (must dial promptly after advance(300)).
	clock.advance(300)
	assert.equal(created.length, 2)
})

test('RelayDialer.reconnectAll probes active socket: preserves live pong/message sockets and terminates silent dead socket', t => {
	const clock = fakeScheduler()
	const { dialer, created, readyCallbacks } = createDialerFixture(t, clock, {
		pairIds: [PAIR_1, PAIR_2, PAIR_3],
	})
	dialer.start({ id: PAIR_1, phoneKey: KEY_B })
	dialer.start({ id: PAIR_2, phoneKey: KEY_B })
	dialer.start({ id: PAIR_3, phoneKey: KEY_B })

	const [wsPong, wsMsg, wsDead] = created
	for (const [id, ws] of [[PAIR_1, wsPong], [PAIR_2, wsMsg], [PAIR_3, wsDead]]) {
		ws.open()
		readyCallbacks.get(id)()
		assert.equal(dialer.entries.get(id).activated, true)
	}

	const result = dialer.reconnectAll({ probeTimeoutMs: 3_000 })
	assert.deepEqual(result, { ok: true, reconnected: 0, probed: 3, started: 0 })
	assert.equal(wsPong.pings, 1)
	assert.equal(wsMsg.pings, 1)
	assert.equal(wsDead.pings, 1)

	// Pong clears probe timer and listeners cleanly.
	wsPong.emit('pong')
	assert.equal(wsPong.listenerCount('pong'), 0)
	assert.equal(wsPong.listenerCount('message'), 0)
	assert.equal(wsPong.listenerCount('close'), 1) // dialer's own close listener only

	// Inbound message also proves liveness and cleans up probe listeners.
	wsMsg.emit('message', Buffer.from('ok'), true)
	assert.equal(wsMsg.listenerCount('pong'), 0)
	assert.equal(wsMsg.listenerCount('message'), 0)
	assert.equal(wsMsg.listenerCount('close'), 1)

	// Past probeTimeoutMs: pong and message sockets remain open; silent socket terminates & quickly reconnects.
	clock.advance(3_000)
	assert.equal(wsPong.terminated, false)
	assert.equal(wsMsg.terminated, false)
	assert.equal(wsDead.terminated, true)

	clock.advance(300)
	assert.equal(created.length, 4)
	assert.notEqual(created[3], wsDead)
})

test('RelayDialer.reconnectAll skips terminal revoked entries and starts missing paired records', t => {
	const clock = fakeScheduler()
	const { dialer, created, recordMap } = createDialerFixture(t, clock, {
		pairIds: [PAIR_1, PAIR_2, PAIR_3],
	})

	// PAIR_1 revoked via 401 -> terminal entry stays in map.
	dialer.start({ id: PAIR_1, phoneKey: KEY_B })
	created[0].emit('unexpected-response', {}, { statusCode: 401, headers: {}, resume() {} })
	created[0].terminate()
	assert.equal(dialer.entries.get(PAIR_1).terminal, true)

	// PAIR_2 revoked via 4003 -> terminal entry stays in map.
	dialer.start({ id: PAIR_2, phoneKey: KEY_B })
	created[1].open()
	created[1].emit('close', 4003, Buffer.from('revoked'))
	assert.equal(dialer.entries.get(PAIR_2).terminal, true)

	// PAIR_3 is paired in store but has no dialer entry yet.
	assert.equal(dialer.entries.has(PAIR_3), false)

	// PAIR_4 is missing phoneKey (unpaired) and must NOT start.
	recordMap.set(PAIR_4, { id: PAIR_4, phoneKey: null })

	const result = dialer.reconnectAll()
	assert.deepEqual(result, { ok: true, reconnected: 0, probed: 0, started: 1 })
	assert.equal(dialer.entries.has(PAIR_3), true)
	assert.equal(dialer.entries.has(PAIR_4), false)
	assert.equal(created.length, 3)
})

test('RelayDialer.reconnectAll is a no-op when closed or disallowed', t => {
	const clock = fakeScheduler()
	let allowed = false
	const { dialer, created } = createDialerFixture(t, clock, { canDial: () => allowed })
	assert.deepEqual(dialer.reconnectAll(), { ok: true, reconnected: 0, probed: 0, started: 0 })
	assert.equal(created.length, 0)

	allowed = true
	dialer.start({ id: PAIR_1, phoneKey: KEY_B })
	assert.equal(created.length, 1)
	dialer.stopAll()
	assert.deepEqual(dialer.reconnectAll(), { ok: true, reconnected: 0, probed: 0, started: 0 })
})

test('RelayV2.reconnectDialers respects closed and converged gates', t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-relay-wake-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const bridge = { store: { dir, list: () => [] }, log: { info() {}, warn() {} }, config: {}, stopping: false }
	const relay = new RelayV2(bridge, { generateKeypair: () => ({ privateKey: KEY_A, publicKey: KEY_B }) })
	let calls = 0
	relay.dialer = {
		reconnectAll: () => {
			calls += 1
			return { ok: true, reconnected: 2, probed: 1, started: 0 }
		},
		stopAll() {},
	}
	t.after(() => relay.stop())

	relay.upgrade = { state: 'blocked', reason: 'test' }
	assert.deepEqual(relay.reconnectDialers(), { ok: true, reconnected: 0, probed: 0, started: 0 })
	assert.equal(calls, 0)

	relay.upgrade = { state: 'converged', reason: null }
	assert.deepEqual(relay.reconnectDialers(), { ok: true, reconnected: 2, probed: 1, started: 0 })
	assert.equal(calls, 1)

	relay.closed = true
	assert.deepEqual(relay.reconnectDialers(), { ok: true, reconnected: 0, probed: 0, started: 0 })
	assert.equal(calls, 1)
})

test('POST /daemon/system-wake enforces loopback, Origin, and method guards', async () => {
	let wakeCalls = 0
	const bridge = {
		stopping: false,
		log: { info() {}, warn() {} },
		relayV2: {
			reconnectDialers: () => {
				wakeCalls += 1
				return { ok: true, reconnected: 1, probed: 2, started: 3 }
			},
		},
	}

	// Non-loopback remote address -> 403
	{
		const res = createMockRes()
		await handlePanelRequest(bridge, {
			method: 'POST',
			url: '/daemon/system-wake',
			headers: { host: '127.0.0.1:48317' },
			socket: { remoteAddress: '203.0.113.10' },
		}, res)
		const snap = res.snapshot()
		assert.equal(snap.statusCode, 403)
		assert.equal(snap.headers['cache-control'], 'no-store')
		assert.equal(wakeCalls, 0)
	}

	// Untrusted Origin -> 403
	{
		const res = createMockRes()
		await handlePanelRequest(bridge, {
			method: 'POST',
			url: '/daemon/system-wake',
			headers: { host: '127.0.0.1:48317', origin: 'https://evil.example' },
			socket: { remoteAddress: '127.0.0.1' },
		}, res)
		const snap = res.snapshot()
		assert.equal(snap.statusCode, 403)
		assert.equal(snap.headers['cache-control'], 'no-store')
		assert.equal(wakeCalls, 0)
	}

	// Wrong method GET -> 405
	{
		const res = createMockRes()
		await handlePanelRequest(bridge, {
			method: 'GET',
			url: '/daemon/system-wake',
			headers: { host: '127.0.0.1:48317' },
			socket: { remoteAddress: '127.0.0.1' },
		}, res)
		const snap = res.snapshot()
		assert.equal(snap.statusCode, 405)
		assert.equal(snap.headers['cache-control'], 'no-store')
		assert.equal(wakeCalls, 0)
	}

	// Trusted loopback POST -> 200
	{
		const res = createMockRes()
		await handlePanelRequest(bridge, {
			method: 'POST',
			url: '/daemon/system-wake',
			headers: { host: '127.0.0.1:48317', 'content-type': 'application/json' },
			socket: { remoteAddress: '127.0.0.1' },
		}, res)
		const snap = res.snapshot()
		assert.equal(snap.statusCode, 200)
		assert.equal(snap.headers['cache-control'], 'no-store')
		assert.deepEqual(snap.json, { ok: true, reconnected: 1, probed: 2, started: 3 })
		assert.equal(wakeCalls, 1)
	}

	// Missing relayV2 returns zero counts cleanly
	{
		const res = createMockRes()
		await handlePanelRequest({ stopping: false, log: { info() {}, warn() {} } }, {
			method: 'POST',
			url: '/daemon/system-wake',
			headers: { host: '127.0.0.1:48317', origin: 'dsh-app://app' },
			socket: { remoteAddress: '::1' },
		}, res)
		const snap = res.snapshot()
		assert.equal(snap.statusCode, 200)
		assert.equal(snap.headers['cache-control'], 'no-store')
		assert.deepEqual(snap.json, { ok: true, reconnected: 0, probed: 0, started: 0 })
	}
})

test('notifyPluginWake posts to loopback endpoint and handles failures without throwing', async t => {
	const received = []
	const server = createServer((req, res) => {
		const chunks = []
		req.on('data', chunk => chunks.push(chunk))
		req.on('end', () => {
			received.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') })
			res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
			res.end(JSON.stringify({ ok: true, reconnected: 1, probed: 0, started: 0 }))
		})
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => server.close(resolve)))
	const port = server.address().port

	const okRes = await notifyPluginWake({ port, source: 'macos-workspace' })
	assert.deepEqual(okRes, { ok: true, reconnected: 1, probed: 0, started: 0 })
	assert.equal(received.length, 1)
	assert.equal(received[0].method, 'POST')
	assert.equal(received[0].url, '/daemon/system-wake')
	assert.deepEqual(JSON.parse(received[0].body), { source: 'macos-workspace' })

	const errRes = await notifyPluginWake({
		port,
		fetchImpl: async () => { throw new Error('ECONNREFUSED') },
	})
	assert.equal(errRes.ok, false)
	assert.match(errRes.error, /ECONNREFUSED/)

	const httpErr = await notifyPluginWake({
		port,
		fetchImpl: async () => ({ ok: false, status: 503, body: { cancel: async () => {} } }),
	})
	assert.deepEqual(httpErr, { ok: false, httpStatus: 503, error: 'http-503' })
})

test('NarwalDaemon.handleSystemWake notifies plugin when DSH is running and reconnects standby when stopped', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-daemon-wake-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const paths = resolveDaemonPaths({ env: { NARWAL_PROFILE_HOME: dir } })

	let nowMs = 1_700_000_000_000
	let dshRunning = true
	let notifyCalls = []
	let relayReconnectCalls = 0

	const daemon = new NarwalDaemon({
		paths,
		enableTray: false,
		enableAutoUpdateCheck: false,
		enableWakeWatchdog: false,
		launchOnBoot: false,
		clock: () => nowMs,
		autostart: {
			getStatus: async () => ({ installed: false }),
			install: async () => ({ ok: true }),
			uninstall: async () => ({ ok: true }),
		},
		relayStandbyFactory: () => ({
			active: true,
			targetCount: 1,
			reconnectNow: () => {
				relayReconnectCalls += 1
				return true
			},
			stop: async () => {},
		}),
		sleepGuardFactory: ({ enabled }) => ({
			start: () => ({ enabled, active: enabled, mode: 'ac-only', reason: 'running', pid: 100 }),
			setEnabled: next => ({ enabled: next, active: next, mode: next ? 'ac-only' : 'off', reason: 'ok', pid: null }),
			refresh: () => ({ enabled, active: enabled, mode: 'ac-only', reason: 'running', pid: 100 }),
			stop: () => ({ enabled, active: false, mode: 'off', reason: 'stopped', pid: null }),
			snapshot: () => ({ enabled, active: enabled, mode: 'ac-only', reason: 'running', pid: 100 }),
		}),
		launcher: {
			probeProcess: async () => ({ running: dshRunning, pid: dshRunning ? 555 : null }),
			probeHealth: async () => ({ healthy: dshRunning, port: 48317, deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true, pid: 555 }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			notifyPluginWake: async ({ source }) => {
				notifyCalls.push(source)
				return { ok: true, reconnected: 1, probed: 1, started: 0 }
			},
			isPidAlive: () => dshRunning,
		},
	})

	await daemon.start()
	t.after(() => daemon.stop({ writeMarker: false }))

	// When DSH is running: notifyPluginWake is invoked.
	nowMs += 10_000
	const runningWake = await daemon.handleSystemWake({ source: 'macos-workspace' })
	assert.equal(runningWake.ok, true)
	assert.equal(runningWake.relayReconnected, false)
	assert.deepEqual(runningWake.pluginWake, { ok: true, reconnected: 1, probed: 1, started: 0 })
	assert.deepEqual(notifyCalls, ['macos-workspace'])

	// When DSH is stopped: standby activates, reconnectNow is invoked, notifyPluginWake is NOT invoked.
	dshRunning = false
	notifyCalls = []
	nowMs += 10_000
	const stoppedWake = await daemon.handleSystemWake({ source: 'clock-jump', sleepDurationMs: 45_000 })
	assert.equal(stoppedWake.ok, true)
	assert.equal(stoppedWake.pluginWake, null)
	assert.deepEqual(notifyCalls, [])

	// Now standby is active; next wake triggers relayStandby.reconnectNow() directly.
	nowMs += 10_000
	const stoppedWake2 = await daemon.handleSystemWake({ source: 'clock-jump', sleepDurationMs: 45_000 })
	assert.equal(stoppedWake2.ok, true)
	assert.equal(stoppedWake2.relayReconnected, true)
	assert.equal(stoppedWake2.pluginWake, null)
	assert.equal(relayReconnectCalls, 1)
	assert.deepEqual(notifyCalls, [])
})
