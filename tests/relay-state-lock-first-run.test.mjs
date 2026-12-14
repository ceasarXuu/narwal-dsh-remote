// #9 D2-A 锁与首启核验：内核接管、SIGKILL 死锁争用、锁内拒绝不发布、首建核验。
//
// 从 relay-state-migration.test.mjs 拆出（职责不同：这里全部围绕 state.lock 与首启判定）。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KERNEL_GUARD_SUPPORTED } from '../relay-lock.js'
import { acquireFileLockSync, FileLockTimeoutError, withStateLock } from '../relay-pairing-store.js'
import { RelayAccessStore } from '../relay-access-store.js'
import { preparePairingUpgrade } from '../relay-pairing-migration.js'
import {
	ORIGIN, PAIR_ID, PENDING_ID, PHONE_KEY, PHONE_RESUME, PHONE_TOKEN, accessFile, assertCrashed, bridgeFor, crashAtLockPoint,
	fixture, pairingsFile,
	readJson, readText, rejectsCode, repoRoot, stateDir, stubNoise, tempProfile, upgraded, watermarkFile,
} from './helpers/relay-state-fixtures.mjs'

test('共享锁：空锁/半写协调文件都不再永久阻塞，接管进程硬崩后可重入', async t => {
	if (!KERNEL_GUARD_SUPPORTED) { t.skip('kernel takeover guard unavailable on this platform'); return }
	const { dir } = await fixture(t)
	const lockPath = join(dir, 'state.lock')

	// (1) 旧实现会在 `wx` 建空文件后、写 PID 前崩溃，留下无主空锁：必须可接管。
	writeFileSync(lockPath, '', { mode: 0o600 })
	acquireFileLockSync(lockPath, { waitMs: 100 })()
	assert.equal(existsSync(lockPath), false, '空锁必须能被接管走')

	// (2) 上个接管者留下的孤儿守卫文件：内核锁已随进程退出自动释放，所以必须可重入。
	writeFileSync(lockPath, '999999\n', { mode: 0o600 })
	const guard = `${lockPath}.takeover-guard`
	writeFileSync(guard, '999998\n', { mode: 0o600 })
	acquireFileLockSync(lockPath, { waitMs: 200 })()
	assert.equal(existsSync(lockPath), false, '死锁必须能被接管')

	// (3) 活锁/自锁记录仍必须快速失败，绝不按年龄强删。
	writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 })
	const started = Date.now()
	assert.throws(() => acquireFileLockSync(lockPath, { waitMs: 50 }), FileLockTimeoutError)
	assert.ok(Date.now() - started < 1_000)
	assert.equal(readText(lockPath), `${process.pid}\n`, '活锁记录不得被删除或改写')
	rmSync(lockPath)

	// (4) 子进程在真实取锁流程的写点被硬杀：锁名要么不存在、要么是完整记录。
	for (const [point, leavesLock] of [['afterLockTempReady', false], ['afterLockLinked', true]]) {
		const publish = await tempProfile(t)
		const lockFile = join(publish, 'state.lock')
		const script = `const { acquireFileLockSync } = await load('relay-pairing-store.js')
const hooks = { ${point}: () => process.kill(process.pid, 'SIGKILL') }
acquireFileLockSync(${JSON.stringify(lockFile)}, { waitMs: 500, hooks })`
		crashAtLockPoint(publish, 'crash-lock.mjs', script)
		const result = spawnSync(process.execPath, [join(publish, 'crash-lock.mjs')], { encoding: 'utf8' })
		assertCrashed(result, `必须在 ${point} 真的被杀掉`)
		assert.deepEqual([existsSync(lockFile), leavesLock ? readText(lockFile) : null],
			[leavesLock, leavesLock ? `${result.pid}\n` : null], `${point} 之后锁名必须是一致状态`)
		// 残留临时文件/已退出持有者的锁都不得阻塞后续取锁，取锁时顺带清掉暂存残留。
		acquireFileLockSync(lockFile, { waitMs: 500 })()
		assert.deepEqual([existsSync(lockFile), readdirSync(publish).filter(name => name.includes('lock-tmp'))], [false, []])
	}
})

test('冻结门禁：prepared 未收敛不交付旧码中继、不展示归档、不改写快照，仍有直连', async t => {
	const { profile, bytes } = await fixture(t)
	// 只 prepare、不 commit：journal=prepared，core 仍是 format 2。
	const access = new RelayAccessStore(profile)
	await preparePairingUpgrade(profile, { accessStore: access })
	assert.deepEqual([readJson(pairingsFile(profile)).format, access.load().migration.phase], [2, 'prepared'])
	const calls = []
	const { RelayV2 } = await import('../relay-v2.js')
	// 启动重入会自己把 prepared 收敛成 committed：这里用「access 不可读」模拟无法收敛。
	writeFileSync(accessFile(profile), '{not json', { mode: 0o600 })
	const blockedBytes = readFileSync(pairingsFile(profile))
	const relay = await RelayV2.open(bridgeFor(profile, calls), stubNoise)
	t.after(() => relay.stop())
	assert.deepEqual([relay.converged, relay.upgrade.state], [false, 'blocked'])
	// 旧码仍可读（供直连），但绝不交付中继材料、绝不拨号、绝不消费 access。
	const pending = relay.pairings.pending(PENDING_ID)
	assert.equal(pending.secret, '8'.repeat(64))
	const phoneKey = '7'.repeat(64)
	assert.equal(await relay.bindAndTakePendingPhone({ id: PENDING_ID, phoneKey }), null)
	assert.equal(readText(accessFile(profile)), '{not json')
	// 面板：归档的中继效果不得展示；已领取设备的中继开关保持关闭态。
	const summary = await import('../bridge-pairing.js').then(m => m.relaySummary(relay, { id: PAIR_ID, phoneKey: PHONE_KEY }))
	assert.equal(summary, null)
	relay.resumeDialers()
	assert.equal(calls.length, 0)
	// 快照一字未改，下次启动仍能用原始字节精确校验。
	assert.deepEqual(readFileSync(pairingsFile(profile)), blockedBytes)
	// prepare 不改写 core：它仍是被 journal 摘录的那份 format 2 原始字节。
	assert.deepEqual(blockedBytes, bytes)
})

test('降级领取：迁移未收敛时拒绝消费带旧 phone 材料的旧码，保留唯一一份凭据', async t => {
	// format 2 + 未领取但已 redeem 的码：phone 材料只存在于配对记录里。
	const { profile } = await fixture(t)
	const before = readJson(pairingsFile(profile))
	const phone = before.records.find(record => record.id === PENDING_ID).relay.phone
	assert.deepEqual([phone.token, phone.resume], [PHONE_TOKEN, PHONE_RESUME])
	// access 不可读 = 降级（迁移无法收敛），必须走 direct 领取。
	writeFileSync(accessFile(profile), '{not json', { mode: 0o600 })
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = await RelayV2.open(bridgeFor(profile, []), stubNoise)
	t.after(() => relay.stop())
	assert.equal(relay.converged, false)
	const pending = relay.pairings.pending(PENDING_ID)
	// 冻结下配对写入被禁止：这是「不丢凭据」的第一道保证（不会走到摘除分支）。
	await rejectsCode(Promise.resolve().then(() => relay.pairings.claim(pending, '7'.repeat(64))), 'PAIRING_FROZEN')
	assert.deepEqual(readJson(pairingsFile(profile)).records.find(r => r.id === PENDING_ID).relay.phone,
		{ token: PHONE_TOKEN, resume: PHONE_RESUME }, '唯一一份 phone 材料必须原样留在记录里')
	// 解冻后（但 access 仍不可读 = direct 模式）也不得消费这份材料。
	relay.pairings.unfreeze()
	assert.equal(relay.pairings.claim(pending, '7'.repeat(64), { allowLegacyPhoneConsumption: false }), null)
	assert.deepEqual(readJson(pairingsFile(profile)).records.find(r => r.id === PENDING_ID).relay.phone,
		{ token: PHONE_TOKEN, resume: PHONE_RESUME })
	// 无 relay.phone 的纯直连记录不受限制：降级仍能完成直连配对。
	const direct = relay.pairings.create('direct-during-degrade')
	assert.deepEqual([direct.relay, relay.pairings.paired(direct.id)], [undefined, undefined])
	assert.ok(relay.pairings.claim(direct, '7'.repeat(64), { allowLegacyPhoneConsumption: false }))
})

test('待领材料：锁内用新时钟复核过期，请求时有效但拿锁时已失效则不交付', async t => {
	const { profile } = await fixture(t)
	const { RelayV2 } = await import('../relay-v2.js')
	const access = new RelayAccessStore(profile)
	const relay = await RelayV2.open(bridgeFor(profile, []), stubNoise)
	t.after(() => relay.stop())
	const phoneKey = '7'.repeat(64)
	const record = relay.pairings.claim(relay.pairings.pending(PENDING_ID), phoneKey).record
	const device = access.verify().devices[PENDING_ID]
	const expiresAt = device.legacy.pendingPhone.expiresAt
	// 唯一一次判定发生在锁内；传入的时钟已过期限，因此必须不交付。
	const clock = () => expiresAt + 1_000
	assert.equal(await relay.bindAndTakePendingPhone(record, { now: clock }), null)
	const after = access.verify().devices[PENDING_ID]
	assert.deepEqual([after.phoneKey, after.legacy.pendingPhone.token], [undefined, PHONE_TOKEN], '过期即不交付、也不消费')
})

/* ---------------- 二轮复验：锁互斥、no-op 水位、origin 预检 ---------------- */

/**
 * 锁互斥的三个真实断言：
 * 1. 接管死锁后必须重新原子发布自己的记录才算持锁；
 * 2. 持锁期间锁文件存在且内容是自己；
 * 3. 双进程争用时只有一个进入临界区。
 */
test('锁互斥：接管后必须重新发布，持锁期间锁文件存在，双进程只有一个进入临界区', async t => {
	if (!KERNEL_GUARD_SUPPORTED) { t.skip('kernel takeover guard unavailable on this platform'); return }
	const { dir } = await fixture(t)
	const lockPath = join(dir, 'state.lock')

	// (1) 死锁 -> 接管 -> 必须发布自己的记录；期间锁名必须存在且是本进程。
	writeFileSync(lockPath, '999999\n', { mode: 0o600 })
	const entered = []
	await withStateLock(lockPath, async () => {
		entered.push(process.pid)
		assert.equal(existsSync(lockPath), true, '持锁期间锁文件必须存在')
		assert.equal(readText(lockPath), `${process.pid}\n`, '锁文件必须是自己刚发布的完整记录')
	}, { waitMs: 500 })
	assert.deepEqual(entered, [process.pid])
	assert.deepEqual([existsSync(lockPath), readdirSync(dir).filter(n => n.includes('.tmp'))], [false, []])

	// (2) 双进程争用：并发跑 N 个持锁子进程，同一时刻只能有一个在临界区。
	const counter = join(dir, 'entered.log')
	writeFileSync(counter, '', { mode: 0o600 })
	const worker = join(dir, 'contend.mjs')
	writeFileSync(worker, `import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const M = ${JSON.stringify({ repoRoot, lockPath, counter })}
const load = p => import(pathToFileURL(join(M.repoRoot, p)).href)
const { appendFileSync, readFileSync } = await import('node:fs')
const { withStateLock } = await load('relay-lock.js')
await withStateLock(M.lockPath, async () => {
	const held = readFileSync(M.lockPath, 'utf8')
	if (held !== process.pid + '\\n') throw new Error('lock is not mine: ' + JSON.stringify(held))
	appendFileSync(M.counter, 'in\\n')
	await new Promise(done => setTimeout(done, 40))
	appendFileSync(M.counter, 'out\\n')
}, { waitMs: 8_000 })
`)
	const children = Array.from({ length: 4 }, () => spawn(process.execPath, [worker], { stdio: 'pipe' }))
	const results = await Promise.all(children.map(child => new Promise(resolve => {
		let stderr = ''
		child.stderr.on('data', chunk => { stderr += chunk })
		child.on('exit', code => resolve({ code, stderr }))
	})))
	assert.deepEqual(results.map(r => r.code), [0, 0, 0, 0], results.map(r => r.stderr).join('\n'))
	const events = readFileSync(counter, 'utf8').trim().split('\n')
	// 严格交替 in/out 说明没有并发进入；总数等于进程数。
	assert.deepEqual(events, Array.from({ length: 4 }, () => ['in', 'out']).flat())
	assert.deepEqual([existsSync(lockPath), readdirSync(dir).filter(n => n.endsWith('.tmp'))], [false, []])
})

test('锁接手：SIGKILL 命中真实接管窗口（删旧锁前/后）都不出现双持', async t => {
	if (!KERNEL_GUARD_SUPPORTED) { t.skip('kernel takeover guard unavailable on this platform'); return }
	for (const point of ['beforeLockRemove', 'afterLockRemove']) {
		const { dir } = await fixture(t)
		const lockPath = join(dir, 'state.lock')
		// 死锁：一个确认不存在的 PID，触发真正的接管路径。
		writeFileSync(lockPath, '999999\n', { mode: 0o600 })
		const worker = join(dir, 'takeover-crash.mjs')
		writeFileSync(worker, `import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const M = ${JSON.stringify({ repoRoot, lockPath, point })}
const load = p => import(pathToFileURL(join(M.repoRoot, p)).href)
const { acquireFileLockSync } = await load('relay-lock.js')
// 打点只在接管流程里触发：删旧锁前 / 删旧锁后（还没 link 自己的记录）。
acquireFileLockSync(M.lockPath, { waitMs: 500, hooks: { [M.point]: () => process.kill(process.pid, 'SIGKILL') } })
`)
		const crashed = spawnSync(process.execPath, [worker], { encoding: 'utf8' })
		assertCrashed(crashed, `${point} must really kill the takeover process`)
		// 崩溃后锁名必须是一致状态：要么还是那条死锁，要么已被删掉（绝不出现半条记录）。
		const leftover = existsSync(lockPath) ? readText(lockPath) : null
		assert.ok(leftover === null || leftover === '999999\n', `${point} left an inconsistent lock: ${JSON.stringify(leftover)}`)
		// 后续进程必须能进入，且进入时锁名是自己的完整记录（无双持）。
		const seen = []
		await withStateLock(lockPath, async () => { seen.push(readText(lockPath)) }, { waitMs: 2_000 })
		assert.deepEqual(seen, [`${process.pid}\n`], `${point} must leave a re-enterable lock`)
		assert.deepEqual([existsSync(lockPath), readdirSync(dir).filter(n => n.endsWith('.tmp'))], [false, []])
	}
})

test('锁争用：4 个子进程同时抢一把 SIGKILL 死锁，零双持且互斥进入', async t => {
	if (!KERNEL_GUARD_SUPPORTED) { t.skip('kernel takeover guard unavailable on this platform'); return }
	const { dir } = await fixture(t)
	const lockPath = join(dir, 'state.lock')
	const counter = join(dir, 'entered.log')
	writeFileSync(counter, '', { mode: 0o600 })
	// 先让一个进程在**删旧锁之前**被 SIGKILL（afterLockLinked 是它刚发布自己记录的瞬间），
	// 这样磁盘上留下的是一把真正被遗弃的死锁，而不是「已经删掉了」。
	const crasher = join(dir, 'crasher.mjs')
	writeFileSync(crasher, `import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const M = ${JSON.stringify({ repoRoot, lockPath })}
const load = p => import(pathToFileURL(join(M.repoRoot, p)).href)
const { acquireFileLockSync } = await load('relay-lock.js')
acquireFileLockSync(M.lockPath, { waitMs: 500, hooks: { afterLockLinked: () => process.kill(process.pid, 'SIGKILL') } })
`)
	const crashed = spawnSync(process.execPath, [crasher], { encoding: 'utf8' })
	assertCrashed(crashed, 'the holder must really be killed')
	// 显式断言死锁仍在：4 个争用进程抢的就是这一把。
	assert.equal(existsSync(lockPath), true, 'a dead lock must still exist on disk')
	assert.equal(readText(lockPath), `${crashed.pid}\n`, 'the dead lock must be the killed holder record')

	// 4 个真实进程用「就绪 → go」屏障同时发起取锁：进入临界区必须严格串行。
	//
	// 不做屏障时子进程启动有先后，先起来的那个可能已经把死锁接管掉，后面的人根本看不到
	// 这条残留记录，也就测不到「争用同一把死锁」。所以让每个 worker 先写 ready、再等主进程
	// 写 go，然后才同时去取锁；并在取锁前记录自己**实际看到**的残留记录。
	const worker = join(dir, 'contend.mjs')
	// 用 String.fromCharCode(10) 构造换行：模板字符串会吃掉反斜杠转义。
	writeFileSync(worker, `import { join as joinPath } from 'node:path'
import { pathToFileURL } from 'node:url'
const M = ${JSON.stringify({ repoRoot, lockPath, counter, dir, deadRecord: `${crashed.pid}\n` })}
const load = p => import(pathToFileURL(joinPath(M.repoRoot, p)).href)
const { appendFileSync, existsSync, readFileSync, writeFileSync } = await import('node:fs')
const { join } = await import('node:path')
const { withStateLock } = await load('relay-lock.js')
const LF = String.fromCharCode(10)
const deadline = Date.now() + 10_000
const readyFile = join(M.dir, 'ready-' + process.pid)
const goFile = join(M.dir, 'go')
// 在写 ready 之前先采样旧锁，避免与放行后的接管删除竞速。
appendFileSync(join(M.dir, 'observed.log'), (readFileSync(M.lockPath, 'utf8') === M.deadRecord ? 'dead' : 'other') + LF)
writeFileSync(readyFile, 'r' + LF)
// 自旋等 go：所有 worker 在同一瞬间放行，再同时发起取锁。
while (!existsSync(goFile)) {
	if (Date.now() > deadline) throw new Error('timed out waiting for go')
	await new Promise(done => setTimeout(done, 2))
}
await withStateLock(M.lockPath, async () => {
	const held = readFileSync(M.lockPath, 'utf8')
	if (held !== process.pid + LF) throw new Error('not exclusive: ' + JSON.stringify(held))
	appendFileSync(M.counter, 'in' + LF)
	await new Promise(done => setTimeout(done, 30))
	appendFileSync(M.counter, 'out' + LF)
}, { waitMs: 10_000 })
`)
	const children = Array.from({ length: 4 }, () => spawn(process.execPath, [worker], { stdio: 'pipe' }))
	// 屏障第一段：等 4 个 worker 全部就绪（最多 10s），再统一放行。
	const barrierDeadline = Date.now() + 10_000
	while (readdirSync(dir).filter(name => name.startsWith('ready-')).length < 4) {
		assert.ok(Date.now() < barrierDeadline, 'all four workers must reach the barrier')
		await new Promise(done => setTimeout(done, 5))
	}
	writeFileSync(join(dir, 'go'), 'go\n')
	const results = await Promise.all(children.map(child => new Promise(resolve => {
		let stderr = ''
		child.stderr.on('data', chunk => { stderr += chunk })
		child.on('exit', code => resolve({ code, stderr }))
	})))
	assert.deepEqual(results.map(r => r.code), [0, 0, 0, 0], results.map(r => r.stderr).join('\n'))
	// 放行前四个 worker 均已观测到同一条残留死锁记录。
	const observed = readFileSync(join(dir, 'observed.log'), 'utf8').trim().split('\n')
	assert.equal(observed.length, 4, 'every worker must record what it observed')
	assert.equal(observed.filter(entry => entry === 'dead').length, 4,
		`all four workers must observe the same dead lock record before go, saw ${JSON.stringify(observed)}`)
	// 严格交替 in/out：记录区间内无临界区重叠。
	assert.deepEqual(readFileSync(counter, 'utf8').trim().split('\n'),
		Array.from({ length: 4 }, () => ['in', 'out']).flat())
	assert.equal(existsSync(lockPath), false)
})

test('锁内拒绝（含待前滚候选）：prepared/已绑定/已过期都进锁且磁盘一字未改', async t => {
	const { profile } = await fixture(t)
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = await RelayV2.open(bridgeFor(profile, []), stubNoise)
	t.after(() => relay.stop())
	const access = relay.access
	const pairId = PENDING_ID

	/** 逐字节快照：水位、access 本体、以及所有候选文件。 */
	const snapshot = () => ({
		seq: readJson(watermarkFile(profile)).commitSeq,
		access: readFileSync(accessFile(profile)),
		watermark: readFileSync(watermarkFile(profile)),
		candidates: readdirSync(stateDir(profile))
			.filter(name => /^access-v1\.json\.[0-9a-f]{32}\.candidate$/.test(name))
			.sort()
			.map(name => [name, readFileSync(join(stateDir(profile), name))]),
	})
	const decisions = []
	const originalUpdate = access.update.bind(access)
	access.update = async (readCurrent, mutate) => originalUpdate(readCurrent, base => {
		const result = mutate(base)
		decisions.push(result?.publish === false ? 'no-publish' : 'publish')
		return result
	})
	t.after(() => { access.update = originalUpdate })

	/** 制造一个「水位已 durable、rename 未完成」的待前滚候选（默认本用例的 profile）。 */
	const stageCandidate = async (target = profile) => {
		const hooks = { publishAfterWatermark: () => { throw new Error('crash-before-rename') } }
		const staged = new (await import('../relay-access-store.js')).RelayAccessStore(target, { hooks })
		await assert.rejects(staged.update(() => staged.load(), state => ({ state: { ...state,
			policy: { ...state.policy, enabled: true } } })))
		const names = readdirSync(stateDir(target)).filter(name => /^access-v1\.json\.[0-9a-f]{32}\.candidate$/.test(name))
		assert.equal(names.length, 1, 'a matching candidate must be staged on disk')
		return names[0]
	}

	// (a) 已绑定到别的身份：锁内拒绝，且不 adopt 待前滚候选。
	await access.update(() => access.load(), state => ({ state: { ...state, devices: { ...state.devices,
		[access.load().devices[pairId] ? pairId : pairId]: { ...access.load().devices[pairId], phoneKey: '6'.repeat(64) } } } }))
	await stageCandidate()
	// 注意：stageCandidate 自己会推进水位并留下候选；从这一刻起做基线。
	const bound = snapshot()
	decisions.length = 0
	assert.equal(await relay.bindAndTakePendingPhone({ id: pairId, phoneKey: '7'.repeat(64) }), null)
	assert.deepEqual(decisions, ['no-publish'], 'the bound rejection must decide inside the lock')
	assert.deepEqual(snapshot(), bound, 'a bound rejection must not adopt the candidate or publish')

	// (b) 材料已过期：新建干净 profile（改回未绑定会与水位绑定冲突），同样布置候选。
	const clean = await fixture(t)
	const cleanRelay = await RelayV2.open(bridgeFor(clean.profile, []), stubNoise)
	t.after(() => cleanRelay.stop())
	await cleanRelay.access.update(() => cleanRelay.access.load(), state => ({ state: { ...state,
		devices: { ...state.devices, [pairId]: { ...state.devices[pairId], legacy: { ...state.devices[pairId].legacy,
			pendingPhone: { origin: ORIGIN, token: PHONE_TOKEN, resume: PHONE_RESUME, expiresAt: Date.now() - 1 } } } } } }))
	const cleanAccess = cleanRelay.access
	const cleanSnapshot = () => ({
		seq: readJson(watermarkFile(clean.profile)).commitSeq,
		access: readFileSync(accessFile(clean.profile)),
		watermark: readFileSync(watermarkFile(clean.profile)),
		candidates: readdirSync(stateDir(clean.profile))
			.filter(name => /^access-v1\.json\.[0-9a-f]{32}\.candidate$/.test(name))
			.sort()
			.map(name => [name, readFileSync(join(stateDir(clean.profile), name))]),
	})
	const cleanDecisions = []
	const cleanOriginal = cleanAccess.update.bind(cleanAccess)
	cleanAccess.update = async (readCurrent, mutate) => cleanOriginal(readCurrent, base => {
		const result = mutate(base)
		cleanDecisions.push(result?.publish === false ? 'no-publish' : 'publish')
		return result
	})
	t.after(() => { cleanAccess.update = cleanOriginal })
	const stagedName = await stageCandidate(clean.profile)
	assert.ok(existsSync(join(stateDir(clean.profile), stagedName)))
	const expired = cleanSnapshot()
	cleanDecisions.length = 0
	assert.equal(await cleanRelay.bindAndTakePendingPhone({ id: pairId, phoneKey: '7'.repeat(64) }), null)
	assert.deepEqual(cleanDecisions, ['no-publish'], 'the expired rejection must decide inside the lock')
	assert.deepEqual(cleanSnapshot(), expired, 'an expired rejection must not adopt the candidate or publish')

	/*
	 * (c) prepared 未收敛：让预检**通过**，执行真正进入 `update()` 锁内，由锁内读取到的
	 * 磁盘上真实 `prepared` journal 触发 `publish:false` 拒绝，再逐字节比对。
	 */
	const { bindAndTakeLegacyPendingPhone, preparePairingUpgrade } = await import('../relay-pairing-migration.js')
	const preparedProfile = await fixture(t)
	const preparedAccess = new RelayAccessStore(preparedProfile.profile)
	await preparePairingUpgrade(preparedProfile.profile, { accessStore: preparedAccess })
	// 让待领材料处于「可交付但未过期」：这样预检不会提前返回，必然走到锁内。
	await preparedAccess.update(() => preparedAccess.load(), state => ({ state: { ...state,
		devices: { ...state.devices, [pairId]: { ...state.devices[pairId], legacy: { ...state.devices[pairId].legacy,
			pendingPhone: { origin: ORIGIN, token: PHONE_TOKEN, resume: PHONE_RESUME, expiresAt: Date.now() + 600_000 } } } } } }))
	// 再补一个待前滚候选，确保「不 adopt」也能被逐字节验证。
	const preparedCandidate = await stageCandidate(preparedProfile.profile)
	assert.ok(existsSync(join(stateDir(preparedProfile.profile), preparedCandidate)))
	assert.equal(preparedAccess.verify().migration.phase, 'prepared')
	const preparedSnapshot = () => ({
		seq: readJson(watermarkFile(preparedProfile.profile)).commitSeq,
		access: readFileSync(accessFile(preparedProfile.profile)),
		watermark: readFileSync(watermarkFile(preparedProfile.profile)),
		candidates: readdirSync(stateDir(preparedProfile.profile))
			.filter(name => /^access-v1\.json\.[0-9a-f]{32}\.candidate$/.test(name))
			.sort()
			.map(name => [name, readFileSync(join(stateDir(preparedProfile.profile), name))]),
	})
	const preparedDecisions = []
	const preparedOriginal = preparedAccess.update.bind(preparedAccess)
	preparedAccess.update = async (readCurrent, mutate) => preparedOriginal(readCurrent, base => {
		const result = mutate(base)
		preparedDecisions.push(result?.publish === false ? 'no-publish' : 'publish')
		return result
	})
	t.after(() => { preparedAccess.update = preparedOriginal })
	const beforePrepared = preparedSnapshot()
	assert.equal(await bindAndTakeLegacyPendingPhone(preparedAccess, { id: pairId, phoneKey: '7'.repeat(64) }), null)
	// 关键：确实进入了锁内事务并给出了显式 no-publish（而不是预检提前返回）。
	assert.deepEqual(preparedDecisions, ['no-publish'], 'the prepared rejection must decide inside the lock')
	assert.deepEqual(preparedSnapshot(), beforePrepared, 'a prepared rejection must leave every byte intact')
})

test('strictRelayOrigin 原始输入预检：只有 http(s)://authority 与可选根斜杠', async t => {
	const { strictRelayOrigin } = await import('../relay-v2.js')
	for (const good of ['https://relay.example', 'https://relay.example/', 'http://127.0.0.1:8080', 'https://relay.example:8443/']) {
		assert.equal(typeof strictRelayOrigin(good), 'string', `must accept ${good}`)
	}
	// `new URL()` 会把这些归一化后才看起来合法；预检必须在归一化之前拒掉。
	for (const bad of ['https://relay.example/?', 'https://@relay.example', 'https://relay.example/secret/..',
		'https://relay.example?x=1', 'https://relay.example#f', 'https://u:p@relay.example', 'https://relay.example/a',
		'wss://relay.example', 'HTTP://relay.example', 'https:/relay.example', 'https://relay.example//',
		// 控制字符必须在 trim()/URL 解析之前就拒掉。
		'https://relay.example\u0000', 'https://relay.example\n', '\u0000https://relay.example', 'https://relay.example\t']) {
		assert.equal(strictRelayOrigin(bad), null, `must reject ${JSON.stringify(bad)}`)
	}
})

test('首启核验：悬空软链接不得被当作「access 不存在」', async t => {
	const { profile } = await fixture(t)
	const stateDirPath = stateDir(profile)
	// 配对文件缺失 + access 是悬空软链接：existsSync 会跟随失败，必须在 lstat 层拦下。
	rmSync(pairingsFile(profile), { force: true })
	rmSync(watermarkFile(profile), { force: true })
	symlinkSync(join(profile, 'nowhere.json'), accessFile(profile))
	assert.equal(existsSync(accessFile(profile)), false, 'existsSync follows the dangling link')
	const calls = []
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = await RelayV2.open(bridgeFor(profile, calls), stubNoise)
	t.after(() => relay.stop())
	assert.deepEqual([relay.converged, relay.upgrade.state, relay.upgrade.reason],
		[false, 'blocked', 'access-present-without-pairings'])
	assert.equal(existsSync(pairingsFile(profile)), false, 'a frozen profile must not be re-initialised')
	assert.equal(relay.pairings.identity, null)
	await rejectsCode(relay.create('must-not-write'), 'PAIRING_FROZEN')
	relay.resumeDialers()
	assert.deepEqual(calls, [])
	assert.ok(stateDirPath.endsWith('relay-v2'))
})

test('首启核验：access 仍在但水位缺失时启动即冻结', async t => {
	const { profile } = await upgraded(await fixture(t).then(f => f.profile))
	rmSync(pairingsFile(profile), { force: true })
	// 水位文件删掉（看起来「从未发布」），但 access 本体还在。
	rmSync(watermarkFile(profile), { force: true })
	assert.deepEqual([existsSync(accessFile(profile)), existsSync(watermarkFile(profile))], [true, false])
	const calls = []
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = await RelayV2.open(bridgeFor(profile, calls), stubNoise)
	t.after(() => relay.stop())
	assert.deepEqual([relay.converged, relay.upgrade.state, relay.upgrade.reason],
		[false, 'blocked', 'access-present-without-pairings'])
	// 不重建身份、不写初始快照、不允许写配对、零拨号。
	assert.equal(existsSync(pairingsFile(profile)), false)
	assert.equal(relay.pairings.identity, null, 'a frozen read-only store must not mint an identity')
	await rejectsCode(relay.create('must-not-write'), 'PAIRING_FROZEN')
	relay.resumeDialers()
	assert.deepEqual(calls, [])
})

test('首启核验水位：只剩已发布水位时冻结，绝不重建身份或允许写配对', async t => {
	const { profile } = await upgraded(await fixture(t).then(f => f.profile))
	// 只留已发布的水位：删掉配对文件与 access。
	rmSync(pairingsFile(profile), { force: true })
	rmSync(accessFile(profile), { force: true })
	const watermark = readJson(watermarkFile(profile))
	assert.ok(watermark.commitSeq > 0 && watermark.accessSha256 !== null, 'fixture must leave a published watermark')
	const calls = []
	const { RelayV2 } = await import('../relay-v2.js')
	const relay = await RelayV2.open(bridgeFor(profile, calls), stubNoise)
	t.after(() => relay.stop())
	// 冻结而不是「全新初始化」：已发布的授权丢失不能被当成首次启动。
	assert.deepEqual([relay.converged, relay.upgrade.state, relay.everPublished],
		[false, 'blocked', true])
	assert.equal(relay.upgrade.reason, 'access-published-without-pairings')
	// 不重建身份、不写初始快照、不允许写配对。
	assert.equal(existsSync(pairingsFile(profile)), false, 'a frozen profile must not be re-initialised')
	await rejectsCode(relay.create('must-not-write'), 'PAIRING_FROZEN')
	assert.equal(existsSync(pairingsFile(profile)), false)
	// 仍然零拨号。
	relay.resumeDialers()
	assert.deepEqual(calls, [])
})
