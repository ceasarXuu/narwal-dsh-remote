import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto'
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
import { STANDBY_MAX_SKEW_MS, createStandbyServer, verifyStandbyWakeAuth } from '../daemon/standby-server.js'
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

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const WAKE_KEY_DOMAIN = Buffer.from('narwal-daemon-wake-v1\0', 'utf8')

function generateX25519HexPair() {
	const { privateKey, publicKey } = generateKeyPairSync('x25519')
	const privDer = privateKey.export({ format: 'der', type: 'pkcs8' })
	const pubDer = publicKey.export({ format: 'der', type: 'spki' })
	return {
		privateKey: privDer.subarray(privDer.length - 32).toString('hex'),
		publicKey: pubDer.subarray(pubDer.length - 32).toString('hex'),
	}
}

function deriveV2WakeKey({ privateKeyHex, publicKeyHex, pairId }) {
	const privateKey = createPrivateKey({
		key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(privateKeyHex, 'hex')]),
		format: 'der',
		type: 'pkcs8',
	})
	const publicKey = createPublicKey({
		key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]),
		format: 'der',
		type: 'spki',
	})
	const sharedSecret = diffieHellman({ privateKey, publicKey })
	return createHash('sha256')
		.update(Buffer.concat([WAKE_KEY_DOMAIN, Buffer.from(pairId, 'utf8'), sharedSecret]))
		.digest()
}

function signV2({ pairId, phonePrivateKeyHex, desktopPublicKeyHex, ts, method = 'POST', path = '/daemon/wake' }) {
	const wakeKey = deriveV2WakeKey({
		privateKeyHex: phonePrivateKeyHex,
		publicKeyHex: desktopPublicKeyHex,
		pairId,
	})
	const message = `${pairId}\n${ts}\n${method}\n${path}`
	return createHmac('sha256', wakeKey).update(message).digest('hex')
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

	const forbidden = new Set(['start-dsh', 'open-dsh', 'restart-dsh', 'stop-dsh', 'reset-breaker'])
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

		const hint = model.items[0]
		assert.equal(hint.id, 'purpose-hint')
		assert.equal(hint.kind, 'hint')
		assert.equal(hint.enabled, false)
		assert.equal(model.items[1].separator, true)

		const header = model.items[2]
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
		assert.equal(switches.length, 3, `locale ${locale} must have exactly 3 switches`)
		assert.deepEqual(switches.map(s => s.id), ['toggle-autostart', 'toggle-prevent-sleep', 'toggle-wake-reconnect'])
		assert.deepEqual(switches.map(s => s.action), ['toggle-autostart', 'toggle-prevent-sleep', 'toggle-wake-reconnect'])
		assert.equal(switches[0].checked, true)
		assert.equal(switches[0].enabled, true)
		assert.equal(switches[1].checked, true)
		assert.equal(switches[1].enabled, true)
		assert.ok(typeof switches[1].label === 'string' && switches[1].label.length > 0)
		assert.equal(switches[2].checked, true)
		assert.equal(switches[2].enabled, true)
		assert.ok(typeof switches[2].label === 'string' && switches[2].label.length > 0)

		const updateItems = model.items.filter(i => i.id === 'plugin-update')
		assert.equal(updateItems.length, 0, `locale ${locale} must hide plugin-update row when idle`)

		const interactive = model.items.filter(i => i.action)
		assert.equal(interactive.length, 4, `locale ${locale} must have the 3 switches + quit-daemon when no update is available`)
		assert.deepEqual(new Set(interactive.map(i => i.id)), new Set(['toggle-autostart', 'toggle-prevent-sleep', 'toggle-wake-reconnect', 'quit-daemon']))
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

test('standby-server: serves /daemon/status, enforces X25519 ECDH v2 & completed v1 Bearer auth, and closes cleanly before wake', async t => {
	const dir = makeTempDir(t, 'narwal-standby-lan-')
	const desktop = generateX25519HexPair()
	const phone = generateX25519HexPair()
	const wrongPhone = generateX25519HexPair()
	const v1Secret = 'v1-bearer-token-abcdef1234567890'
	const nowMs = 1_700_000_000_000

	writeJson(join(dir, 'relay-v2', 'pairings.json'), {
		format: 3,
		identity: {
			privateKey: desktop.privateKey,
			publicKey: desktop.publicKey,
		},
		records: [
			{ id: 'pair-completed', label: 'Phone Claimed', phoneKey: phone.publicKey },
			{ id: 'pair-pending', label: 'Phone Unclaimed', secret: '0123456789abcdef'.repeat(4), expiresAt: nowMs + 60_000 },
			{ id: 'pair-zero', label: 'Low Order Key', phoneKey: '0'.repeat(64) },
		],
	})
	writeJson(join(dir, 'narwal-server', 'tokens.json'), {
		tokens: [
			{ id: 'tok-live', label: 'iPad', deviceId: '22222222-2222-2222-2222-222222222222', secret: v1Secret },
			{ id: 'tok-unclaimed-future', label: 'Pending QR', expiresAt: new Date(nowMs + 60_000).toISOString(), secret: 'unclaimed-qr-secret-123' },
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

	// Unclaimed v1 bearer (even unexpired!) -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: { authorization: 'Bearer unclaimed-qr-secret-123' },
	})).status, 401)

	// Expired unclaimed v1 bearer -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: { authorization: 'Bearer expired-secret-123' },
	})).status, 401)

	// Incomplete v2 headers must NOT fall through to valid v1 Bearer -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${v1Secret}`,
			'x-narwal-pair-id': 'pair-completed',
		},
	})).status, 401)

	// Expired v2 timestamp (> STANDBY_MAX_SKEW_MS skew) -> 401
	const staleTs = String(nowMs - (STANDBY_MAX_SKEW_MS + 1_000))
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-completed',
			'x-narwal-ts': staleTs,
			'x-narwal-sig': signV2({
				pairId: 'pair-completed',
				phonePrivateKeyHex: phone.privateKey,
				desktopPublicKeyHex: desktop.publicKey,
				ts: staleTs,
			}),
		},
	})).status, 401)

	// Wrong phone X25519 key -> 401
	const goodTs = String(nowMs)
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-completed',
			'x-narwal-ts': goodTs,
			'x-narwal-sig': signV2({
				pairId: 'pair-completed',
				phonePrivateKeyHex: wrongPhone.privateKey,
				desktopPublicKeyHex: desktop.publicKey,
				ts: goodTs,
			}),
		},
	})).status, 401)

	// Unclaimed pending v2 pairing (even unexpired with secret field) -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-pending',
			'x-narwal-ts': goodTs,
			'x-narwal-sig': createHmac('sha256', Buffer.from('0123456789abcdef'.repeat(4), 'hex'))
				.update(`pair-pending\n${goodTs}\nPOST\n/daemon/wake`).digest('hex'),
		},
	})).status, 401)

	// Low-order all-zero phoneKey -> 401
	assert.equal((await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-zero',
			'x-narwal-ts': goodTs,
			'x-narwal-sig': '0'.repeat(64),
		},
	})).status, 401)

	// Valid v2 X25519 ECDH wake with seconds timestamp -> 200
	const secTs = String(Math.floor(nowMs / 1000))
	const wakeV2 = await fetch(`${base}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-completed',
			'x-narwal-ts': secTs,
			'x-narwal-sig': signV2({
				pairId: 'pair-completed',
				phonePrivateKeyHex: phone.privateKey,
				desktopPublicKeyHex: desktop.publicKey,
				ts: secTs,
			}),
		},
	})
	assert.equal(wakeV2.status, 200)
	assert.deepEqual(await wakeV2.json(), { ok: true, waking: true })
	await new Promise(resolve => setTimeout(resolve, 20))
	assert.equal(wakes.length, 1)
	assert.equal(wakes[0].auth, 'v2-hmac')
	assert.equal(wakes[0].pairId, 'pair-completed')

	// Fresh server to test millisecond timestamp v2 wake
	const server2 = await createStandbyServer({
		profileDir: dir,
		host: '127.0.0.1',
		port: 0,
		clock: () => nowMs,
		onWake: meta => { wakes.push(meta) },
	})
	t.after(() => server2.close())
	const wakeV2Ms = await fetch(`http://127.0.0.1:${server2.port}/daemon/wake`, {
		method: 'POST',
		headers: {
			'x-narwal-pair-id': 'pair-completed',
			'x-narwal-ts': goodTs,
			'x-narwal-sig': signV2({
				pairId: 'pair-completed',
				phonePrivateKeyHex: phone.privateKey,
				desktopPublicKeyHex: desktop.publicKey,
				ts: goodTs,
			}),
		},
	})
	assert.equal(wakeV2Ms.status, 200)

	// Fresh server to test completed v1 Bearer + clean port release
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
	const waitStart = Date.now()
	while (wakes.length < 1) {
		if (Date.now() - waitStart > 2000) throw new Error(`waitFor timeout: wakes=${wakes.length}`)
		await new Promise(resolve => setTimeout(resolve, 10))
	}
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

test('relay-standby: onWake calling await standby.stop() never deadlocks and sends best-effort wakeId ack', async t => {
	const dir = makeTempDir(t, 'narwal-standby-nondeadlock-')
	const targets = [{
		origin: 'https://relay.example.com',
		routeId: '44444444444444444444444444444444',
		desktopToken: 'e'.repeat(64),
	}]
	const calls = []
	let resolveStopped
	const stoppedPromise = new Promise(resolve => { resolveStopped = resolve })
	let wakeMeta = null

	const standby = createRelayStandby({
		profileDir: dir,
		targets,
		fetchImpl: async (url, init) => {
			const body = JSON.parse(init.body)
			calls.push({ url, body })
			if (calls.length === 1) {
				return { ok: true, status: 200, json: async () => ({ ok: true, wake: true, wakeId: 42 }) }
			}
			// Simulate slow ack response to ensure wake is never blocked by ack.
			return new Promise(resolve => {
				setTimeout(() => resolve({ ok: true, status: 200, body: { cancel: async () => {} } }), 250)
			})
		},
		onWake: async (meta) => {
			wakeMeta = meta
			await standby.stop()
			resolveStopped('stopped')
		},
	})

	const outcome = await Promise.race([
		stoppedPromise,
		new Promise((_, reject) => setTimeout(() => reject(new Error('deadlock: onWake stop() exceeded 1s')), 1000)),
	])
	assert.equal(outcome, 'stopped')
	assert.equal(wakeMeta.wakeId, 42)
	assert.deepEqual(calls[0].body, { waitMs: 25_000 })
	assert.deepEqual(calls[1].body, { waitMs: 0, ackWakeId: 42 })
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

test('NarwalDaemon: coalesces concurrent handleWake/invokeLaunchDsh and suppresses standby while launching', async t => {
	const dir = makeTempDir(t, 'narwal-daemon-coalesce-')
	const paths = makePaths(dir)
	let standbyStarts = 0
	let launchCalls = 0
	let releaseLaunch
	const launchGate = new Promise(resolve => { releaseLaunch = resolve })
	let dshRunning = false

	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		bridgePort: 0,
		pollIntervalMs: 60_000,
		enableTray: false,
		enableStandby: true,
		launchOnBoot: false,
		standbyFactory: async () => {
			standbyStarts += 1
			return { closed: false, close: async () => {} }
		},
		relayStandbyFactory: () => ({ active: false, stop: async () => {} }),
		launcher: {
			probeProcess: async () => ({ running: dshRunning, pid: dshRunning ? 1234 : null, source: 'mock' }),
			probeHealth: async () => ({ healthy: dshRunning, version: '0.6.11', deviceCount: 0, devices: [], pairedDevices: [] }),
			launchDsh: async () => {
				launchCalls += 1
				await launchGate
				dshRunning = true
				return { ok: true, pid: 1234 }
			},
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => dshRunning,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()
	assert.equal(standbyStarts, 1)

	const wake1 = daemon.handleWake({ source: 'lan' })
	await new Promise(resolve => setTimeout(resolve, 20))
	assert.equal(daemon.launching, true)
	assert.equal(launchCalls, 1)

	// Standby must NOT restart while a launch is in flight.
	await daemon.syncStandby()
	assert.equal(standbyStarts, 1)

	const wake2 = daemon.handleWake({ source: 'relay' })
	const manualLaunch = daemon.invokeLaunchDsh({ background: false, context: 'manual' })
	await new Promise(resolve => setTimeout(resolve, 10))
	assert.equal(launchCalls, 1)

	releaseLaunch()
	const [r1, r2, r3] = await Promise.all([wake1, wake2, manualLaunch])
	assert.equal(r1.ok, true)
	assert.equal(r2.ok, true)
	assert.equal(r2.coalesced, true)
	assert.equal(r3.ok, true)
	assert.equal(launchCalls, 1)
	assert.equal(daemon.launching, false)
	assert.equal(standbyStarts, 1)
})

test('tray model includes localized purpose hint across all supported locales and tray-windows.ps1 handles it', () => {
	for (const locale of SUPPORTED_TRAY_LOCALES) {
		const model = buildTrayModel({ dshRunning: false, pairedDevices: [], autostartEnabled: false }, { locale })
		assert.equal(model.items[0]?.id, 'purpose-hint', `expected purpose-hint first for ${locale}`)
		assert.equal(model.items[0]?.kind, 'hint')
		assert.equal(model.items[0]?.enabled, false)
		assert.ok(model.items[0]?.label?.includes('DeepSeek Harness'), `hint should mention DeepSeek Harness for ${locale}`)
		assert.equal(model.items[1]?.separator, true)
	}
})

test('tray-windows.ps1 parses with zero syntax errors under Windows PowerShell', { skip: process.platform !== 'win32' }, () => {
	const psPath = join(process.cwd(), 'daemon', 'tray-windows.ps1')
	const script = [
		'$errors = $null',
		'$tokens = $null',
		`[void][System.Management.Automation.Language.Parser]::ParseFile('${psPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)`,
		'if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }',
		'Write-Output "PS1_PARSE_OK"',
	].join('; ')
	const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
	assert.match(output, /PS1_PARSE_OK/)
})

test('daemon resolves DSH desktop and custom profile narwal-server dirs for v2/v1 wake auth, relay standby, and paired devices', t => {
	const rootDir = makeTempDir(t, 'narwal-dsh-root-')
	const desktopDataDir = join(rootDir, 'profiles', 'desktop', 'narwal-server')
	const workDataDir = join(rootDir, 'profiles', 'work', 'narwal-server')
	const desktop = generateX25519HexPair()
	const phone = generateX25519HexPair()
	const wrongPhone = generateX25519HexPair()
	const v1Secret = 'desktop-profile-v1-secret-987654'
	const nowMs = 1_700_000_000_000
	const ts = String(Math.floor(nowMs / 1000))

	writeJson(join(desktopDataDir, 'relay-v2', 'pairings.json'), {
		format: 3,
		identity: { privateKey: desktop.privateKey, publicKey: desktop.publicKey },
		records: [
			{ id: 'win-pair-001', label: 'iPhone 14', phoneKey: phone.publicKey },
		],
	})
	writeJson(join(desktopDataDir, 'tokens.json'), {
		tokens: [
			{ id: 'win-v1-001', label: 'Legacy iPad', deviceId: '11111111-1111-1111-1111-111111111111', secret: v1Secret },
		],
	})
	writeJson(join(desktopDataDir, 'relay-v2', 'access-v1.json'), {
		format: 1,
		policy: { enabled: true, defaultAllowRelay: true },
		accountsByOrigin: {
			'https://astropath.work': {
				ownerId: 'owner-d',
				relayDesktopId: 'desk-d',
				desktopToken: 'tok-desktop-active',
			},
		},
		accessRoutes: {
			r1: {
				origin: 'https://astropath.work',
				routeId: 'route-win-1',
				ownerId: 'owner-d',
				relayDesktopId: 'desk-d',
				remoteState: 'active',
				expiresAt: nowMs + 60_000,
			},
		},
	})
	writeJson(join(workDataDir, 'relay-v2', 'pairings.json'), {
		format: 3,
		identity: { privateKey: desktop.privateKey, publicKey: desktop.publicKey },
		records: [
			{ id: 'work-pair-002', label: 'Work iPhone', phoneKey: phone.publicKey },
		],
	})

	// v2 HMAC wake auth against root ~/.dsh (including 90s clock drift tolerated by 5m skew window)
	const goodHeaders = {
		'x-narwal-pair-id': 'win-pair-001',
		'x-narwal-ts': ts,
		'x-narwal-sig': signV2({
			pairId: 'win-pair-001',
			phonePrivateKeyHex: phone.privateKey,
			desktopPublicKeyHex: desktop.publicKey,
			ts,
		}),
	}
	assert.deepEqual(
		verifyStandbyWakeAuth({ headers: goodHeaders, method: 'POST', path: '/daemon/wake', profileDir: rootDir, now: nowMs }),
		{ attempted: true, ok: true, auth: 'v2-hmac', pairId: 'win-pair-001' },
	)
	const driftedTs = String(Math.floor((nowMs - 90_000) / 1000))
	const driftedHeaders = {
		'x-narwal-pair-id': 'win-pair-001',
		'x-narwal-ts': driftedTs,
		'x-narwal-sig': signV2({
			pairId: 'win-pair-001',
			phonePrivateKeyHex: phone.privateKey,
			desktopPublicKeyHex: desktop.publicKey,
			ts: driftedTs,
		}),
	}
	assert.deepEqual(
		verifyStandbyWakeAuth({ headers: driftedHeaders, method: 'POST', path: '/daemon/wake', profileDir: rootDir, now: nowMs }),
		{ attempted: true, ok: true, auth: 'v2-hmac', pairId: 'win-pair-001' },
	)

	// Wrong signature and unknown pairId remain fail-closed
	const badHeaders = {
		'x-narwal-pair-id': 'win-pair-001',
		'x-narwal-ts': ts,
		'x-narwal-sig': signV2({
			pairId: 'win-pair-001',
			phonePrivateKeyHex: wrongPhone.privateKey,
			desktopPublicKeyHex: desktop.publicKey,
			ts,
		}),
	}
	assert.equal(
		verifyStandbyWakeAuth({ headers: badHeaders, method: 'POST', path: '/daemon/wake', profileDir: rootDir, now: nowMs }).ok,
		false,
	)
	const unknownHeaders = {
		'x-narwal-pair-id': 'missing-pair-999',
		'x-narwal-ts': ts,
		'x-narwal-sig': signV2({
			pairId: 'missing-pair-999',
			phonePrivateKeyHex: phone.privateKey,
			desktopPublicKeyHex: desktop.publicKey,
			ts,
		}),
	}
	assert.equal(
		verifyStandbyWakeAuth({ headers: unknownHeaders, method: 'POST', path: '/daemon/wake', profileDir: rootDir, now: nowMs }).ok,
		false,
	)

	// v1 Bearer auth against profiles/desktop/narwal-server/tokens.json
	assert.deepEqual(
		verifyStandbyWakeAuth({ headers: { authorization: `Bearer ${v1Secret}` }, profileDir: rootDir, now: nowMs }),
		{ attempted: true, ok: true, auth: 'v1-bearer', tokenId: 'win-v1-001' },
	)

	// Relay standby targets from profiles/desktop/narwal-server/relay-v2/access-v1.json
	assert.deepEqual(readActiveRelayStandbyTargets(rootDir, { now: nowMs }), [
		{ origin: 'https://astropath.work', routeId: 'route-win-1', desktopToken: 'tok-desktop-active' },
	])

	// Paired devices across desktop + custom work profiles
	const devices = readPersistedPairedDevices(rootDir)
	assert.deepEqual(
		devices.map(d => ({ id: d.id, label: d.label })),
		[
			{ id: 'win-pair-001', label: 'iPhone 14' },
			{ id: 'work-pair-002', label: 'Work iPhone' },
			{ id: 'win-v1-001', label: 'Legacy iPad' },
		],
	)
})

test('NarwalDaemon.snapshot includes non-empty version string for upgrade detection', () => {
	const daemon = new NarwalDaemon({
		paths: makePaths(join(tmpdir(), `narwal-ver-${process.pid}`)),
		enableTray: false,
		enableStandby: false,
		enableSleepGuard: false,
		enableWakeWatchdog: false,
		enableAutoUpdateCheck: false,
	})
	const snap = daemon.snapshot()
	assert.equal(typeof snap.version, 'string')
	assert.ok(snap.version.length > 0, 'snapshot.version must be non-empty')
})
