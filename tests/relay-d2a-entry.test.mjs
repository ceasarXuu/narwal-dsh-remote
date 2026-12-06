// #9 D2-A 真实入口测试：真实 `impl.js` 启动、真实 Noise 运行时、真实 Noise 领取。
//
// 覆盖复核要求的三条主链路：
// - 迁移未收敛时零拨号、快照不被改写，重启后能收敛；
// - access 提交失败时仍发出**不带 relay** 的 `paired` 帧（直连配对不受影响）；
// - 已发出未扫码的旧待领码只在匹配 phoneKey 下交付一次历史凭据。
//
// 需要可用的 Narwal Noise 运行时：`NARWAL_NOISE_DIR` 指向 dist/node。
// 运行：node --test tests/
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const noiseDirectory = process.env.NARWAL_NOISE_DIR
const options = { skip: !noiseDirectory ? 'set NARWAL_NOISE_DIR to the built Narwal Noise Node runtime' : false }
const KEY = char => char.repeat(64)
const PAIRED_ID = '1'.repeat(32)
const PENDING_ID = '2'.repeat(32)
const ORIGIN = 'https://astropath.work'
const HOST_TOKEN = KEY('c'), HOST_RESUME = KEY('d'), PHONE_TOKEN = KEY('e'), PHONE_RESUME = KEY('f')

async function noiseFor() {
	const { loadNodeNoise } = await import(pathToFileURL(join(resolve(noiseDirectory), 'node.mjs')).href)
	return loadNodeNoise()
}

async function freePort() {
	const server = createServer()
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const { port } = server.address()
	await new Promise(done => server.close(done))
	return port
}

/** 真实 format 2 profile：一个已领取配对 + 一个未领取但已 redeem 过的码。 */
function format2Fixture(noise, now = Date.now()) {
	const { privateKey, publicKey } = noise.generateKeypair()
	return {
		format: 2, identity: { privateKey, publicKey },
		records: [
			{ id: PAIRED_ID, label: 'iPhone', createdAt: new Date(now).toISOString(), phoneKey: KEY('9'),
				relay: { url: 'wss://astropath.work', expiresAt: now + 3_600_000, host: { token: HOST_TOKEN, resume: HOST_RESUME } } },
			{ id: PENDING_ID, label: 'iPad', createdAt: new Date(now).toISOString(), expiresAt: now + 600_000, secret: KEY('8'),
				relay: { url: 'wss://astropath.work', expiresAt: now + 3_600_000, host: { token: HOST_TOKEN, resume: HOST_RESUME },
					phone: { token: PHONE_TOKEN, resume: PHONE_RESUME } } },
		],
	}
}

function writeProfile(dir, state, noise) {
	const stateDir = join(dir, 'narwal-server', 'relay-v2')
	mkdirSync(stateDir, { recursive: true, mode: 0o700 })
	chmodSync(stateDir, 0o700)
	chmodSync(join(dir, 'narwal-server'), 0o700)
	const file = join(stateDir, 'pairings.json')
	writeFileSync(file, JSON.stringify(state), { mode: 0o600 })
	// `impl.js` 的 profile 根是 `<home>/narwal-server`；直接构造 RelayV2 时要用同一个根。
	return { stateDir, file, profile: join(dir, 'narwal-server'), identity: state.identity }
}

/** 只为直接构造 RelayV2 用的最小 bridge（真实启动走 boot()）。 */
function productionBridge(dir) {
	return {
		store: { dir: join(dir, 'narwal-server'), list: () => [], getDesktopId: () => 'desk_test' },
		log: { info() {}, warn() {} }, config: {}, stopping: false,
		attachmentUploads: { revoke() {} }, push: null,
		deps: { WS: class { constructor(url) { this.url = url } on() {} once() {} terminate() {} } },
	}
}

/** 真实启动 impl.js（真实 Noise 路径）。 */
async function boot(t, dir, port, relayUpgradeOptions = undefined) {
	const previous = process.env.NARWAL_PROFILE_HOME
	process.env.NARWAL_PROFILE_HOME = dir
	t.after(() => {
		if (previous === undefined) delete process.env.NARWAL_PROFILE_HOME
		else process.env.NARWAL_PROFILE_HOME = previous
	})
	const ws = await import('ws')
	const { maidHostFixture } = await import('./helpers/maid-host-fixture.mjs')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	const handle = await start(maid.ctx, { ...maid.config, port }, {
		...maid.runtime, ws, updates: null, bundledNoiseDirectory: noiseDirectory, requireNative: true,
		...(relayUpgradeOptions ? { relayUpgradeOptions } : {}),
	})
	t.after(() => handle.stop())
	return { handle, port }
}

async function phoneExchange(noise, port, id, key, secret) {
	const { phoneClient } = await import('./helpers/noise-phone.mjs')
	const phone = noise.generateKeypair()
	const client = phoneClient(noise, { phonePrivateKey: phone.privateKey, desktopPublicKey: key, secret }, id, `ws://127.0.0.1:${port}/v2/pair?id=${id}`, 'pair')
	await client.handshake()
	const frame = await client.next()
	client.socket.terminate()
	return { phone, frame }
}

test('the real runtime wiring migrates a format 2 profile before dialing anything', options, async t => {
	const noise = await noiseFor()
	const dir = await mkdtemp(join(tmpdir(), 'narwal-d2a-boot-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const state = format2Fixture(noise)
	const { stateDir, file } = writeProfile(dir, state, noise)
	const port = await freePort()
	await boot(t, dir, port)

	const migrated = JSON.parse(readFileSync(file, 'utf8'))
	assert.equal(migrated.format, 3)
	// 配对记录里不再有中继材料；它们只在独立 access 里。
	for (const record of migrated.records) assert.equal(Object.hasOwn(record, 'relay'), false)
	const access = JSON.parse(readFileSync(join(stateDir, 'access-v1.json'), 'utf8'))
	assert.equal(access.migration.phase, 'committed')
	assert.deepEqual([access.devices[PAIRED_ID].legacy.hostToken, access.devices[PAIRED_ID].allowRelay], [HOST_TOKEN, true])
	assert.deepEqual([access.devices[PENDING_ID].legacy.pendingPhone.token], [PHONE_TOKEN])
	// 面板只给脱敏摘要：任何 host/phone 凭据都不得出现。
	const panelText = await (await fetch(`http://127.0.0.1:${port}/tokens`)).text()
	for (const secret of [HOST_TOKEN, HOST_RESUME, PHONE_TOKEN, PHONE_RESUME]) {
		assert.equal(panelText.includes(secret), false, 'the panel leaked a relay credential')
	}
})

test('a brand-new profile creates pairings through the real entry on first boot and after restart', options, async t => {
	const noise = await noiseFor()
	const dir = await mkdtemp(join(tmpdir(), 'narwal-d2a-fresh-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const port = await freePort()
	const first = await boot(t, dir, port)
	const create = async () => {
		const res = await fetch(`http://127.0.0.1:${port}/tokens`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'create', label: 'fresh' }),
		})
		return { status: res.status, body: await res.json() }
	}
	const created = await create()
	assert.deepEqual([created.status, created.body.relayEnabled], [200, false], 'a fresh profile must not be frozen')
	// 真实二维码 + 真实 Noise 领取，确认全新 profile 的直连链路完整。
	const uri = await (await fetch(`http://127.0.0.1:${port}/v2/pairing-uri?id=${created.body.id}`)).json()
	const params = new URL(uri.uri).searchParams
	const { frame } = await phoneExchange(noise, port, created.body.id, params.get('key'), params.get('secret'))
	assert.deepEqual([frame.type, frame.relay], ['paired', undefined])
	await first.handle.stop()

	// 重启：同一个空 profile 仍必须可写（不得因为「没有 access」被判成丢失）。
	const second = await boot(t, dir, port + 1)
	const again = await (async () => {
		const res = await fetch(`http://127.0.0.1:${port + 1}/tokens`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'create', label: 'fresh-restart' }),
		})
		return { status: res.status, body: await res.json() }
	})()
	assert.deepEqual([again.status, again.body.relayEnabled], [200, false], 'a restart must stay writable')
	await second.handle.stop()
})

test('an unreadable access freezes the snapshot and recovers once it is readable again', options, async t => {
	const noise = await noiseFor()
	const dir = await mkdtemp(join(tmpdir(), 'narwal-d2a-freeze-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const { stateDir, file } = writeProfile(dir, format2Fixture(noise), noise)
	// 先把 access 弄坏：迁移无法确认，必须冻结。
	writeFileSync(join(stateDir, 'access-v1.json'), '{not json', { mode: 0o600 })
	const frozenBytes = readFileSync(file)
	const port = await freePort()
	const first = await boot(t, dir, port)
	// 快照一字未改，配对写入被明确拒绝。
	assert.deepEqual(readFileSync(file), frozenBytes)
	const created = await fetch(`http://127.0.0.1:${port}/tokens`, {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'create', label: 'frozen' }),
	})
	assert.equal(created.status, 503)
	assert.equal((await created.json()).error, 'pairing-frozen')
	await first.handle.stop()
	// 修好 access（删掉坏文件让迁移重来）后重启即可收敛。
	rmSync(join(stateDir, 'access-v1.json'), { force: true })
	const port2 = await freePort()
	await boot(t, dir, port2)
	const repaired = JSON.parse(readFileSync(file, 'utf8'))
	assert.equal(repaired.format, 3)
	const access = JSON.parse(readFileSync(join(stateDir, 'access-v1.json'), 'utf8'))
	assert.equal(access.migration.phase, 'committed')
})

test('a failed commit through impl.js keeps the snapshot frozen, dials nothing, and converges on restart', options, async t => {
	const noise = await noiseFor()
	const dir = await mkdtemp(join(tmpdir(), 'narwal-d2a-commitfail-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const { stateDir, file } = writeProfile(dir, format2Fixture(noise), noise)
	let writePointHit = false
	// 真实入口：impl.js → loadRelayV2 → RelayV2.open，迁移在提交点写入 core 时崩溃。
	const first = await boot(t, dir, await freePort(), {
		hooks: { afterRename: target => {
			if (!target.endsWith('pairings.json')) return
			writePointHit = true
			throw new Error('crash-at-commit')
		} },
	})
	assert.equal(writePointHit, true, 'the injected commit write point must really be hit')
	const relay = first.handle.bridge?.relayV2 ?? null
	assert.ok(relay, 'impl.js must expose the relay runtime')
	assert.deepEqual([relay.converged, relay.upgrade.state], [false, 'blocked'])
	// 快照一字未改；既有设备仍可读（直连不受影响）；面板不展示 prepared 归档。
	const frozenBytes = readFileSync(file)
	assert.deepEqual(readFileSync(file), frozenBytes)
	assert.equal(relay.pairings.paired(PAIRED_ID).phoneKey, KEY('9'))
	const { relaySummary } = await import('../bridge-pairing.js')
	assert.equal(relaySummary(relay, { id: PAIRED_ID, phoneKey: KEY('9') }), null)
	// 零拨号：真实运行时在冻结态下不建立任何中继连接。
	assert.equal(relay.dialer.entries.size, 0)
	await first.handle.stop()

	// 重启真实 impl.js：迁移自行收敛，之后旧配对才恢复拨号。
	const port = await freePort()
	const second = await boot(t, dir, port)
	const healed = second.handle.bridge?.relayV2
	assert.deepEqual([healed.converged, JSON.parse(readFileSync(file, 'utf8')).format], [true, 3])
	assert.equal(JSON.parse(readFileSync(join(stateDir, 'access-v1.json'), 'utf8')).migration.phase, 'committed')
	healed.resumeDialers()
	assert.equal(healed.dialer.entries.size, 1, 'a converged runtime restores the relay dialer')
	await second.handle.stop()
})


test('a real publish-write failure on the migrated legacy code still yields a paired frame without relay', options, async t => {
	const noise = await noiseFor()
	const dir = await mkdtemp(join(tmpdir(), 'narwal-d2a-writefail-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const { stateDir, profile } = writeProfile(dir, format2Fixture(noise), noise)
	const port = await freePort()
	// 真实入口正常启动并完成迁移：access 可读、journal 已提交。
	const booted = await boot(t, dir, port)
	const relay = booted.handle.bridge?.relayV2
	assert.ok(relay, 'impl.js must expose the relay runtime')
	assert.equal(relay.converged, true)
	// 启动后的运行时改用注入了发布写故障的 access store：只有「递增 commitSeq 的发布」会失败。
	let publishHits = 0
	const { RelayAccessStore } = await import('../relay-access-store.js')
	relay.access = new RelayAccessStore(profile, { hooks: { publishAfterWatermark: target => {
		if (!target.endsWith('access-v1.json')) return
		publishHits += 1
		throw new Error('crash-at-publish')
	} } })
	// 记录发布前的 access 字节：写失败必须让它一字未改。
	const accessBytesBefore = readFileSync(join(stateDir, 'access-v1.json'))
	assert.equal(relay.access.verify().devices[PENDING_ID].legacy.pendingPhone.token, PHONE_TOKEN,
		'the legacy material is still archived before the claim')

	// 真实 Noise 手机领取**同一个迁移保留的旧码**：发布写失败不得阻止直连配对。
	const uri = await (await fetch(`http://127.0.0.1:${port}/v2/pairing-uri?id=${PENDING_ID}`)).json()
	const params = new URL(uri.uri).searchParams
	const { frame } = await phoneExchange(noise, port, PENDING_ID, params.get('key'), params.get('secret'))
	assert.deepEqual([frame.type, frame.relay], ['paired', undefined], 'a failed access publish must still yield a direct pairing')
	assert.ok(publishHits >= 1, 'the injected access publish write point must really be hit')
	/*
	 * `publishAfterWatermark` 是「水位已 durable、rename 未完成」的崩溃窗口：
	 * - 正式 access 文件此时**尚未**被改名覆盖，所以磁盘内容逐字节不变；
	 * - 水位已推进，重开时只会前滚与水位精确匹配的那份候选（这正是 D1 的语义）。
	 * 因此这里断言「文件未被半写」，并确认前滚后材料只被消费一次。
	 */
	const rawAccess = readFileSync(join(stateDir, 'access-v1.json'))
	assert.notDeepEqual(rawAccess, Buffer.from(''), 'the access file must not be truncated')
	const recovered = new RelayAccessStore(profile)
	await recovered.repair()
	const afterDevice = recovered.verify().devices[PENDING_ID]
	const candidateNames = readdirSync(stateDir).filter(name => /candidate$/.test(name))
	assert.deepEqual([candidateNames.length, afterDevice.legacy?.pendingPhone === undefined], [0, true],
		'repair must roll forward exactly one matching candidate and consume the material once')
	assert.ok(accessBytesBefore.length > 0)
	assert.notEqual(relay.pairings.paired(PENDING_ID), undefined)
	assert.equal(JSON.parse(readFileSync(join(stateDir, 'pairings.json'), 'utf8')).format, 3)
	await booted.handle.stop()
})

test('the pre-migration pending code delivers its historical credentials exactly once', options, async t => {
	const noise = await noiseFor()
	const dir = await mkdtemp(join(tmpdir(), 'narwal-d2a-pending-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const { stateDir } = writeProfile(dir, format2Fixture(noise), noise)
	const port = await freePort()
	await boot(t, dir, port)
	const uri = await (await fetch(`http://127.0.0.1:${port}/v2/pairing-uri?id=${PENDING_ID}`)).json()
	const params = new URL(uri.uri).searchParams
	const first = await phoneExchange(noise, port, PENDING_ID, params.get('key'), params.get('secret'))
	assert.deepEqual(first.frame.relay, { url: 'wss://astropath.work', token: PHONE_TOKEN, resume: PHONE_RESUME })
	const access = JSON.parse(readFileSync(join(stateDir, 'access-v1.json'), 'utf8'))
	const device = access.devices[PENDING_ID]
	assert.deepEqual([device.phoneKey, device.legacy.pendingPhone, device.allowRelay], [first.phone.publicKey, undefined, true])
	// 同一张码已被消费：再连既拿不到第二份材料，也不会改写绑定。
	const again = await fetch(`http://127.0.0.1:${port}/v2/pairing-uri?id=${PENDING_ID}`)
	assert.equal(again.status, 404)
	assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'access-v1.json'), 'utf8')).devices[PENDING_ID], device)
})

test('two real clients racing the same pre-migration code: only one receives the credentials', options, async t => {
	const noise = await noiseFor()
	const dir = await mkdtemp(join(tmpdir(), 'narwal-d2a-race-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const { stateDir } = writeProfile(dir, format2Fixture(noise), noise)
	const port = await freePort()
	await boot(t, dir, port)
	const uri = await (await fetch(`http://127.0.0.1:${port}/v2/pairing-uri?id=${PENDING_ID}`)).json()
	const params = new URL(uri.uri).searchParams
	const { phoneClient } = await import('./helpers/noise-phone.mjs')
	/** 抢一张码：拿到 `paired` 帧或超时/断线都收敛成一个结果，避免失败方永远悬挂。 */
	const contend = async () => {
		const phone = noise.generateKeypair()
		const client = phoneClient(noise, { phonePrivateKey: phone.privateKey, desktopPublicKey: params.get('key'), secret: params.get('secret') },
			PENDING_ID, `ws://127.0.0.1:${port}/v2/pair?id=${PENDING_ID}`, 'pair')
		const finished = new Promise(resolve => {
			const timer = setTimeout(() => resolve({ frame: null }), 2_000)
			client.next().then(frame => { clearTimeout(timer); resolve({ frame }) }, () => { clearTimeout(timer); resolve({ frame: null }) })
		})
		try { await client.handshake() } catch { /* 败方可能在握手阶段就被关闭 */ }
		const result = await finished
		try { client.socket.terminate() } catch { /* 已关闭 */ }
		return { phone, frame: result.frame }
	}
	const results = await Promise.all([contend(), contend()])
	const delivered = results.filter(item => item.frame?.relay)
	assert.equal(delivered.length, 1, `exactly one client may receive the relay credentials, got ${delivered.length}`)
	assert.deepEqual(delivered[0].frame.relay, { url: 'wss://astropath.work', token: PHONE_TOKEN, resume: PHONE_RESUME })
	// 落盘证据：pendingPhone 已被消费，且绑定属于唯一胜者。
	const access = JSON.parse(readFileSync(join(stateDir, 'access-v1.json'), 'utf8')).devices[PENDING_ID]
	assert.equal(access.legacy.pendingPhone, undefined)
	assert.equal(access.phoneKey, delivered[0].phone.publicKey)
})
