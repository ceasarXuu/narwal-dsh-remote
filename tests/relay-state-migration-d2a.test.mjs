// #9 D2-A 升级接线测试：迁移后重开 store、access 选路、一次性交付、写失败兜底。
//
// 从 relay-state-migration.test.mjs 拆出（职责不同：这里全部依赖真实的 RelayV2 装配）。
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { RelayAccessStore } from '../relay-access-store.js'
import {
	CREATED, HOST_RESUME, HOST_TOKEN, KEY_B, ORIGIN, PAIR_ID, PENDING_ID, PHONE_KEY, PHONE_RESUME, PHONE_TOKEN,
	accessFile,
	backupFile, bridgeFor, crashHooks,
	device,
	fixture, isCode, pairingsFile, readJson, readText, rejectsCode, sha256, stateDir, stubNoise,
} from './helpers/relay-state-fixtures.mjs'
import {
	bindAndTakeLegacyPendingPhone, preparePairingUpgrade, readLegacyPendingPhone,
} from '../relay-pairing-migration.js'

test('D2-A 升级接线：旧 profile 先迁移再重开 store，旧配对按独立 access 拨回原 v2', async t => {
	const { profile } = await fixture(t)
	const calls = []
	// `RelayV2.open` 是启动顺序的唯一入口：prepare → commit → 新 store（format 3）。
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = await RelayV2.open(bridgeFor(profile, calls), stubNoise)
	t.after(() => relay.stop())
	assert.deepEqual([relay.pairings.writeFormat, readJson(pairingsFile(profile)).format], [3, 3])
	assert.equal(relay.access.verify().migration.phase, 'committed')
	// 旧配对（已领取）保留独立 access 记录，并能按它拨通旧 v2 入口。
	relay.resumeDialers()
	assert.deepEqual([calls.length, calls[0].url, calls[0].headers.authorization, calls[0].headers['x-narwal-relay-resume']],
		[1, 'wss://astropath.work/v2/ws/host', `Bearer ${HOST_TOKEN}`, HOST_RESUME])
	// 未领取的旧码不拨号（还没有 phoneKey）。
	assert.equal(calls.length, 1)
	relay.stopDialer(PAIR_ID)
	// 重开同一个 profile 幂等：不再迁移、不重写 core。
	const again = await RelayV2.open(bridgeFor(profile, []), stubNoise)
	t.after(() => again.stop())
	assert.deepEqual([again.pairings.writeFormat, again.access.verify().migration.phase], [3, 'committed'])
})

test('D2-A 重入：迁移中断后重启仍能收敛，损坏的 access 不影响 Noise 直连与配对写入', async t => {
	const { profile, bytes } = await fixture(t)
	// 中断一次 prepare（备份写到一半崩溃），重启后必须能自己重入完成。
	const access = new RelayAccessStore(profile)
	await assert.rejects(preparePairingUpgrade(profile, { accessStore: access, hooks: crashHooks(backupFile(profile), 'afterFileSync') }), /crash:afterFileSync/)
	const { RelayV2 } = await import('../relay-v2.js')
	const calls = []
	const relay = await RelayV2.open(bridgeFor(profile, calls), stubNoise)
	t.after(() => relay.stop())
	assert.deepEqual([readJson(pairingsFile(profile)).format, relay.access.verify().migration.phase, sha256(bytes) !== sha256(readFileSync(pairingsFile(profile)))], [3, 'committed', true])
	// 重启路径（impl.js）：迁移收敛后才恢复拨号。
	relay.resumeDialers()
	assert.equal(calls.length, 1, '迁移重入后仍应恢复旧配对的拨号')
	// 损坏 access：迁移无法确认，必须冻结——不覆写 core、不改写快照、不拨号，只留既有直连。
	const broken = await fixture(t)
	writeFileSync(accessFile(broken.profile), '{not json', { mode: 0o600 })
	const brokenBytes = readFileSync(pairingsFile(broken.profile))
	const quietCalls = []
	const quiet = await RelayV2.open(bridgeFor(broken.profile, quietCalls), stubNoise)
	t.after(() => quiet.stop())
	assert.deepEqual([quiet.converged, quiet.upgrade.state, quiet.upgrade.reason], [false, 'blocked', 'ACCESS_UNREADABLE'])
	// 快照一字未改：下次启动仍能用原始字节做精确快照校验。
	assert.deepEqual([readFileSync(pairingsFile(broken.profile)), readJson(pairingsFile(broken.profile)).format], [brokenBytes, 2])
	// 待恢复的配对快照禁止被普通写入改写（新码/改名/吊销都会让迁移永久拒绝恢复）。
	await rejectsCode(quiet.create('direct-after-corrupt-access'), 'PAIRING_FROZEN')
	assert.throws(() => quiet.pairings.relabel(PAIR_ID, 'renamed'), isCode('PAIRING_FROZEN'))
	assert.deepEqual(readFileSync(pairingsFile(broken.profile)), brokenBytes)
	// 既有设备仍可读、仍可 Noise 直连；拨号静默关闭。
	const paired = quiet.pairings.paired(PAIR_ID)
	assert.deepEqual([paired.id, paired.phoneKey], [PAIR_ID, PHONE_KEY])
	assert.equal(quiet.pairings.pending(PENDING_ID).secret, '8'.repeat(64))
	quiet.startDialer(paired)
	assert.equal(quietCalls.length, 0, '冻结时一律不拨号')
	// 冻结不改写 access：坏文件必须原样保留，供离线恢复。
	assert.equal(readText(accessFile(broken.profile)), '{not json')
})

test('D2-A 一次性交付：只有匹配 phoneKey 的旧待领码能拿到历史凭据，且只交付一次', async t => {
	const { profile } = await fixture(t)
	const { RelayV2 } = await import('../relay-v2.js')
	const calls = []
	const relay = await RelayV2.open(bridgeFor(profile, calls), stubNoise)
	t.after(() => relay.stop())
	const pending = relay.pairings.pending(PENDING_ID)
	const phoneKey = '7'.repeat(64)
	const record = relay.pairings.claim(pending, phoneKey).record
	// 先绑定：第一次领取拿到迁移保留的 phone 材料，并把它从 access 消费掉。
	const first = await relay.bindAndTakePendingPhone(record)
	assert.deepEqual(first, { url: 'wss://astropath.work', token: PHONE_TOKEN, resume: PHONE_RESUME })
	const device = relay.access.verify().devices[PENDING_ID]
	assert.deepEqual([device.phoneKey, device.legacy.pendingPhone, device.allowRelay], [phoneKey, undefined, true])
	// 第二次（同一记录、同一 phoneKey）没有可交付材料：绝不重复发。
	assert.equal(await relay.bindAndTakePendingPhone(record), null)
	assert.equal(readLegacyPendingPhone(relay.access.verify(), record), null)
	// 已绑定到别的 phoneKey：同一份材料绝不会再交付给另一个身份。
	const other = await fixture(t)
	const second = await RelayV2.open(bridgeFor(other.profile, []), stubNoise)
	t.after(() => second.stop())
	const firstClaim = second.pairings.claim(second.pairings.pending(PENDING_ID), '6'.repeat(64)).record
	assert.deepEqual(await second.bindAndTakePendingPhone(firstClaim),
		{ url: 'wss://astropath.work', token: PHONE_TOKEN, resume: PHONE_RESUME })
	assert.equal(second.access.verify().devices[PENDING_ID].phoneKey, '6'.repeat(64))
	assert.equal(await second.bindAndTakePendingPhone({ ...firstClaim, phoneKey: '7'.repeat(64) }), null)
	assert.equal(second.access.verify().devices[PENDING_ID].phoneKey, '6'.repeat(64), '不匹配的身份不得改写绑定')
})

test('D2-A 写失败兜底：access 不可写时配对仍完成，且不出现半绑定', async t => {
	const { profile } = await fixture(t)
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = await RelayV2.open(bridgeFor(profile, []), stubNoise)
	t.after(() => relay.stop())
	const phoneKey = '7'.repeat(64)
	const record = relay.pairings.claim(relay.pairings.pending(PENDING_ID), phoneKey).record
	// 模拟发布事务在「水位已 durable、rename 未完成」窗口失败。
	const broken = new RelayV2(bridgeFor(profile, []), stubNoise)
	t.after(() => broken.stop())
	broken.access = new RelayAccessStore(profile, { hooks: { publishAfterWatermark: () => { throw new Error('disk full') } } })
	assert.equal(await broken.bindAndTakePendingPhone(record), null, 'access 写失败只失去中继，不得交付未落盘的凭据')
	// 水位已 durable 即视为生效：重开后前滚候选，绑定与消费都是全有或全无，绝不留半绑定。
	const access = new RelayAccessStore(profile)
	await access.repair()
	const device = access.verify().devices[PENDING_ID]
	assert.deepEqual([device.phoneKey, device.legacy?.pendingPhone, device.allowRelay], [phoneKey, undefined, true])
	assert.equal(relay.pairings.paired(PENDING_ID).phoneKey, phoneKey, '直连配对本身仍然完成')
})

/* ---------------- 复核收口：锁硬崩可重入、冻结门禁、严格 origin ---------------- */
