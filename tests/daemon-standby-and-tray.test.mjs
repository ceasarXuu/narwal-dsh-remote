import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import test from 'node:test'

import { handlePanelRequest } from '../bridge-panel.js'
import { NarwalDaemon } from '../daemon/daemon.js'
import { probePluginHealth, readPersistedPairedDevices } from '../daemon/dsh-launcher.js'
import { createIpcClient } from '../daemon/ipc.js'
import { DAEMON_STATES } from '../daemon/lifecycle.js'
import { createRelayStandby, readActiveRelayStandbyTargets } from '../daemon/relay-standby.js'
import { createStandbyServer } from '../daemon/standby-server.js'
import {
	SUPPORTED_TRAY_LOCALES,
	buildTrayModel,
	normalizeTrayLocale,
} from '../daemon/tray-model.js'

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
		lockFile: join(daemonHome, 'daemon.lock'),
		shutdownMarkerFile: join(daemonHome, 'shutdown-marker.json'),
		logFile: join(daemonHome, 'daemon.log'),
		binDir: join(daemonHome, 'bin'),
	}
}

function writeJson(filePath, data) {
	mkdirSync(join(filePath, '..'), { recursive: true })
	writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
}

function signV2({ pairId, secretBuffer, ts, method = 'POST', path = '/daemon/wake' }) {
	const message = `${pairId}\n${ts}\n${method}\n${path}`
	return createHmac('sha256', secretBuffer).update(message).digest('hex')
}

/* ---------------- Tray Model: 13 Locales & Minimal Menu ---------------- */

test('tray-model: supports all 13 Narwal locales with zero DSH controls and exactly one switch', () => {
	const expected = ['zh', 'zh-Hant', 'en', 'ja', 'ko', 'de', 'es', 'fr', 'pt', 'ru', 'it', 'nl', 'ar']
	assert.deepEqual([...SUPPORTED_TRAY_LOCALES].sort(), [...expected].sort())

	assert.equal(normalizeTrayLocale('zh-TW'), 'zh-Hant')
	assert.equal(normalizeTrayLocale('zh-HK'), 'zh-Hant')
	assert.equal(normalizeTrayLocale('zh-Hant-TW'), 'zh-Hant')
	assert.equal(normalizeTrayLocale('zh_MO'), 'zh-Hant')
	assert.equal(normalizeTrayLocale('zh-CN'), 'zh')
	assert.equal(normalizeTrayLocale('zh-Hans'), 'zh')
	assert.equal(normalizeTrayLocale('zh'), 'zh')
	assert.equal(normalizeTrayLocale('ja-JP,ja;q=0.9,en;q=0.8'), 'ja')
	assert.equal(normalizeTrayLocale('ko_KR'), 'ko')
	assert.equal(normalizeTrayLocale('de-DE'), 'de')
	assert.equal(normalizeTrayLocale('es-MX'), 'es')
	assert.equal(normalizeTrayLocale('fr-FR'), 'fr')
	assert.equal(normalizeTrayLocale('pt-BR'), 'pt')
	assert.equal(normalizeTrayLocale('ru-RU'), 'ru')
	assert.equal(normalizeTrayLocale('it-IT'), 'it')
	assert.equal(normalizeTrayLocale('nl-NL'), 'nl')
	assert.equal(normalizeTrayLocale('ar-SA'), 'ar')
	assert.equal(normalizeTrayLocale('sv-SE'), 'en')
	assert.equal(normalizeTrayLocale(''), 'en')

	const forbidden = new Set(['start-dsh', 'open-dsh', 'restart-dsh', 'stop-dsh', 'reset-breaker', 'quit-daemon'])
	for (const locale of expected) {
		const model = buildTrayModel({
			dshRunning: true,
			autostartEnabled: true,
			plugin: { healthy: true },
			pairedDevices: [
				{ id: 'd1', label: 'iPhone', connected: true, connectionMode: 'lan', connectedAt: 1 },
				{ id: 'd2', label: 'iPad', connected: true, connectionMode: 'relay', connectedAt: 2 },
				{ id: 'd3', label: 'Mac Mini', connected: false, connectionMode: 'offline', connectedAt: null },
			],
		}, { locale })
		assert.equal(model.locale, locale)

		const header = model.items[0]
		assert.equal(header.kind, 'header')
		assert.equal(header.enabled, false)

		const devices = model.items.filter(i => i.kind === 'device')
		assert.equal(devices.length, 3)
		assert.deepEqual(devices.map(d => d.id), ['device-d1', 'device-d2', 'device-d3'])
		assert.deepEqual(devices.map(d => d.connectionMode), ['lan', 'relay', 'offline'])
		assert.deepEqual(devices.map(d => d.connected), [true, true, false])
		for (const dev of devices) {
			assert.ok(dev.statusText && dev.statusText.length > 0)
			assert.equal(dev.enabled, false)
		}

		const switches = model.items.filter(i => i.kind === 'switch')
		assert.equal(switches.length, 1, `locale ${locale} must have exactly 1 switch`)
		assert.equal(switches[0].id, 'toggle-autostart')
		assert.equal(switches[0].action, 'toggle-autostart')
		assert.equal(switches[0].checked, true)
		assert.equal(switches[0].enabled, true)

		const interactive = model.items.filter(i => i.action)
		assert.equal(interactive.length, 1, `locale ${locale} must have exactly 1 interactive action`)
		for (const item of model.items) {
			assert.equal(forbidden.has(item.id), false)
			assert.equal(forbidden.has(item.action), false)
		}
		assert.ok(model.items.some(i => i.separator === true))
	}

	const emptyModel = buildTrayModel({ dshRunning: false, autostartEnabled: false }, { locale: 'en' })
	assert.equal(emptyModel.items.filter(i => i.kind === 'empty').length, 1)
	assert.equal(emptyModel.items.find(i => i.kind === 'empty').id, 'no-devices')
	assert.equal(emptyModel.items.find(i => i.kind === 'switch').checked, false)
})

/* ---------------- bridge-panel /stats + readPersistedPairedDevices ---------------- */

test('bridge-panel /stats exposes sanitized pairedDevices only to localPanel', async t => {
	const relaySocket = { id: 'relay-sock' }
	const lanSocket = { id: 'lan-sock' }
	const bridge = {
		stopping: false,
		config: { port: 48317 },
		hostLabel: () => 'Studio',
		deviceNameSnapshot: () => ({ deviceName: 'Studio', defaultDeviceName: 'Studio', customDeviceName: null }),
		traffic: { snapshot: () => ({}) },
		relay: { socket: relaySocket },
		store: {
			list: () => [
				{ id: 'v1-lan', label: 'iPhone LAN', deviceId: 'secret-device-uuid-1', secret: 'super-secret-1' },
				{ id: 'v1-pending', label: 'Unclaimed QR', expiresAt: new Date(Date.now() + 60_000).toISOString(), secret: 'qr-secret' },
			],
		},
		relayV2: {
			pairings: {
				list: () => [
					{ id: 'v2-relay', label: 'iPad Relay', phoneKey: 'a'.repeat(64) },
					{ id: 'v2-offline', label: 'Travel Phone', phoneKey: 'b'.repeat(64) },
					{ id: 'v2-pending', label: 'Pending V2', expiresAt: Date.now() + 60_000, secret: 'c'.repeat(64) },
				],
			},
		},
		devices: new Map([
			['s1', { sessionId: 's1', tokenId: 'v1-lan', label: 'iPhone LAN', socket: lanSocket, transport: undefined, streams: new Map(), connectedAt: 111 }],
			['s2', { sessionId: 's2', tokenId: 'v2-relay', label: 'iPad Relay', socket: relaySocket, transport: 'relay', streams: new Map(), connectedAt: 222 }],
		]),
		findToken: (tok) => tok === 'valid-tok' ? { id: 'v1-lan', label: 'iPhone LAN', secret: 'valid-tok' } : null,
		ctx: { logger: () => ({ info: () => {}, warn: () => {} }) },
		log: { info: () => {}, warn: () => {} },
	}

	const server = createServer((req, res) => { void handlePanelRequest(bridge, req, res) })
	t.after(() => new Promise(resolve => server.close(() => resolve())))
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const { port } = server.address()

	const localResp = await fetch(`http://127.0.0.1:${port}/stats`)
	assert.equal(localResp.status, 200)
	const localJson = await localResp.json()
	assert.ok(Array.isArray(localJson.pairedDevices))
	assert.equal(localJson.pairedDevices.length, 3)

	const byId = Object.fromEntries(localJson.pairedDevices.map(d => [d.id, d]))
	assert.deepEqual(byId['v2-relay'], { id: 'v2-relay', label: 'iPad Relay', connected: true, connectionMode: 'relay', connectedAt: 222 })
	assert.deepEqual(byId['v2-offline'], { id: 'v2-offline', label: 'Travel Phone', connected: false, connectionMode: 'offline', connectedAt: null })
	assert.deepEqual(byId['v1-lan'], { id: 'v1-lan', label: 'iPhone LAN', connected: true, connectionMode: 'lan', connectedAt: 111 })

	const raw = JSON.stringify(localJson.pairedDevices)
	assert.equal(raw.includes('super-secret'), false)
	assert.equal(raw.includes('secret-device-uuid'), false)
	assert.equal(raw.includes('a'.repeat(64)), false)
	assert.equal(raw.includes('qr-secret'), false)
	for (const d of localJson.pairedDevices) {
		assert.deepEqual(Object.keys(d).sort(), ['connected', 'connectedAt', 'connectionMode', 'id', 'label'])
	}

	// Non-local Host must NOT include pairedDevices.
	const remoteResp = await new Promise((resolve, reject) => {
		import('node:http').then(({ get }) => {
			const req = get({
				hostname: '127.0.0.1',
				port,
				path: '/stats?token=valid-tok',
				headers: { host: 'example.com:48317' },
			}, res => {
				let body = ''
				res.on('data', chunk => { body += chunk })
				res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }))
			})
			req.on('error', reject)
		})
	})
	assert.equal(remoteResp.status, 200)
	assert.equal(Object.hasOwn(remoteResp.json, 'pairedDevices'), false)

	// probePluginHealth parses & sanitizes pairedDevices
	const health = await probePluginHealth({ port })
	assert.equal(health.healthy, true)
	assert.equal(health.pairedDevices.length, 3)
})

test('readPersistedPairedDevices reads v2 + v1 offline without leaking credentials', t => {
	const dir = makeTempDir(t, 'narwal-persisted-devices-')
	writeJson(join(dir, 'relay-v2', 'pairings.json'), {
		format: 3,
		records: [
			{ id: 'v2-ok', label: 'My iPhone', phoneKey: 'a'.repeat(64) },
			{ id: 'v2-pending', label: 'Expired QR', secret: 'b'.repeat(64), expiresAt: Date.now() + 60_000 },
		],
	})
	writeJson(join(dir, 'narwal-server', 'tokens.json'), {
		tokens: [
			{ id: 'v1-ok', label: 'My iPad', deviceId: '11111111-1111-1111-1111-111111111111', secret: 'top-secret' },
			{ id: 'v1-pending', label: 'Pending V1', expiresAt: new Date(Date.now() + 60_000).toISOString(), secret: 'qr-secret' },
		],
	})

	const devices = readPersistedPairedDevices(dir)
	assert.deepEqual(devices, [
		{ id: 'v2-ok', label: 'My iPhone', connected: false, connectionMode: 'offline', connectedAt: null },
		{ id: 'v1-ok', label: 'My iPad', connected: false, connectionMode: 'offline', connectedAt: null },
	])
	const serialized = JSON.stringify(devices)
	assert.equal(serialized.includes('top-secret'), false)
	assert.equal(serialized.includes('11111111-1111'), false)
	assert.equal(serialized.includes('a'.repeat(64)), false)
})

/* ---------------- Standby HTTP Server (LAN) ---------------- */

test('standby-server: serves /daemon/status, enforces strict v2 HMAC & v1 Bearer auth, and closes cleanly before wake', async t => {
	const dir = makeTempDir(t, 'narwal-standby-lan-')
	const hexSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
	const b64uSecret = Buffer.from('my-base64url-wake-secret-32bytes').toString('base64url')
	const v1Secret = 'v1-bearer-token-abcdef1234567890'
	const nowMs = 1_700_000_000_000

	writeJson(join(dir, 'relay-v2', 'pairings.json'), {
		format: 3,
		records: [
			{ id: 'pair-hex', label: 'Phone Hex', secret: hexSecret, expiresAt: nowMs + 60_000 },
			{ id: 'pair-b64u', label: 'Phone B64u', secret: b64uSecret, expiresAt: nowMs + 60_000 },
			{ id: 'pair-nosecret', label: 'Claimed No Secret', phoneKey: 'f'.repeat(64) },
		],
	})
	writeJson(join(dir, 'narwal-server', 'tokens.json'), {
		tokens: [
			{ id: 'tok-live', label: 'iPad', deviceId: '22222222-2222-2222-2222-222222222222', secret: v1Secret },
			{ id: 'tok-exp', label: 'Expired', expiresAt: new Date(nowMs - 1000).toISOString(), secret: 'expired-secret-123' },
		],
	})

	const wakes = []
	const server = await createStandbyServer({
		profileDir: dir,
		host: '127.0.0.1',
		port: 0,
		version: '0.6.11',
		clock: () => nowMs,
		onWake: meta => { wakes.push(meta) },
	})
	t.after(() => server.close())
	const base = `http://127.0.0.1:${server.port}`

	// Status endpoint
	const stResp = await fetch(`${base}/daemon/status`)
	assert.equal(stResp.status, 200)
	const stJson = await stResp.json()
	assert.equal(stJson.ok, true)
	assert.equal(stJson.state, 'standby')
	assert.equal(stJson.dshRunning, false)
	assert.equal(stJson.version, '0.6.11')
	assert.ok(typeof stJson.host === 'string' && stJson.host.length > 0)

	// Unauthenticated -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, { method: 'POST' })).status, 401)
	assert.equal(wakes.length, 0)

	// Invalid v1 bearer -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: { authorization: 'Bearer wrong-token' },
	})).status, 401)

	// Expired unclaimed v1 bearer -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: { authorization: 'Bearer expired-secret-123' },
	})).status, 401)

	// Expired v2 timestamp (> 60s skew) -> 401
	const staleTs = String(nowMs - 61_000)
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-hex',
			'x-narwal-ts': staleTs,
			'x-narwal-sig': signV2({ pairId: 'pair-hex', secretBuffer: Buffer.from(hexSecret, 'hex'), ts: staleTs }),
		},
	})).status, 401)

	// Bad v2 signature -> 401
	const goodTs = String(nowMs)
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-hex',
			'x-narwal-ts': goodTs,
			'x-narwal-sig': '0'.repeat(64),
		},
	})).status, 401)

	// Record with phoneKey only (no secret) must NEVER authenticate -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-nosecret',
			'x-narwal-ts': goodTs,
			'x-narwal-sig': signV2({ pairId: 'pair-nosecret', secretBuffer: Buffer.from('f'.repeat(64), 'hex'), ts: goodTs }),
		},
	})).status, 401)

	// Valid v2 HMAC with seconds timestamp & hex secret -> 200
	const secTs = String(Math.floor(nowMs / 1000))
	const wakeV2Hex = await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-hex',
			'x-narwal-ts': secTs,
			'x-narwal-sig': signV2({ pairId: 'pair-hex', secretBuffer: Buffer.from(hexSecret, 'hex'), ts: secTs }),
		},
	})
	assert.equal(wakeV2Hex.status, 200)
	assert.deepEqual(await wakeV2Hex.json(), { ok: true, waking: true })
	await new Promise(resolve => setTimeout(resolve, 20))
	assert.equal(wakes.length, 1)
	assert.equal(wakes[0].auth, 'v2-hmac')
	assert.equal(wakes[0].pairId, 'pair-hex')

	// Fresh server to test base64url secret + v1 Bearer + clean port release
	const server2 = await createStandbyServer({
		profileDir: dir,
		host: '127.0.0.1',
		port: 0,
		clock: () => nowMs,
		onWake: meta => { wakes.push(meta) },
	})
	t.after(() => server2.close())
	const wakeB64u = await fetch(`http://127.0.0.1:${server2.port}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-b64u',
			'x-narwal-ts': goodTs,
			'x-narwal-sig': signV2({ pairId: 'pair-b64u', secretBuffer: Buffer.from(b64uSecret, 'base64url'), ts: goodTs }),
		},
	})
	assert.equal(wakeB64u.status, 200)

	const server3 = await createStandbyServer({
		profileDir: dir,
		host: '127.0.0.1',
		port: 0,
		clock: () => nowMs,
		onWake: meta => { wakes.push(meta) },
	})
	const freedPort = server3.port
	const wakeV1 = await fetch(`http://127.0.0.1:${freedPort}/daemon/wake`, {
		method: 'POST',
		headers: { authorization: `Bearer ${v1Secret}` },
	})
	assert.equal(wakeV1.status, 200)
	await new Promise(resolve => setTimeout(resolve, 20))
	assert.equal(wakes.at(-1).auth, 'v1-bearer')

	// Closing standby server immediately releases the port for DSH
	await server3.close()
	assert.equal(server3.closed, true)
	const rebound = createServer((_req, res) => { res.end('dsh-bound') })
	t.after(() => new Promise(resolve => rebound.close(() => resolve())))
	rebound.listen(freedPort, '127.0.0.1')
	await once(rebound, 'listening')
})

/* ---------------- Relay Standby Long-Poll ---------------- */

test('relay-standby: reads active routes, triggers onWake on { wake: true }, and aborts cleanly on stop()', async t => {
	const dir = makeTempDir(t, 'narwal-standby-relay-')
	const nowMs = 1_700_000_000_000
	writeJson(join(dir, 'relay-v2', 'access-v1.json'), {
		format: 1,
		policy: { enabled: true, defaultAllowRelay: true },
		accountsByOrigin: {
			'https://relay.example.com': {
				ownerId: 'owner-1',
				relayDesktopId: 'desk-1',
				desktopToken: 'd'.repeat(64),
				accountEpoch: 1,
				desktopEpoch: 1,
				verificationState: 'verified',
			},
		},
		accessRoutes: {
			'11111111111111111111111111111111': {
				routeId: '11111111111111111111111111111111',
				origin: 'https://relay.example.com',
				ownerId: 'owner-1',
				relayDesktopId: 'desk-1',
				routeEpoch: 1,
				expiresAt: nowMs + 60_000,
				remoteState: 'active',
			},
			'22222222222222222222222222222222': {
				routeId: '22222222222222222222222222222222',
				origin: 'https://relay.example.com',
				ownerId: 'owner-1',
				relayDesktopId: 'desk-1',
				routeEpoch: 1,
				expiresAt: nowMs + 60_000,
				remoteState: 'paused',
			},
			'33333333333333333333333333333333': {
				routeId: '33333333333333333333333333333333',
				origin: 'https://relay.example.com',
				ownerId: 'owner-1',
				relayDesktopId: 'desk-1',
				routeEpoch: 1,
				expiresAt: nowMs - 1000,
				remoteState: 'active',
			},
		},
	})

	const targets = readActiveRelayStandbyTargets(dir, { now: nowMs })
	assert.equal(targets.length, 1)
	assert.equal(targets[0].origin, 'https://relay.example.com')
	assert.equal(targets[0].routeId, '11111111111111111111111111111111')
	assert.equal(targets[0].desktopToken, 'd'.repeat(64))

	// First call returns HTTP 500 (tests backoff), second returns wake:false, third returns wake:true.
	const seenCalls = []
	const wakes = []
	let callCount = 0
	const handle = createRelayStandby({
		profileDir: dir,
		clock: () => nowMs,
		waitMs: 25_000,
		baseBackoffMs: 10,
		maxBackoffMs: 50,
		fetchImpl: async (url, init) => {
			callCount += 1
			seenCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
			if (callCount === 1) return { ok: false, status: 500, json: async () => ({}) }
			if (callCount === 2) return { ok: true, status: 200, json: async () => ({ ok: true, wake: false }) }
			return { ok: true, status: 200, json: async () => ({ ok: true, wake: true }) }
		},
		onWake: meta => { wakes.push(meta) },
	})
	assert.equal(handle.active, true)
	await new Promise(resolve => setTimeout(resolve, 80))
	await handle.stop()

	assert.equal(wakes.length, 1)
	assert.equal(wakes[0].source, 'relay')
	assert.equal(wakes[0].routeId, '11111111111111111111111111111111')
	assert.equal(seenCalls[0].url, 'https://relay.example.com/v3/daemon/standby')
	assert.equal(seenCalls[0].headers.authorization, `Bearer ${'d'.repeat(64)}`)
	assert.equal(seenCalls[0].headers['x-narwal-route-id'], '11111111111111111111111111111111')
	assert.deepEqual(seenCalls[0].body, { waitMs: 25_000 })

	// Clean abort on stop() during an in-flight long-poll
	let aborted = false
	const handle2 = createRelayStandby({
		profileDir: dir,
		targets,
		fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
			init.signal.addEventListener('abort', () => {
				aborted = true
				reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
			}, { once: true })
		}),
		onWake: () => { assert.fail('must not wake when aborted') },
	})
	await new Promise(resolve => setTimeout(resolve, 20))
	await handle2.stop()
	assert.equal(aborted, true)
})

/* ---------------- Daemon Integration: Locale IPC + Standby Wake Ordering ---------------- */

test('NarwalDaemon: forwards IPC locale and closes standby before launching DSH on wake', async t => {
	const dir = makeTempDir(t, 'narwal-daemon-standby-int-')
	const paths = makePaths(dir)
	const events = []
	let dshRunning = false
	let capturedOnWake = null

	writeJson(join(dir, 'relay-v2', 'pairings.json'), {
		format: 3,
		records: [{ id: 'p-offline', label: 'Offline iPhone', phoneKey: 'a'.repeat(64) }],
	})

	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		bridgePort: 0,
		pollIntervalMs: 60_000,
		enableTray: false,
		enableStandby: true,
		launchOnBoot: false,
		standbyFactory: async ({ onWake }) => {
			events.push('standby-start')
			capturedOnWake = onWake
			return {
				closed: false,
				close: async () => { events.push('standby-close') },
			}
		},
		relayStandbyFactory: () => {
			events.push('relay-standby-start')
			return {
				active: true,
				stop: async () => { events.push('relay-standby-stop') },
			}
		},
		launcher: {
			probeProcess: async () => ({ running: dshRunning, pid: dshRunning ? 999 : null, source: 'mock' }),
			probeHealth: async () => ({ healthy: dshRunning, version: '0.6.11', deviceCount: 0, devices: [], pairedDevices: [] }),
			launchDsh: async () => {
				events.push('launch-dsh')
				dshRunning = true
				return { ok: true, pid: 999 }
			},
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => dshRunning,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()

	assert.deepEqual(events, ['standby-start', 'relay-standby-start'])
	assert.equal(daemon.lifecycle.snapshot().state, DAEMON_STATES.DSH_STOPPED_CLEAN)

	// IPC locale forwarding (?locale= and Accept-Language) + offline paired devices fallback
	const client = createIpcClient({ stateFile: paths.stateFile })
	const jaResp = await client.getStatus({ locale: 'ja' })
	assert.equal(jaResp.ok, true)
	assert.equal(jaResp.status.tray.locale, 'ja')
	assert.equal(jaResp.status.tray.items.find(i => i.id === 'device-p-offline').label, 'Offline iPhone')
	assert.equal(jaResp.status.tray.items.find(i => i.id === 'device-p-offline').connectionMode, 'offline')

	const acceptLangResp = await fetch(`${daemon.ipc.url}/v1/status`, {
		headers: {
			authorization: `Bearer ${daemon.ipc.token}`,
			'accept-language': 'zh-TW,zh;q=0.9,en;q=0.8',
		},
	})
	const acceptLangJson = await acceptLangResp.json()
	assert.equal(acceptLangJson.status.tray.locale, 'zh-Hant')

	// Remote wake MUST close both standby servers strictly BEFORE launching DSH
	assert.ok(capturedOnWake)
	await capturedOnWake({ source: 'lan', auth: 'v2-hmac' })
	const closeIdx = events.indexOf('standby-close')
	const relayStopIdx = events.indexOf('relay-standby-stop')
	const launchIdx = events.indexOf('launch-dsh')
	assert.ok(closeIdx >= 0 && relayStopIdx >= 0 && launchIdx >= 0)
	assert.ok(closeIdx < launchIdx, 'standby HTTP server must close before launchDsh')
	assert.ok(relayStopIdx < launchIdx, 'relay standby must stop before launchDsh')
})
