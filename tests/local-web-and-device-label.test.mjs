import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { invokeLocalWeb, revokeLocalWeb } from '../local-web.js'
import { RelayPairingStore } from '../relay-pairing-store.js'
import { isDefaultPairingLabel, sanitizeClientDeviceName } from '../relay-v2.js'

const PAIR = '1'.repeat(32)
const PHONE_KEY = 'a'.repeat(64)

function testNoise() {
	return {
		generateKeypair() {
			return {
				privateKey: randomBytes(32).toString('hex'),
				publicKey: randomBytes(32).toString('hex'),
			}
		},
	}
}

function bridgeFor(dshWebPort = 49152, bridgePort = 48317) {
	return {
		stopping: false,
		devices: new Map(),
		ctx: { get: name => (name === 'webServer' ? { port: dshWebPort, getOrigin: () => `http://127.0.0.1:${dshWebPort}` } : undefined) },
		config: { port: bridgePort },
		server: { address: () => ({ port: bridgePort }) },
		localWeb: new Map(),
		relayV2: { pairings: { paired: () => true } },
		log: { warn() {} },
	}
}

function deviceFor(transport = 'lan') {
	return {
		tokenId: PAIR,
		sessionId: 's1',
		active: true,
		transport,
		peer: {},
		disposed: false,
		streams: new Map(),
	}
}

test('openLocalWeb allows all non-DSH localhost and 127.0.0.1 ports without manual grant or session link', async t => {
	const server = createServer((_req, res) => {
		res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
		res.end('ok-local-web')
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => server.close())
	const { port } = server.address()

	const bridge = bridgeFor()
	const device = deviceFor('lan')
	t.after(() => revokeLocalWeb(bridge, PAIR))

	const first = await invokeLocalWeb(bridge, device, 'openLocalWeb', {
		url: `http://localhost:${port}/preview?foo=1#top`,
		wire: 1,
	})
	assert.equal(typeof first.id, 'string')
	assert.equal(first.path, '/preview?foo=1#top')
	assert.equal(first.wire, 1)

	const res = await invokeLocalWeb(bridge, device, 'localWebRequest', {
		id: first.id,
		method: 'GET',
		path: '/preview?foo=1',
		headers: {},
	})
	assert.equal(res.status, 200)
	assert.equal(Buffer.from(res.body, 'base64').toString('utf8'), 'ok-local-web')

	const second = await invokeLocalWeb(bridge, device, 'openLocalWeb', {
		url: `http://127.0.0.1:${port}/other`,
	})
	assert.notEqual(second.id, first.id)
	assert.equal(second.path, '/other')
})

test('openLocalWeb rejects DSH own ports and non-loopback URLs', async () => {
	const bridge = bridgeFor(55123, 48317)
	const device = deviceFor('lan')

	await assert.rejects(
		invokeLocalWeb(bridge, device, 'openLocalWeb', { url: 'http://localhost:48317/' }),
		error => error.code === 'narwal/local-web-restricted',
	)
	await assert.rejects(
		invokeLocalWeb(bridge, device, 'openLocalWeb', { url: 'http://127.0.0.1:55123/' }),
		error => error.code === 'narwal/local-web-restricted',
	)
	await assert.rejects(
		invokeLocalWeb(bridge, device, 'openLocalWeb', { url: 'https://example.com/' }),
		error => error.code === 'narwal/local-web-invalid',
	)
})

test('default pairing labels accept client deviceName while custom labels stay preserved', t => {
	assert.equal(isDefaultPairingLabel('device(1)'), true)
	assert.equal(isDefaultPairingLabel('设备(2)'), true)
	assert.equal(isDefaultPairingLabel('device-3'), true)
	assert.equal(isDefaultPairingLabel(''), true)
	assert.equal(isDefaultPairingLabel('工作手机'), false)

	assert.equal(sanitizeClientDeviceName('  xu的iPhone \n '), 'xu的iPhone')
	assert.equal(sanitizeClientDeviceName('a'.repeat(80))?.length, 64)
	assert.equal(sanitizeClientDeviceName('   '), null)
	assert.equal(sanitizeClientDeviceName(123), null)

	const dir = mkdtempSync(join(tmpdir(), 'narwal-label-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const store = new RelayPairingStore(dir, testNoise())
	const pending = store.create('设备(1)')
	const { record } = store.claim(pending, PHONE_KEY)

	const clientName = sanitizeClientDeviceName('xu的iPhone')
	if (clientName && isDefaultPairingLabel(record.label)) {
		const updated = store.relabel(record.id, clientName)
		assert.equal(updated.label, 'xu的iPhone')
	}

	const manual = store.relabel(record.id, '我的测试主力机')
	assert.equal(manual.label, '我的测试主力机')
	assert.equal(isDefaultPairingLabel(manual.label), false)
})
