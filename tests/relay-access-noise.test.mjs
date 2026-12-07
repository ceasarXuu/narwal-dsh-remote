// 真实 Noise 下的加密授权下发：offer 能力合并、胜出候选校验与 activated.relayAccess
// 的 P0 精确字段（granted/paused/revoked/unconfigured）。
//
// 运行：NARWAL_NOISE_DIR=<repo>/packages/relay-crypto/dist/node node --test tests/
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { STATUS_CODES, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { WebSocket, WebSocketServer } from 'ws'

import { parseRelayOrigin, readRelayAccess } from '../vendor/relay-access.mjs'
import { phoneClient } from './helpers/noise-phone.mjs'

const noiseDir = process.env.NARWAL_NOISE_DIR
const hasNoise = Boolean(noiseDir)
const ORIGIN = 'https://astropath.work'
const PHONE_TOKEN = 'e'.repeat(64), DESKTOP_TOKEN = 'd'.repeat(64), ACCOUNT_TOKEN = 'a'.repeat(64)
const AUTHORITY = '3'.repeat(32), ROUTE = '4'.repeat(32)

async function loadNoise() {
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDir), 'node.mjs')).href)
	return loadNodeNoise()
}

async function harness(t) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-access-noise-'))
	const noise = await loadNoise()
	const server = createServer()
	const v2wss = new WebSocketServer({ noServer: true, maxPayload: 65535, maxFragments: 8,
		maxBufferedChunks: 128, maxPendingAutoPongs: 8, perMessageDeflate: false })
	const bridge = {
		store: { dir }, log: { info() {}, warn() {} }, config: {}, stopping: false,
		deps: { WS: WebSocket, WebSocketServer }, v2wss, push: null, attachmentUploads: { revoke() {} },
		rejectUpgrade(socket, status) {
			socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
			socket.destroy()
		},
		async attach() {},
	}
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = new RelayV2(bridge, noise)
	const pending = relay.pairings.create('relay access')
	const keypair = noise.generateKeypair()
	const record = relay.pairings.claim(pending, keypair.publicKey).record
	const pair = { id: record.id, phoneKey: keypair.publicKey, phonePrivateKey: keypair.privateKey, desktopPublicKey: relay.pairings.identity.publicKey }
	server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head, new URL(req.url, 'http://127.0.0.1')))
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const url = `ws://127.0.0.1:${server.address().port}/v2/ws?id=${pair.id}`
	t.after(async () => {
		relay.stop(); v2wss.close()
		await new Promise(done => server.close(done))
		await rm(dir, { recursive: true, force: true })
	})
	return { relay, pair, url, noise, bridge }
}

function authorizationState(state, overrides = {}) {
	const device = { phoneKey: state.pairing.phoneKey, allowRelay: true, authorityId: AUTHORITY, revision: 5,
		authorityState: 'granted', selectedRoute: { kind: 'access', origin: ORIGIN, routeId: ROUTE } }
	return {
		format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: false }, targetOrigin: ORIGIN,
		accountsByOrigin: { [ORIGIN]: { ownerId: 'owner_1', relayDesktopId: 'desk_1', accountEpoch: 1, desktopEpoch: 1,
			verificationState: 'verified', desktopToken: DESKTOP_TOKEN, accountToken: ACCOUNT_TOKEN } },
		accessRoutes: { [ROUTE]: { routeId: ROUTE, origin: ORIGIN, ownerId: 'owner_1', relayDesktopId: 'desk_1',
			routeEpoch: 2, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: PHONE_TOKEN } },
		devices: { [state.pairing.id]: { ...device, ...overrides.device } },
		pendingOps: [], receipts: [], ...overrides.state,
	}
}

async function writeState(relay, pair, overrides = {}) {
	const current = relay.access.load()?.devices?.[pair.id]
	await relay.access.update(() => relay.access.load(), () => {
		const next = authorizationState({ pairing: pair }, overrides)
		// 保持权威水位单调：测试只改策略/状态，不伪造低号修订。
		if (current) { next.devices[pair.id].revision = current.revision; next.devices[pair.id].authorityId = current.authorityId }
		return next
	})
}

async function connect({ pair, url, noise }) {
	const client = phoneClient(noise, pair, pair.id, url)
	await client.handshake()
	const offer = await client.next()
	assert.equal(offer.type, 'offer')
	return { client, offer }
}

const withTimeout = (promise, ms, label) => new Promise((resolvePromise, rejectPromise) => {
	const timer = setTimeout(() => rejectPromise(new Error(`timeout: ${label}`)), ms)
	promise.then(value => { clearTimeout(timer); resolvePromise(value) }, error => { clearTimeout(timer); rejectPromise(error) })
})

async function activate(client, relayAccess) {
	client.send({ type: 'activate', ...(relayAccess === undefined ? {} : { relayAccess }) })
	return withTimeout(client.next(), 4_000, 'activated')
}

test('offer 合并 relayAccessV1 与 refreshRead，granted 精确下发 v3 路线', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const env = await harness(t)
	await writeState(env.relay, env.pair)
	const { client, offer } = await connect(env)
	assert.deepEqual([offer.capabilities.relayAccessV1, offer.capabilities.refreshRead], [true, true])
	const activated = await activate(client, true)
	assert.equal(activated.type, 'activated')
	const read = readRelayAccess(activated.relayAccess, { allowLoopbackPlaintext: true })
	assert.equal(read.ok, true, `relayAccess must match P0: ${read.reason}`)
	assert.deepEqual(read.access.authority, {
		authorityId: AUTHORITY, revision: 5, state: 'granted',
		dial: { kind: 'access', origin: ORIGIN, routeId: ROUTE, phoneToken: PHONE_TOKEN, expiresAt: read.access.authority.dial.expiresAt },
	})
	assert.ok(read.access.authority.dial.expiresAt > Date.now())
	assert.equal(read.access.authority.dial.resume, undefined)
	assert.equal(parseRelayOrigin(read.access.authority.dial.origin), ORIGIN)
	client.socket.close()
})

test('paused 只带原路线指针；revoked/unconfigured 无拨号材料', { skip: !hasNoise, timeout: 30_000 }, async t => {
	const env = await harness(t)
	await writeState(env.relay, env.pair, { device: { allowRelay: false, authorityState: 'paused' } })
	let revision = env.relay.access.verify().devices[env.pair.id].revision
	let session = await connect(env)
	let activated = await activate(session.client, true)
	assert.deepEqual(activated.relayAccess.authority, {
		authorityId: AUTHORITY, revision, state: 'paused',
		dial: { kind: 'access', origin: ORIGIN, routeId: ROUTE },
	})
	assert.equal(Object.hasOwn(activated.relayAccess.authority.dial, 'phoneToken'), false)
	assert.equal(Object.hasOwn(activated.relayAccess.authority.dial, 'resume'), false)
	assert.equal(Object.hasOwn(activated.relayAccess.authority.dial, 'expiresAt'), false)
	session.client.socket.close()

	await writeState(env.relay, env.pair, { device: { authorityState: 'revoked', allowRelay: true } })
	revision = env.relay.access.verify().devices[env.pair.id].revision
	session = await connect(env)
	activated = await activate(session.client, true)
	assert.deepEqual(activated.relayAccess.authority, { authorityId: AUTHORITY, revision, state: 'revoked' })
	assert.equal(Object.hasOwn(activated.relayAccess.authority, 'dial'), false)
	session.client.socket.close()

	// 新设备尚未配置任何路线：unconfigured，且仍保留 authorityId/revision 以便手机绑定水位。
	await writeState(env.relay, env.pair, { device: { selectedRoute: 'none', authorityState: 'unconfigured', allowRelay: false },
		state: { accessRoutes: {} } })
	revision = env.relay.access.verify().devices[env.pair.id].revision
	session = await connect(env)
	activated = await activate(session.client, true)
	assert.deepEqual(activated.relayAccess.authority, { authorityId: AUTHORITY, revision, state: 'unconfigured' })
	const read = readRelayAccess(activated.relayAccess, { allowLoopbackPlaintext: true })
	assert.equal(read.ok, true, `unconfigured must match P0: ${read.reason}`)
	session.client.socket.close()
})

test('未回显严格 true 或 pairing 已换绑定：不下发且不把候选当胜出', { skip: !hasNoise, timeout: 20_000 }, async t => {
	const env = await harness(t)
	await writeState(env.relay, env.pair)
	let session = await connect(env)
	let activated = await activate(session.client, undefined)
	assert.equal(activated.type, 'activated')
	assert.equal(Object.hasOwn(activated, 'relayAccess'), false)
	session.client.socket.close()

	session = await connect(env)
	activated = await activate(session.client, false)
	assert.equal(activated.type, 'activated')
	assert.equal(Object.hasOwn(activated, 'relayAccess'), false)
	session.client.socket.close()

	// 非布尔/字符串 "true" 不算回显。
	session = await connect(env)
	activated = await activate(session.client, 'true')
	assert.equal(Object.hasOwn(activated, 'relayAccess'), false)
	session.client.socket.close()

	// 发出 offer 后绑定被换走：胜出候选不再属于同一 phoneKey，必须终止且不下发。
	session = await connect(env)
	const replacement = '7'.repeat(64)
	env.relay.pairings.records = env.relay.pairings.records.map(record => record.id === env.pair.id ? { ...record, phoneKey: replacement } : record)
	session.client.send({ type: 'activate', relayAccess: true })
	const outcome = await withTimeout(Promise.race([session.client.closed.then(() => 'closed'), session.client.next().then(() => 'control')]),
		4_000, 'pairing binding change')
	assert.equal(outcome, 'closed')
})
test('合法快照下 access 设备 phoneKey 不一致或缺键：三方差分仍省略授权', { skip: !hasNoise, timeout: 25_000 }, async t => {
	// 首次发布即写入不同 phoneKey：水位绑定与 access 一致，verify 通过。
	const mismatched = await harness(t)
	await writeState(mismatched.relay, mismatched.pair, { device: { phoneKey: '6'.repeat(64) } })
	mismatched.relay.access.verify()
	let session = await connect(mismatched)
	let activated = await activate(session.client, true)
	assert.equal(Object.hasOwn(activated, 'relayAccess'), false)
	session.client.socket.close()

	// 合法快照中独立缺键（可选字段为空）。
	const missing = await harness(t)
	await writeState(missing.relay, missing.pair, { device: { phoneKey: undefined } })
	missing.relay.access.verify()
	session = await connect(missing)
	activated = await activate(session.client, true)
	assert.equal(Object.hasOwn(activated, 'relayAccess'), false)
	session.client.socket.close()
})

test('双候选竞态只允许一个胜出；reachability 变化不推进授权 revision', { skip: !hasNoise, timeout: 25_000 }, async t => {
	const env = await harness(t)
	await writeState(env.relay, env.pair)
	const older = await connect(env)
	const newer = await connect(env)
	// 较新的候选（更大的 offer generation）胜出；较旧候选之后不能接管。
	const activated = await activate(newer.client, true)
	const revision = activated.relayAccess.authority.revision
	assert.equal(activated.relayAccess.authority.state, 'granted')
	older.client.send({ type: 'activate', relayAccess: true })
	const outcome = await withTimeout(Promise.race([older.client.closed.then(() => 'closed'), older.client.next().then(control => control)]),
		4_000, 'older candidate')
	assert.equal(outcome, 'closed')
	assert.equal(env.relay.active.size, 1)
	older.client.socket.close()
	newer.client.socket.close()
	// reachability 只是观测：更新后新连接的 authority revision 不变。
	env.relay.controller.markUnavailable(env.pair.id, 'test-network')
	const third = await connect(env)
	const observed = await activate(third.client, true)
	assert.deepEqual([observed.relayAccess.authority.revision, observed.relayAccess.reachability.state], [revision, 'unavailable'])
	third.client.socket.close()
})
