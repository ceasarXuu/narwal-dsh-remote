// 加密配对（format 3）与面板契约（#9 D2-A）。
//
// 约束来源（技术经理 D2-A 方案）：
// - 新配对是纯直连：配对邀请与配对存储都不含 relay 邀请或凭据；
// - `/tokens` 带非空 `relay` 参数必须明确报错，`relay: null` 作为旧调用的空值继续受理；
// - 环境变量 `NARWAL_RELAY_INVITE` 不再能进入配对入口；
// - 面板只拿到脱敏摘要，绝不泄露 token / resume / secret / host 凭据。
//
// HTTP 面板契约（从 relay-v2-default.test.mjs 拆出）：/tokens 的脱敏与 relay 参数拒绝语义。
//
// 运行：node --test tests/
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DEFAULT_RELAY_URL, RelayV2, configuredRelayUrl, strictRelayOrigin } from '../relay-v2.js'
import { RelayAccessStore } from '../relay-access-store.js'
import { publicPairing } from '../relay-pairing-store.js'
import { RelayDialer, selectDialTarget } from '../relay-dialer.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const ORIGIN = 'https://astropath.work'
const PAIR_ID = '1'.repeat(32)
// 本文件内的凭据哨兵：任何一条出现在面板响应或配对文件里都视为泄露。
const SENTINEL = {
	hostToken: 'c'.repeat(64), hostResume: 'd'.repeat(64), phoneToken: 'e'.repeat(64), phoneResume: 'f'.repeat(64),
}
const ALL_SENTINELS = Object.values(SENTINEL)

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
	for (const secret of ALL_SENTINELS) assert.equal(result.text.includes(secret), false)
	// 无邀请码仍可创建纯直连配对（CI 契约）。
	const created = await panelRequest(t, panel, { method: 'POST', body: { action: 'create', label: 'direct-panel' } })
	assert.equal(created.status, 200)
	assert.equal(created.json.relayEnabled, false)
})

test('GET /tokens omits relayUrl when the configured origin contains control characters', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const { panel } = await panelBridge(t, { url: 'https://relay.example\u0000' })
	const result = await panelRequest(t, panel)
	assert.equal(result.status, 200)
	assert.equal(Object.hasOwn(result.json, 'relayUrl'), false, 'a control-character origin must be omitted')
	assert.equal(result.text.includes('relay.example'), false)
})

test('GET /tokens omits relayUrl entirely when the configured origin embeds credentials', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const { panel } = await panelBridge(t, { url: `https://user:${KEY_A}@relay.example/path?t=${KEY_A}` })
	const result = await panelRequest(t, panel)
	assert.equal(result.status, 200)
	assert.equal(Object.hasOwn(result.json, 'relayUrl'), false, 'an unusable origin must be omitted, not echoed')
	assert.equal(result.text.includes(KEY_A), false, 'no credential may reach the panel')
	// 合法配置仍然回显 canonical origin。
	const good = await panelBridge(t, { url: 'https://relay.example' })
	const ok = await panelRequest(t, good.panel)
	assert.equal(ok.json.relayUrl, 'https://relay.example')
})

test('the pairing QR and its stored record carry no relay invite or credential', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: mock.url })
	const { panel, relay } = await panelBridge(t, { url: mock.url })
	const created = await panelRequest(t, panel, { method: 'POST', body: { action: 'create', label: 'qr-check' } })
	assert.equal(created.status, 200)
	const uri = await panelRequest(t, panel, { path: `/v2/pairing-uri?id=${created.json.id}` })
	assert.equal(uri.status, 200)
	const params = new URL(uri.json.uri).searchParams
	assert.deepEqual([...params.keys()].filter(key => !['v', 'host', 'port', 'id', 'key', 'secret', 'name', 'tailnetHost', 'hostAlt'].includes(key)), [])
	assert.deepEqual([params.get('v'), params.get('id')], ['2', created.json.id])
	const text = JSON.stringify(uri.json)
	for (const secret of ALL_SENTINELS) assert.equal(text.includes(secret), false, 'the pairing URI leaked a relay credential')
	// 配对存储里也只有直连字段。
	const stored = await readFile(join(panel.store.dir, 'relay-v2', 'pairings.json'), 'utf8')
	assert.deepEqual([JSON.parse(stored).format, ALL_SENTINELS.filter(secret => stored.includes(secret))], [3, []])
	assert.equal(relay.pairings.paired(created.json.id), undefined)
	assert.equal(mock.calls.length, 0)
})

test('POST /tokens rejects any non-null relay parameter and still accepts relay: null', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: mock.url, NARWAL_RELAY_INVITE: KEY_A })
	const { panel, relay } = await panelBridge(t, { url: mock.url })
	for (const relay of [{ invite: KEY_A }, { invite: 'not-a-token' }, { url: 'https://astropath.work' }, { invite: KEY_A, url: 'https://astropath.work' }]) {
		const result = await panelRequest(t, panel, { method: 'POST', body: { action: 'create', label: 'relay-param', relay } })
		assert.equal(result.status, 422)
		assert.equal(result.json.error, 'relay-invite-unavailable')
		assert.equal(result.text.includes(KEY_A), false, 'the rejected invite must not be echoed')
	}
	assert.equal(relay.pairings.list().length, 0, 'a rejected relay parameter must not create a pairing')
	assert.equal(mock.calls.length, 0)
	// `relay: null` 是旧调用的空值：兼容受理。
	const nulled = await panelRequest(t, panel, { method: 'POST', body: { action: 'create', label: 'null-relay', relay: null } })
	assert.equal(nulled.status, 200)
	assert.equal(nulled.json.relayEnabled, false)
	assert.equal(relay.pairings.list().length, 1)
	assert.equal(mock.calls.length, 0)
})
