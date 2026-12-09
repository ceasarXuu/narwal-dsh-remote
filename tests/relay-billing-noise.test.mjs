// #10 D：真实 Noise 激活后的能力位与权益快照只走加密控制帧；Relay 侧只收到匿名计量。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { STATUS_CODES, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { WebSocket, WebSocketServer } from 'ws'

import { RelayAccessHttp } from '../relay-access-http.js'
import { entitlementSnapshot, startBillingRelay } from './helpers/relay-billing-mock.mjs'
import { phoneClient } from './helpers/noise-phone.mjs'

const noiseDir = process.env.NARWAL_NOISE_DIR
const hasNoise = Boolean(noiseDir)
const PAIR = '4'.repeat(32)
const DESKTOP_TOKEN = 'd'.repeat(64)
const PHONE_TOKEN = 'e'.repeat(64)
const AUTHORITY = '3'.repeat(32)

async function loadNoise() {
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDir), 'node.mjs')).href)
	return loadNodeNoise()
}

function accessState(origin, pairId, phoneKey) {
	return {
		format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true }, targetOrigin: origin,
		accountsByOrigin: { [origin]: { ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: 'a'.repeat(64),
			desktopToken: DESKTOP_TOKEN, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' } },
		accessRoutes: { [PAIR]: { routeId: PAIR, origin, ownerId: 'owner_1', relayDesktopId: 'desk_1',
			routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: PHONE_TOKEN } },
		devices: { [pairId]: { phoneKey, allowRelay: true, authorityId: AUTHORITY, revision: 2,
			authorityState: 'granted', selectedRoute: { kind: 'access', origin, routeId: PAIR } } },
		pendingOps: [], receipts: [],
	}
}

async function harness(t, origin) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-billing-noise-'))
	const noise = await loadNoise()
	const server = createServer()
	const v2wss = new WebSocketServer({ noServer: true, maxPayload: 65535, perMessageDeflate: false })
	const bridge = {
		store: { dir }, log: { info() {}, warn() {} }, config: {}, stopping: false,
		deps: { WS: WebSocket, WebSocketServer: v2wss }, v2wss, push: null, attachmentUploads: { revoke() {} },
		rejectUpgrade(socket, status) {
			socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
			socket.destroy()
		},
		async attach() {},
	}
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = new RelayV2(bridge, noise, { http: new RelayAccessHttp({ timeoutMs: 2_000 }) })
	const pending = relay.pairings.create('billing')
	const keypair = noise.generateKeypair()
	const record = relay.pairings.claim(pending, keypair.publicKey).record
	const pair = { id: record.id, phoneKey: keypair.publicKey, phonePrivateKey: keypair.privateKey,
		desktopPublicKey: relay.pairings.identity.publicKey }
	await relay.access.update(() => relay.access.load(), () => accessState(origin, pair.id, pair.phoneKey))
	server.on('upgrade', (req, socket, head) => {
		const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id')
		const record = relay.pairings.paired(id)
		v2wss.handleUpgrade(req, socket, head, ws => relay.accept(ws, 'session', record, 'relay'))
	})
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const url = `ws://127.0.0.1:${server.address().port}/v2/ws?id=${pair.id}`
	t.after(async () => {
		relay.stop(); v2wss.close()
		await new Promise(done => server.close(done))
		await rm(dir, { recursive: true, force: true })
	})
	return { relay, pair, url, noise, bridge }
}

const withTimeout = (promise, ms, label) => new Promise((resolvePromise, rejectPromise) => {
	const timer = setTimeout(() => rejectPromise(new Error(`timeout: ${label}`)), ms)
	promise.then(value => { clearTimeout(timer); resolvePromise(value) }, error => { clearTimeout(timer); rejectPromise(error) })
})

test('activated advertises relayBillingV1 and delivers the route entitlement inside Noise', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const billing = await startBillingRelay(t, { routeId: PAIR, snapshot: entitlementSnapshot({ plan: 'pro', revision: 4 }) })
	const { pair, url, noise } = await harness(t, billing.url)
	const client = phoneClient(noise, pair, pair.id, url)
	/* Relay 传输先由中继转交明文 ready，再开始 Noise 握手。 */
	await new Promise(resolve => client.socket.once('open', resolve))
	client.socket.send(JSON.stringify({ type: 'ready' }))
	await client.handshake()
	const offer = await client.next()
	assert.equal(offer.type, 'offer')
	assert.equal(offer.capabilities.relayBillingV1, true)

	client.send({ type: 'activate', relayAccess: true, capabilities: { relayAccessV1: true, relayBillingV1: true } })
	const activated = await withTimeout(client.next(), 4_000, 'activated')
	assert.equal(activated.type, 'activated')
	assert.equal(typeof activated.relayAccess, 'object')
	/* activated 后的首份快照必须是标准 Noise 业务帧里的 JSON-RPC 通知。 */
	const notification = await withTimeout((async () => {
		for (;;) {
			const frame = await client.next()
			if (frame.method === 'narwal.billing.entitlement') return frame
		}
	})(), 6_000, 'billing notification')
	assert.equal(notification.jsonrpc, '2.0')
	assert.equal(notification.params.routeId, PAIR)
	assert.equal(typeof notification.params.connectionGen, 'number')
	assert.equal(notification.params.entitlement.plan, 'pro')
	assert.equal(notification.params.entitlement.entitlementRevision, 4)
	const framed = client.frames.find(entry => entry.value === notification)
	assert.equal(framed?.framed, true, 'billing notifications must carry the business frame flag')
	for (const call of billing.state.calls) {
		for (const forbidden of ['name', 'url', 'path', 'body', 'content', 'chat', 'desktopToken', 'privateKey']) {
			assert.equal(Object.hasOwn(call.body, forbidden), false, `Relay must not see ${forbidden}`)
		}
	}
	client.socket.close()
})
