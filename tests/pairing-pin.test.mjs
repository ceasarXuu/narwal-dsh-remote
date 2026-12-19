import test from 'node:test'
import assert from 'node:assert/strict'

import { v2PairingPinRequest } from '../bridge-pairing.js'

const VALID_ID = 'a'.repeat(32)
const VALID_KEY = 'b'.repeat(64)
const VALID_SECRET = 'c'.repeat(64)

function createMockRes() {
	return {
		statusCode: null,
		headers: null,
		body: '',
		destroyed: false,
		writeHead(status, headers = {}) {
			this.statusCode = status
			this.headers = headers
			return this
		},
		end(chunk = '') {
			this.body += chunk
		},
	}
}

function createMockBridge(fetchImpl) {
	return {
		stopping: false,
		config: { port: 48317, lanHost: '192.168.1.42', relayV2: { url: 'https://relay.example.test' } },
		hostLabel: () => 'Test-Mac',
		fetchImpl,
		relayV2: {
			pairings: {
				identity: { publicKey: VALID_KEY },
				pending: (id) => (id === VALID_ID ? { id, secret: VALID_SECRET } : null),
			},
		},
	}
}

test('v2PairingPinRequest rejects non-local callers with 403', async () => {
	const res = createMockRes()
	const bridge = createMockBridge(async () => { throw new Error('should not fetch') })
	const url = new URL(`http://127.0.0.1:48317/v2/pairing-pin?id=${VALID_ID}`)
	await v2PairingPinRequest(bridge, {}, res, url, {}, false)
	assert.equal(res.statusCode, 403)
})

test('v2PairingPinRequest registers 6-digit PIN with Relay, caches per id, and supports refresh=1', async () => {
	let calls = 0
	const seenUris = []
	const bridge = createMockBridge(async (endpoint, init) => {
		calls += 1
		assert.equal(endpoint, 'https://relay.example.test/v3/pairing-pins')
		assert.equal(init.method, 'POST')
		const body = JSON.parse(init.body)
		seenUris.push(body.uri)
		return {
			ok: true,
			status: 200,
			json: async () => ({
				ok: true,
				pin: calls === 1 ? '482913' : '019283',
				expiresAt: Date.now() + 300_000,
				ttlSeconds: 300,
			}),
		}
	})

	const res1 = createMockRes()
	await v2PairingPinRequest(bridge, {}, res1, new URL(`http://127.0.0.1:48317/v2/pairing-pin?id=${VALID_ID}`), {}, true)
	assert.equal(res1.statusCode, 200)
	const json1 = JSON.parse(res1.body)
	assert.equal(json1.ok, true)
	assert.equal(json1.pin, '482913')
	assert.equal(calls, 1)
	assert.match(seenUris[0], /^narwal:\/\/pair\?v=2&/)

	// Cached hit should not hit Relay again
	const res2 = createMockRes()
	await v2PairingPinRequest(bridge, {}, res2, new URL(`http://127.0.0.1:48317/v2/pairing-pin?id=${VALID_ID}`), {}, true)
	assert.equal(res2.statusCode, 200)
	assert.equal(JSON.parse(res2.body).pin, '482913')
	assert.equal(calls, 1)

	// refresh=1 requests a new PIN
	const res3 = createMockRes()
	await v2PairingPinRequest(bridge, {}, res3, new URL(`http://127.0.0.1:48317/v2/pairing-pin?id=${VALID_ID}&refresh=1`), {}, true)
	assert.equal(res3.statusCode, 200)
	assert.equal(JSON.parse(res3.body).pin, '019283')
	assert.equal(calls, 2)
})

test('v2PairingPinRequest rejects non-6-digit PIN from upstream', async () => {
	const bridge = createMockBridge(async () => ({
		ok: true,
		status: 200,
		json: async () => ({ ok: true, pin: 'AB12CD', expiresAt: Date.now() + 300_000, ttlSeconds: 300 }),
	}))
	const res = createMockRes()
	await v2PairingPinRequest(bridge, {}, res, new URL(`http://127.0.0.1:48317/v2/pairing-pin?id=${VALID_ID}`), {}, true)
	assert.equal(res.statusCode, 503)
	assert.equal(JSON.parse(res.body).error, 'pin-unavailable')
})

test('v2PairingPinRequest surfaces 429 rate limiting', async () => {
	const bridge = createMockBridge(async () => ({
		ok: false,
		status: 429,
		json: async () => ({ ok: false, error: 'rate_limited' }),
	}))
	const res = createMockRes()
	await v2PairingPinRequest(bridge, {}, res, new URL(`http://127.0.0.1:48317/v2/pairing-pin?id=${VALID_ID}`), {}, true)
	assert.equal(res.statusCode, 429)
	assert.equal(JSON.parse(res.body).error, 'pin-rate-limited')
})
