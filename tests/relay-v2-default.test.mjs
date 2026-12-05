// 产品内置公网 Relay 接入（默认 origin + 面板邀请码）。
//
// 约束来源（PRD PD4 / PD5）：
// - 桌面插件默认指向 https://astropath.work，用户不必配置环境变量；
// - 面板只拿到脱敏摘要，绝不泄露 token / resume / secret / host 凭据；
// - 邀请码留空仍是纯直连配对（CI 契约），无效邀请必须回 422。
//
// 运行：node --test tests/
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DEFAULT_RELAY_URL, RelayV2, configuredRelayUrl } from '../relay-v2.js'
import { publicPairing } from '../relay-pairing-store.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
// 本文件内的凭据哨兵：任何一条出现在面板响应里都视为泄露。
const SENTINEL = {
	hostToken: 'c'.repeat(64), hostResume: 'd'.repeat(64), phoneToken: 'e'.repeat(64), phoneResume: 'f'.repeat(64),
}

/** RelayV2 只用到 noise 的 generateKeypair；兑换路径不碰 Noise 会话。 */
const stubNoise = { generateKeypair: () => ({ privateKey: KEY_A, publicKey: KEY_B }) }

async function relayFor(t, config = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-relay-default-'))
	const bridge = { store: { dir, list: () => [] }, log: { info() {}, warn() {} }, config, stopping: false }
	const relay = new RelayV2(bridge, stubNoise)
	t.after(async () => {
		relay.stop()
		await rm(dir, { recursive: true, force: true })
	})
	return { relay, bridge, dir }
}

function withEnv(t, values) {
	const previous = {}
	for (const [key, value] of Object.entries(values)) {
		previous[key] = process.env[key]
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	})
}

function grant(expiresAt = Math.floor(Date.now() / 1000) + 600) {
	return JSON.stringify({
		host_token: SENTINEL.hostToken, host_resume: SENTINEL.hostResume,
		phone_token: SENTINEL.phoneToken, phone_resume: SENTINEL.phoneResume, expires_at: expiresAt,
	})
}

/** 本地 mock Relay：只记录收到的兑换请求，不消耗任何公网配额。 */
async function mockRelay(t) {
	const calls = []
	const server = createServer((req, res) => {
		calls.push({ path: req.url, authorization: req.headers.authorization })
		if (req.method !== 'POST' || req.url !== '/v2/invites/redeem') {
			res.writeHead(404).end()
			return
		}
		if (req.headers.authorization !== `Bearer ${KEY_A}`) {
			res.writeHead(401).end()
			return
		}
		res.writeHead(201, { 'content-type': 'application/json' }).end(grant())
	})
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
	return { calls, url: `http://127.0.0.1:${server.address().port}` }
}

/* ---------------- 默认 origin 与优先级 ---------------- */

test('ships the public relay origin as the product default', () => {
	assert.equal(DEFAULT_RELAY_URL, 'https://astropath.work')
})

test('configured relay url prefers env, then desktop config, then the default', t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	assert.equal(configuredRelayUrl({ config: {} }), DEFAULT_RELAY_URL)
	assert.equal(configuredRelayUrl({ config: { relayV2: { url: 'https://config.example' } } }), 'https://config.example')
	process.env.NARWAL_RELAY_URL = 'https://env.example'
	assert.equal(configuredRelayUrl({ config: { relayV2: { url: 'https://config.example' } } }), 'https://env.example')
	assert.equal(configuredRelayUrl(undefined), 'https://env.example')
})

/* ---------------- create()：邀请码语义 ---------------- */

test('create() without any invite stays a pure direct pairing', async t => {
	withEnv(t, { NARWAL_RELAY_INVITE: undefined, NARWAL_RELAY_URL: undefined })
	const { relay } = await relayFor(t)
	const record = await relay.create('direct')
	assert.ok(record?.id)
	assert.equal(record.relay, undefined)
	assert.equal(publicPairing(record).relayEnabled, false)
})

test('create(label, { invite }) redeems against the configured origin without an explicit url', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: mock.url, NARWAL_RELAY_INVITE: undefined })
	const { relay } = await relayFor(t)
	const record = await relay.create('invited', { invite: KEY_A })
	assert.ok(record?.id)
	// 兑换走显式 http origin，记录里保存拨号用的 ws origin。
	assert.equal(record.relay.url, mock.url.replace(/^http:/, 'ws:'))
	assert.equal(mock.calls.length, 1)
	assert.equal(mock.calls[0].path, '/v2/invites/redeem')
	// 凭据留在配对记录内，供桌面拨号使用。
	assert.deepEqual(record.relay.host, { token: SENTINEL.hostToken, resume: SENTINEL.hostResume })
	assert.deepEqual(record.relay.phone, { token: SENTINEL.phoneToken, resume: SENTINEL.phoneResume })
})

test('create(label, { invite }) falls back to the desktop config origin', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const { relay } = await relayFor(t, { relayV2: { url: mock.url } })
	const record = await relay.create('invited-config', { invite: KEY_A })
	assert.equal(record.relay.url, mock.url.replace(/^http:/, 'ws:'))
	assert.equal(mock.calls.length, 1)
})

test('an invite-only relay without env or config targets the built-in public origin', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const { relay } = await relayFor(t)
	const seen = []
	const real = globalThis.fetch
	globalThis.fetch = async (url, options) => {
		seen.push({ url: String(url), authorization: options?.headers?.authorization })
		return new Response(grant(), { status: 201 })
	}
	t.after(() => { globalThis.fetch = real })
	const record = await relay.create('invited-default', { invite: KEY_A })
	assert.equal(seen.length, 1)
	assert.equal(seen[0].url, 'https://astropath.work/v2/invites/redeem')
	assert.equal(seen[0].authorization, `Bearer ${KEY_A}`)
	assert.equal(record.relay.url, 'wss://astropath.work')
})

test('the env invite is picked up only when the caller supplies no relay', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: mock.url, NARWAL_RELAY_INVITE: KEY_A })
	const { relay } = await relayFor(t)
	const fromEnv = await relay.create('env-invite')
	assert.equal(fromEnv.relay.url, mock.url.replace(/^http:/, 'ws:'))
	const direct = await relay.create('explicit-null', null)
	assert.equal(direct.relay, undefined)
	assert.equal(mock.calls.length, 1)
})

/* ---------------- 面板脱敏 ---------------- */

test('publicPairing exposes relay status but never credentials', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const { relay } = await relayFor(t)
	const mock = { url: 'http://127.0.0.1:1' }
	const record = relay.pairings.create('leaky', {
		url: mock.url, host: { token: SENTINEL.hostToken, resume: SENTINEL.hostResume },
		phone: { token: SENTINEL.phoneToken, resume: SENTINEL.phoneResume },
		expiresAt: Date.now() + 60_000,
	})
	const visible = publicPairing(record)
	assert.equal(visible.relayEnabled, true)
	assert.equal(visible.relayExpiresAt, record.relay.expiresAt)
	const text = JSON.stringify(visible)
	for (const secret of [SENTINEL.hostToken, SENTINEL.hostResume, SENTINEL.phoneToken, SENTINEL.phoneResume, record.secret]) {
		assert.equal(text.includes(secret), false, 'panel summary leaked a credential')
	}
	for (const field of ['token', 'resume', 'secret', 'host', 'phone']) {
		assert.equal(Object.hasOwn(visible, field), false, `panel summary leaked field ${field}`)
	}
	assert.equal(publicPairing(null), null)
})

/* ---------------- HTTP 面板契约 ---------------- */

async function panelBridge(t, { url } = {}) {
	const { relay, bridge } = await relayFor(t, url ? { relayV2: { url } } : {})
	const panel = { ...bridge, relayV2: relay, ctx: { logger: () => ({ info() {} }) }, hostLabel: () => 'panel-test',
		stopping: false, traffic: { snapshot: () => ({}) }, devices: new Map(), store: { dir: bridge.store.dir, list: () => [] },
		findToken: () => null }
	return { panel, relay }
}

async function panelRequest(t, panel, { method = 'GET', path = '/tokens', body } = {}) {
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const server = createServer((req, res) => { void handlePanelRequest(panel, req, res) })
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
	const origin = `http://127.0.0.1:${server.address().port}`
	const response = await fetch(new URL(path, origin), {
		method, headers: { connection: 'close', ...(body !== undefined && { 'content-type': 'application/json' }) },
		...(body !== undefined && { body: JSON.stringify(body) }),
	})
	const text = await response.text()
	return { status: response.status, text, ...(text ? { json: JSON.parse(text) } : {}) }
}

test('GET /tokens reports the configured relay origin and no credential', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const { panel } = await panelBridge(t, { url: 'https://relay.example' })
	const result = await panelRequest(t, panel)
	assert.equal(result.status, 200)
	assert.equal(result.json.relayUrl, 'https://relay.example')
	assert.equal(result.text.includes(SENTINEL.hostToken), false)
	assert.equal(result.text.includes(SENTINEL.phoneResume), false)
	// 无邀请码仍可创建纯直连配对（CI 契约）。
	const created = await panelRequest(t, panel, { method: 'POST', body: { action: 'create', label: 'direct-panel' } })
	assert.equal(created.status, 200)
	assert.equal(created.json.relayEnabled, false)
})

test('POST /tokens rejects an unusable invite with 422 relay-invite-unavailable', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: mock.url })
	const { panel, relay } = await panelBridge(t, { url: mock.url })
	const result = await panelRequest(t, panel, {
		method: 'POST', body: { action: 'create', label: 'bad-invite', relay: { invite: 'not-a-token' } },
	})
	assert.equal(result.status, 422)
	assert.equal(result.json.error, 'relay-invite-unavailable')
	assert.equal(result.text.includes('not-a-token'), false)
	assert.equal(relay.pairings.list().length, 0, 'a failed invite must not create a pairing')
})

test('POST /tokens with a valid invite-only relay creates one encrypted pairing', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: mock.url })
	const { panel, relay } = await panelBridge(t, { url: mock.url })
	const result = await panelRequest(t, panel, {
		method: 'POST', body: { action: 'create', label: 'panel-invite', relay: { invite: KEY_A } },
	})
	assert.equal(result.status, 200)
	assert.equal(result.json.relayEnabled, true)
	assert.equal(result.json.relayExpiresAt, relay.pairings.list().length && relay.pairings.list()[0].relay.expiresAt)
	assert.equal(mock.calls.length, 1)
	const text = JSON.stringify(result.json)
	assert.equal(text.includes(SENTINEL.hostResume), false)
	assert.equal(text.includes(SENTINEL.phoneToken), false)
	assert.equal(text.includes(result.json.id), true)
})
