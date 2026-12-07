// 加密配对（format 3）与面板契约（#9 D2-A）。
//
// 约束来源（技术经理 D2-A 方案）：
// - 新配对是纯直连：配对邀请与配对存储都不含 relay 邀请或凭据；
// - `/tokens` 带非空 `relay` 参数必须明确报错，`relay: null` 作为旧调用的空值继续受理；
// - 环境变量 `NARWAL_RELAY_INVITE` 不再能进入配对入口；
// - 面板只拿到脱敏摘要，绝不泄露 token / resume / secret / host 凭据。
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

/* ---------------- 默认 origin 与优先级 ---------------- */

test('ships the public relay origin as the product default', () => {
	assert.equal(DEFAULT_RELAY_URL, 'https://astropath.work')
})

test('configured relay url returns only a canonical http(s) origin, never a credentialed value', t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	assert.equal(strictRelayOrigin('https://relay.example'), 'https://relay.example')
	assert.equal(strictRelayOrigin('https://relay.example/'), 'https://relay.example')
	assert.equal(strictRelayOrigin('http://127.0.0.1:8080'), 'http://127.0.0.1:8080')
	// 内嵌凭据、非根路径、查询、片段、非 http(s) 协议一律非法：绝不能 canonical 化后回显。
	for (const bad of [`https://u:${KEY_A}@relay.example`, `https://relay.example/${KEY_A}`, `https://relay.example/?t=${KEY_A}`,
		`https://relay.example/#${KEY_A}`, 'wss://relay.example', 'ftp://relay.example', 'javascript:alert(1)', '', '  ', 'not a url', null, 42]) {
		assert.equal(strictRelayOrigin(bad), null, `must reject ${String(bad)}`)
		assert.equal(String(configuredRelayUrl({ config: { relayV2: { url: bad ?? undefined } } })).includes(KEY_A), false)
	}
	// env 优先，但同样必须过严格解析：非法 env 不回显，也不回落成别的来源。
	process.env.NARWAL_RELAY_URL = `https://u:${KEY_A}@relay.example`
	assert.equal(configuredRelayUrl({ config: { relayV2: { url: 'https://relay.example' } } }), null)
	process.env.NARWAL_RELAY_URL = 'https://relay.example'
	assert.equal(configuredRelayUrl({ config: { relayV2: { url: 'https://other.example' } } }), 'https://relay.example')
})

test('configured relay url prefers env, then desktop config, then the default', t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	assert.equal(configuredRelayUrl({ config: {} }), DEFAULT_RELAY_URL)
	assert.equal(configuredRelayUrl({ config: { relayV2: { url: 'https://config.example' } } }), 'https://config.example')
	process.env.NARWAL_RELAY_URL = 'https://env.example'
	assert.equal(configuredRelayUrl({ config: { relayV2: { url: 'https://config.example' } } }), 'https://env.example')
	assert.equal(configuredRelayUrl(undefined), 'https://env.example')
})

/* ---------------- create()：新配对是纯直连 ---------------- */

test('create() only ever issues a direct pairing, even with an invite in the environment', async t => {
	const mock = await mockRelay(t)
	// 邀请码入口已切断：环境变量与调用参数都不能再换到凭据。
	withEnv(t, { NARWAL_RELAY_URL: mock.url, NARWAL_RELAY_INVITE: KEY_A })
	const { relay, dir } = await relayFor(t)
	const record = await relay.create('direct')
	assert.ok(record?.id)
	assert.equal(record.relay, undefined)
	assert.equal(publicPairing(record).relayEnabled, false)
	const stored = JSON.parse(await readFile(join(dir, 'relay-v2', 'pairings.json'), 'utf8'))
	assert.deepEqual([stored.format, stored.records.every(item => !Object.hasOwn(item, 'relay'))], [3, true])
	assert.deepEqual(ALL_SENTINELS.filter(secret => JSON.stringify(stored).includes(secret)), [])
	assert.equal(mock.calls.length, 0, 'no invite may ever be redeemed again')
	assert.equal((await relay.create('direct-2')).relay, undefined)
	assert.equal(mock.calls.length, 0)
})

test('a runtime never dials from a format 2 pairing record when access has no route', async t => {
	const mock = await mockRelay(t)
	withEnv(t, { NARWAL_RELAY_URL: mock.url, NARWAL_RELAY_INVITE: undefined })
	const { relay, dir } = await relayFor(t, {})
	// 旧记录里的 relay 分支仍可读（D1 兼容），但新运行时不会从它拨号：中继材料只认 access。
	relay.pairings.records = [{ id: PAIR_ID, label: 'old', createdAt: '2026-12-05T12:00:00.000Z', phoneKey: KEY_B,
		relay: { url: 'wss://astropath.work', expiresAt: Date.now() + 60_000, host: { token: SENTINEL.hostToken, resume: SENTINEL.hostResume } } }]
	relay.pairings.writeFormat = 2
	assert.equal(selectDialTarget(null, relay.pairings.paired(PAIR_ID)), null)
	assert.equal(mock.calls.length, 0)
	const stored = JSON.parse(await readFile(join(dir, 'relay-v2', 'pairings.json'), 'utf8'))
	assert.equal(stored.format, 3)
})

/* ---------------- 拨号选路：只按独立 access 记录 ---------------- */

test('the dialer route comes from the access record, never from the pairing record', async t => {
	const { relay, dir } = await relayFor(t)
	const access = new RelayAccessStore(dir)
	await access.update(() => access.load(), state => ({ state: { ...state, targetOrigin: ORIGIN, policy: { ...state.policy, enabled: true } } }))
	const record = { id: PAIR_ID, phoneKey: KEY_B }
	// access 里还没有这台设备：不拨号。
	assert.equal(selectDialTarget(access.verify(), record), null)
	await access.update(() => access.load(), state => ({ state: { ...state, devices: { ...state.devices, [PAIR_ID]: {
		phoneKey: KEY_B, allowRelay: true, revision: 1, selectedRoute: { kind: 'legacy', origin: ORIGIN },
		legacy: { origin: ORIGIN, hostToken: SENTINEL.hostToken, hostResume: SENTINEL.hostResume, expiresAt: Date.now() + 60_000 },
	} } } }))
	const target = selectDialTarget(access.verify(), record)
	assert.deepEqual([target.kind, String(target.url), target.token, target.resume], ['legacy', 'wss://astropath.work/v2/ws/host', SENTINEL.hostToken, SENTINEL.hostResume])
	// 身份不匹配（另一个 phoneKey）或开关关闭时一律不拨号。
	assert.deepEqual([selectDialTarget(access.verify(), { id: PAIR_ID, phoneKey: '9'.repeat(64) }), 
		selectDialTarget(access.verify(), { id: PAIR_ID, phoneKey: KEY_B }, Date.now() + 600_000)], [null, null])
	await access.update(() => access.load(), state => ({ state: { ...state, devices: { ...state.devices, [PAIR_ID]: { ...state.devices[PAIR_ID], allowRelay: false } } } }))
	assert.equal(selectDialTarget(access.verify(), record), null)
})

/* ---------------- 面板脱敏 ---------------- */

test('publicPairing exposes relay status but never credentials', async t => {
	withEnv(t, { NARWAL_RELAY_URL: undefined })
	const { relay } = await relayFor(t)
	const record = relay.pairings.create('leaky')
	const visible = publicPairing(record, { url: ORIGIN, expiresAt: Date.now() + 60_000 })
	assert.equal(visible.relayEnabled, true)
	assert.equal(visible.relayExpiresAt > Date.now(), true)
	const text = JSON.stringify(visible)
	for (const secret of [...ALL_SENTINELS, record.secret]) {
		assert.equal(text.includes(secret), false, 'panel summary leaked a credential')
	}
	for (const field of ['token', 'resume', 'secret', 'host', 'phone']) {
		assert.equal(Object.hasOwn(visible, field), false, `panel summary leaked field ${field}`)
	}
	assert.equal(publicPairing(null), null)
})
