import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Readable } from 'node:stream'

import { handlePanelRequest } from '../bridge-panel.js'
import {
	DeviceNameStore,
	detectOsDeviceName,
	MAX_DEVICE_NAME_LENGTH,
	normalizeDeviceName,
	readSyncFallbackOsName,
} from '../device-name.js'

async function tempDir(t) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-device-name-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

test('OS default name detection reads real machine name per platform and never defaults to narwal', async () => {
	assert.equal(
		readSyncFallbackOsName({ platform: 'win32', env: { COMPUTERNAME: 'WIN-DEV-01' }, getHostname: () => 'fallback' }),
		'WIN-DEV-01',
	)
	assert.equal(
		readSyncFallbackOsName({ platform: 'win32', env: {}, getHostname: () => 'WIN-DEV' }),
		'WIN-DEV',
	)
	assert.equal(
		readSyncFallbackOsName({ platform: 'darwin', env: {}, getHostname: () => 'MacBook-Pro.local' }),
		'MacBook-Pro',
	)
	assert.equal(
		readSyncFallbackOsName({ platform: 'linux', env: {}, getHostname: () => 'devbox.local' }),
		'devbox',
	)
	assert.equal(
		readSyncFallbackOsName({ platform: 'linux', env: {}, getHostname: () => '' }),
		'Desktop',
	)

	const darwinFriendly = await detectOsDeviceName({
		platform: 'darwin',
		getHostname: () => 'MacBook-Pro.local',
		runExecFile: (_cmd, _args, _opts, cb) => cb(null, '张旭的 MacBook Pro\n'),
	})
	assert.equal(darwinFriendly, '张旭的 MacBook Pro')

	const darwinFallback = await detectOsDeviceName({
		platform: 'darwin',
		getHostname: () => 'Studio.local',
		runExecFile: (_cmd, _args, _opts, cb) => cb(new Error('scutil unavailable')),
	})
	assert.equal(darwinFallback, 'Studio')
})

test('normalizeDeviceName validates length, control chars, trimming, and reset', () => {
	assert.deepEqual(normalizeDeviceName(null), { ok: true, value: null })
	assert.deepEqual(normalizeDeviceName('   '), { ok: true, value: null })
	assert.deepEqual(normalizeDeviceName('  书房 Mac Studio  '), { ok: true, value: '书房 Mac Studio' })
	assert.deepEqual(normalizeDeviceName('a'.repeat(MAX_DEVICE_NAME_LENGTH)), { ok: true, value: 'a'.repeat(MAX_DEVICE_NAME_LENGTH) })
	assert.deepEqual(normalizeDeviceName('a'.repeat(MAX_DEVICE_NAME_LENGTH + 1)), { ok: false, error: 'device-name-too-long' })
	assert.deepEqual(normalizeDeviceName('line1\nline2'), { ok: false, error: 'invalid-device-name' })
	assert.deepEqual(normalizeDeviceName('bad\x00name'), { ok: false, error: 'invalid-device-name' })
	assert.deepEqual(normalizeDeviceName(12345), { ok: false, error: 'invalid-device-name' })
})

test('DeviceNameStore persists custom name, reloads across restart, and resets to OS default', async t => {
	const dir = await tempDir(t)
	const opts = { platform: 'win32', env: { COMPUTERNAME: 'WIN-DEV-01' }, getHostname: () => 'WIN-DEV-01' }
	const store = new DeviceNameStore(dir, opts)
	assert.deepEqual(store.snapshot(), {
		deviceName: 'WIN-DEV-01',
		defaultDeviceName: 'WIN-DEV-01',
		customDeviceName: null,
		isCustom: false,
	})

	const saved = store.setCustomName('  客厅游戏机  ')
	assert.equal(saved.ok, true)
	assert.equal(saved.changed, true)
	assert.deepEqual(saved.snapshot, {
		deviceName: '客厅游戏机',
		defaultDeviceName: 'WIN-DEV-01',
		customDeviceName: '客厅游戏机',
		isCustom: true,
	})

	const reloaded = new DeviceNameStore(dir, opts)
	assert.deepEqual(reloaded.snapshot(), {
		deviceName: '客厅游戏机',
		defaultDeviceName: 'WIN-DEV-01',
		customDeviceName: '客厅游戏机',
		isCustom: true,
	})

	const reset = reloaded.setCustomName(null)
	assert.equal(reset.ok, true)
	assert.equal(reset.changed, true)
	assert.deepEqual(reset.snapshot, {
		deviceName: 'WIN-DEV-01',
		defaultDeviceName: 'WIN-DEV-01',
		customDeviceName: null,
		isCustom: false,
	})
})

function mockHttpCall(bridge, { method = 'GET', url = '/stats', body = null, remoteAddress = '127.0.0.1', origin = 'dsh-app://app', host = '127.0.0.1:48317' }) {
	const chunks = body === null ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]
	const req = Readable.from(chunks)
	req.method = method
	req.url = url
	req.headers = {
		host,
		...(origin ? { origin } : {}),
		...(body !== null ? { 'content-type': 'application/json' } : {}),
	}
	req.socket = { remoteAddress }
	let status = 200
	let headers = {}
	let raw = ''
	let done
	const finished = new Promise(resolve => { done = resolve })
	const res = {
		destroyed: false,
		headersSent: false,
		writableEnded: false,
		writeHead(code, hdrs = {}) {
			status = code
			headers = hdrs
			this.headersSent = true
			return this
		},
		end(chunk = '') {
			if (chunk) raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
			this.writableEnded = true
			done()
		},
	}
	return handlePanelRequest(bridge, req, res).then(async () => {
		await finished
		return { status, headers, raw, json: raw ? (() => { try { return JSON.parse(raw) } catch { return null } })() : null }
	})
}

test('panel /stats and POST /device-name persist name and broadcast narwal/hostMeta to all connected sockets', async t => {
	const dir = await tempDir(t)
	const store = new DeviceNameStore(dir, { platform: 'win32', env: { COMPUTERNAME: 'WIN-DEV-01' }, getHostname: () => 'WIN-DEV-01' })
	const sent = []
	const bridge = {
		stopping: false,
		config: { port: 48317 },
		ctx: { get: () => null },
		log: { warn() {}, info() {} },
		store: { list: () => [], getDesktopId: () => 'desktop-1' },
		traffic: { snapshot: () => ({ days: [] }) },
		devices: new Map([
			['active-1', { sessionId: 'active-1', tokenId: 't1', label: 'iPhone', active: true, streams: new Map() }],
			['standby-2', { sessionId: 'standby-2', tokenId: 't2', label: 'iPad', active: false, streams: new Map() }],
		]),
		findToken: () => null,
		hostLabel() { return store.resolve() },
		deviceNameSnapshot() { return store.snapshot() },
		send(device, frame) { sent.push({ sessionId: device.sessionId, frame }) },
		setDeviceName(raw) {
			const res = store.setCustomName(raw)
			if (!res.ok) return res
			if (res.changed) {
				const payload = { name: res.snapshot.deviceName, isCustom: res.snapshot.isCustom }
				for (const d of this.devices.values()) this.send(d, { event: 'narwal/hostMeta', payload })
			}
			return res
		},
	}

	const stats1 = await mockHttpCall(bridge, { method: 'GET', url: '/stats' })
	assert.equal(stats1.status, 200)
	assert.equal(stats1.json.deviceName, 'WIN-DEV-01')
	assert.equal(stats1.json.defaultDeviceName, 'WIN-DEV-01')
	assert.equal(stats1.json.customDeviceName, null)
	assert.equal(stats1.json.advertiseName, 'WIN-DEV-01')

	// Non-loopback or untrusted origin rejected
	const forbidden = await mockHttpCall(bridge, { method: 'POST', url: '/device-name', body: { name: 'Evil' }, origin: 'https://evil.example' })
	assert.equal(forbidden.status, 403)

	// Invalid name rejected with 400
	const bad = await mockHttpCall(bridge, { method: 'POST', url: '/device-name', body: { name: 'a'.repeat(65) } })
	assert.equal(bad.status, 400)
	assert.equal(bad.json.error, 'device-name-too-long')

	// Valid rename updates state and broadcasts narwal/hostMeta to BOTH active and standby sockets
	const updated = await mockHttpCall(bridge, { method: 'POST', url: '/device-name', body: { name: '工作站' } })
	assert.equal(updated.status, 200)
	assert.equal(updated.json.deviceName, '工作站')
	assert.equal(updated.json.customDeviceName, '工作站')
	assert.equal(updated.json.isCustom, true)
	assert.deepEqual(sent, [
		{ sessionId: 'active-1', frame: { event: 'narwal/hostMeta', payload: { name: '工作站', isCustom: true } } },
		{ sessionId: 'standby-2', frame: { event: 'narwal/hostMeta', payload: { name: '工作站', isCustom: true } } },
	])

	// Reset to default broadcasts default OS name with isCustom: false
	sent.length = 0
	const reset = await mockHttpCall(bridge, { method: 'POST', url: '/device-name', body: { name: null } })
	assert.equal(reset.status, 200)
	assert.equal(reset.json.deviceName, 'WIN-DEV-01')
	assert.equal(reset.json.customDeviceName, null)
	assert.equal(reset.json.isCustom, false)
	assert.deepEqual(sent, [
		{ sessionId: 'active-1', frame: { event: 'narwal/hostMeta', payload: { name: 'WIN-DEV-01', isCustom: false } } },
		{ sessionId: 'standby-2', frame: { event: 'narwal/hostMeta', payload: { name: 'WIN-DEV-01', isCustom: false } } },
	])
})
