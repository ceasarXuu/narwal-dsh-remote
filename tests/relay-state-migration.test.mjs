// #9 D1：配对 format 3 + 访问存储/水位 + 迁移 journal 的定向测试（设计 3.1/3.2）：覆盖
// format 2 旧行为、format 3 白名单、逐写点崩溃、防回退水位、晚到操作、pending 交付门禁、
// 路径 no-follow、目录 fsync 失败可见、SIGKILL 后重开。只用临时目录，不碰真实 profile。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RelayPairingStore, withStateLock, writeFileDurableSync, acquireFileLockSync, FileLockTimeoutError } from '../relay-pairing-store.js'
import { ACCESS_STATES, RelayAccessStore, canonicalOrigin, emptyAccessState, emptyWatermark, newAuthorityId, validateAccessState } from '../relay-access-store.js'
import { BACKUP_FILE, commitPairingUpgrade, preparePairingUpgrade, readDesktopRelayState, readLegacyPendingPhone } from '../relay-pairing-migration.js'

const KEY_A = 'a'.repeat(64), KEY_B = 'b'.repeat(64), HOST_TOKEN = 'c'.repeat(64), HOST_RESUME = 'd'.repeat(64)
const PHONE_TOKEN = 'e'.repeat(64), PHONE_RESUME = 'f'.repeat(64), PHONE_KEY = '9'.repeat(64)
const ORIGIN = 'https://astropath.work', PAIR_ID = '1'.repeat(32), PENDING_ID = '2'.repeat(32), CREATED = '2026-12-05T12:00:00.000Z'
const stubNoise = { generateKeypair: () => ({ privateKey: KEY_A, publicKey: KEY_B }) }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const readText = file => readFileSync(file, 'utf8')
const readJson = file => JSON.parse(readText(file))
const at = (profile, name) => join(profile, 'relay-v2', name)
const stateDir = profile => at(profile, '')
const pairingsFile = profile => at(profile, 'pairings.json')
const accessFile = profile => at(profile, 'access-v1.json')
const watermarkFile = profile => at(profile, 'access-watermark-v1.json')
const backupFile = profile => at(profile, BACKUP_FILE)
const repoRoot = new URL('../', import.meta.url).pathname
const isCode = code => error => error.code === code
const rejectsCode = (promise, code) => assert.rejects(promise, isCode(code))
const throwsCode = (fn, code) => assert.throws(fn, isCode(code))
/** macOS tmpdir 含 /var → /private/var 软链接；存储层锚定真实路径，测试也必须用真实路径。 */
async function tempProfile(t) {
	const dir = realpathSync(await mkdtemp(join(tmpdir(), 'narwal-state-migration-')))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

// 真实 redeem 只下发 {token,resume}，phone 分支没有 url；夹具不得凭空补。
const relayBranch = (expiresAt = Date.now() + 3_600_000) => ({
	url: 'wss://astropath.work', expiresAt, host: { token: HOST_TOKEN, resume: HOST_RESUME }, phone: { token: PHONE_TOKEN, resume: PHONE_RESUME },
})
const format2State = () => ({
	format: 2, identity: { privateKey: KEY_A, publicKey: KEY_B },
	records: [
		{ id: PAIR_ID, label: 'iPhone', createdAt: CREATED, phoneKey: PHONE_KEY, relay: relayBranch() },
		{ id: PENDING_ID, label: 'iPad', createdAt: CREATED, expiresAt: Date.now() + 600_000, secret: '8'.repeat(64), relay: relayBranch(Date.now() + 600_000) },
	],
})
const device = (overrides = {}) => ({ phoneKey: PHONE_KEY, allowRelay: true, authorityId: newAuthorityId(), revision: 1, ...overrides })

/** 按「目标文件（字面或谓词）+ 写点」注入崩溃：只有命中时抛错，其它写点正常完成并全部记账。 */
function crashHooks(target, point, hits = []) {
	const matches = typeof target === 'function' ? target : file => file === target
	const fire = (file, name) => {
		hits.push(`${name}:${file}`)
		if (matches(file) && name === point) throw new Error(`crash:${name}`)
	}
	return { hits, afterTempWrite: fire, afterFileSync: fire, afterRename: fire, beforeDirSync: fire,
		afterDirSync: fire, publishAfterWatermark: fire, publishAfterRename: fire, publishAfterDirSync: fire }
}

async function prepared(profile) {
	const access = new RelayAccessStore(profile)
	return { access, result: await preparePairingUpgrade(profile, { accessStore: access }) }
}

/** 带已知 targetOrigin（可选 devices）的 access store。 */
async function accessProfile(t, devices) {
	const profile = await tempProfile(t)
	const store = new RelayAccessStore(profile)
	await store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, targetOrigin: ORIGIN }, ...(devices ? { devices } : {}) } }))
	return { profile, store }
}

/** 写出合法 format 2 夹具（目录 0700、文件 0600），返回常用路径。 */
function fixtureAt(profile, state = format2State()) {
	mkdirSync(stateDir(profile), { recursive: true, mode: 0o700 })
	chmodSync(stateDir(profile), 0o700)
	writeFileSync(pairingsFile(profile), JSON.stringify(state), { mode: 0o600 })
	return { profile, file: pairingsFile(profile), dir: stateDir(profile), bytes: readFileSync(pairingsFile(profile)) }
}
const fixture = async (t, state) => fixtureAt(await tempProfile(t), state)

/** 走完 prepare + commit。 */
async function upgraded(profile) {
	const { access } = await prepared(profile)
	await commitPairingUpgrade(profile, { accessStore: access })
	return access
}

const KILL = "process.kill(process.pid, 'SIGKILL')"
const PRELUDE = `const { RelayAccessStore } = await load('relay-access-store.js')`
// 两个硬崩脚本：发布事务中途、迁移提交点之后。
const SCRIPT_PUBLISH = `${PRELUDE}
const store = new RelayAccessStore(M.profile, { hooks: { publishAfterWatermark: () => ${KILL} } })
await store.update(() => store.load(), () => ({ format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true, targetOrigin: '${ORIGIN}' }, accounts: {}, devices: {}, pendingOps: [], receipts: [] }))`
const SCRIPT_MIGRATE = `${PRELUDE}
const { commitPairingUpgrade, preparePairingUpgrade } = await load('relay-pairing-migration.js')
const access = new RelayAccessStore(M.profile)
await preparePairingUpgrade(M.profile, { accessStore: access })
await commitPairingUpgrade(M.profile, { accessStore: access, hooks: { afterDirSync: file => { if (file.endsWith('pairings.json')) ${KILL} } } })`
/** 在独立进程里跑脚本并断言它被 SIGKILL（真硬崩，不是异常+finally）。 */
function crashProcess(profile, name, body) {
	writeFileSync(join(profile, name), `const M = ${JSON.stringify({ repoRoot, profile })}\nconst load = p => import(M.repoRoot + p)\n${body}\n`)
	assert.equal(spawnSync(process.execPath, [join(profile, name)], { encoding: 'utf8' }).signal, 'SIGKILL', `子进程必须真的被杀掉：${name}`)
}

test('配对存储：迁移默认关闭时 format 2 逐字不变，format 3 只写白名单且拒绝旧 writer 覆回', async t => {
	// (1) 迁移默认不启用：format 2 读写/claim/relabel/revoke 与拨号字段逐字保持。
	const { profile, file, bytes } = await fixture(t)
	const store = new RelayPairingStore(profile, stubNoise)
	assert.equal(store.writeFormat, 2)
	const paired = store.paired(PAIR_ID)
	// relay-v2.js startDialer 依赖的字段必须原样存在。
	assert.deepEqual([paired.relay.url, paired.relay.host, store.pending(PENDING_ID).secret], ['wss://astropath.work', { token: HOST_TOKEN, resume: HOST_RESUME }, '8'.repeat(64)])
	assert.deepEqual(readFileSync(file), bytes, '只读打开不得产生迁移或额外写入')
	const created = store.create('new phone')
	assert.deepEqual([created.relay, readJson(file).format], [undefined, 2])
	const claimed = store.claim(created, '7'.repeat(64))
	assert.deepEqual([claimed.record.phoneKey, claimed.record.relay], ['7'.repeat(64), undefined])
	assert.equal(store.relabel(created.id, 'renamed').label, 'renamed')
	store.revoke(created.id)
	assert.equal(store.paired(created.id), undefined)
	// 拨号仍读 record.relay（relay-v2.js startDialer 的字段不变）。
	const { RelayV2 } = await import('../relay-v2.js')
	const calls = []
	class FakeWs {
		constructor(url, options) { calls.push({ url: String(url), headers: options?.headers }) }
		on() {}
		once() {}
		terminate() {}
	}
	const relay = new RelayV2({ store: { dir: profile, list: () => [] }, log: { info() {}, warn() {} }, config: {}, stopping: false, deps: { WS: FakeWs } }, stubNoise)
	t.after(() => relay.stop())
	relay.pairings = store
	relay.startDialer(store.paired(PAIR_ID))
	assert.deepEqual([calls.length, calls[0].url, calls[0].headers.authorization, calls[0].headers['x-narwal-relay-resume']], [1, 'wss://astropath.work/v2/ws/host', `Bearer ${HOST_TOKEN}`, HOST_RESUME])
	relay.stopDialer(PAIR_ID)
	assert.equal(store.create('direct-only').relay, undefined)
	relay.startDialer(store.list().at(-1))
	assert.equal(calls.length, 1)

	// (2) 联合切换后：format 3 只写 identity + records 白名单，且拒绝任何白名单外字段。
	const switched = await fixture(t)
	const stale = new RelayPairingStore(switched.profile, stubNoise)
	const access = await upgraded(switched.profile)
	const format3 = new RelayPairingStore(switched.profile, stubNoise)
	assert.equal(format3.writeFormat, 3)
	assert.equal(format3.create('format3', relayBranch()).relay, undefined)
	const saved = readJson(format3.file)
	assert.deepEqual([Object.keys(saved).sort(), Object.keys(saved.identity).sort()], [['format', 'identity', 'records'], ['privateKey', 'publicKey']])
	const allowed = ['id', 'label', 'createdAt', 'expiresAt', 'secret', 'phoneKey']
	const text = readText(format3.file)
	assert.deepEqual([saved.records.flatMap(record => Object.keys(record).filter(key => !allowed.includes(key))), [HOST_TOKEN, HOST_RESUME, PHONE_TOKEN, PHONE_RESUME].filter(secret => text.includes(secret))], [[], []])
	assert.equal(new RelayPairingStore(switched.profile, stubNoise).paired(PAIR_ID).phoneKey, PHONE_KEY)
	// 旧 format 2 writer 实例在提交后必须拒绝写入，不能把 format 3 覆回 format 2。
	assert.equal(stale.writeFormat, 2)
	throwsCode(() => stale.create('stale-writer'), 'PAIRING_WRITER_STALE')
	const after = readJson(format3.file)
	assert.deepEqual([after.format, after.records.some(record => record.label === 'stale-writer'), readDesktopRelayState(format3, access).relay], [3, false, 'ready'])
	// 磁盘上混入 relay 分支的 format 3 视为损坏。
	const { profile: dirty } = await fixture(t)
	const tainted = { format: 3, identity: { privateKey: KEY_A, publicKey: KEY_B }, records: [{ id: PAIR_ID, label: 'x', createdAt: CREATED, phoneKey: PHONE_KEY, relay: { url: 'wss://a' } }] }
	writeFileSync(pairingsFile(dirty), JSON.stringify(tainted), { mode: 0o600 })
	assert.throws(() => new RelayPairingStore(dirty, stubNoise), /Invalid v3 pairing record/)
})

test('access-v1：0700/0600、format 1、水位同事务、revision 串行与防回退', async t => {
	const profile = await tempProfile(t)
	const store = new RelayAccessStore(profile)
	await store.update(() => store.load(), () => emptyAccessState())
	assert.deepEqual([statSync(stateDir(profile)).mode & 0o777, statSync(accessFile(profile)).mode & 0o777, statSync(watermarkFile(profile)).mode & 0o777], [0o700, 0o600, 0o600])
	const saved = readJson(accessFile(profile))
	assert.deepEqual([Object.keys(saved).sort(), saved.format, saved.migration, saved.policy], [['accounts', 'devices', 'format', 'migration', 'pendingOps', 'policy', 'receipts'], 1, null, { enabled: false, defaultAllowRelay: false, targetOrigin: null }])
	const watermark = readJson(watermarkFile(profile))
	assert.deepEqual([watermark.commitSeq, watermark.accessSha256, store.verify().format], [1, sha256(readFileSync(accessFile(profile))), 1])
	assert.deepEqual(emptyWatermark(), { format: 1, commitSeq: 0, transactionId: null, accessSha256: null, bindings: {} })
	// 白名单：未知字段、未知 phase、非 canonical origin 都视为损坏。
	const bogusRoute = { origin: ORIGIN, routeId: PAIR_ID, routeEpoch: 1, phoneToken: PHONE_TOKEN, phase: 'bogus' }
	for (const [bad, pattern] of [[{ ...emptyAccessState(), extra: true }, /unknown field/],
		[{ ...emptyAccessState(), devices: { [PAIR_ID]: { ...device(), route: bogusRoute } } }, /not allowed/],
		[{ ...emptyAccessState(), policy: { enabled: true, defaultAllowRelay: false, targetOrigin: 'https://a.example/path' } }, /bare origin|canonical/]]) {
		assert.throws(() => validateAccessState(bad), pattern)
	}
	assert.deepEqual([canonicalOrigin('wss://astropath.work'), ACCESS_STATES.includes('legacy-ready')], [ORIGIN, true])
	assert.throws(() => canonicalOrigin('http://example.com'), /HTTPS/)

	// revision 串行：内容不变不递增，改了才 +1；并发写入不丢更新。
	const { profile: live, store: liveStore } = await accessProfile(t, { [PAIR_ID]: device() })
	const read = () => liveStore.load().devices[PAIR_ID]
	const revision = read().revision
	const write = (patch, expected) => liveStore.update(() => liveStore.load(), state => ({ state: { ...state, devices: { [PAIR_ID]: { ...state.devices[PAIR_ID], ...patch } } }, expected }))
	const expect = { devices: { [PAIR_ID]: revision } }
	await write({}, expect)
	assert.equal(read().revision, revision, '内容不变不递增')
	await write({ allowRelay: false }, expect)
	assert.equal(read().revision, revision + 1)
	await rejectsCode(write({ allowRelay: true }, expect), 'ACCESS_REVISION_CONFLICT')
	await Promise.all(Array.from({ length: 8 }, (_u, index) => write({ allowRelay: index % 2 === 0 })))
	assert.ok(read().revision >= revision + 1)
	// 防回退：authorityId 写入水位且不得被 update 替换，revision 不得回退。
	const current = read()
	const replace = next => liveStore.update(() => liveStore.load(), state => ({ state: { ...state, devices: { [PAIR_ID]: next } } }))
	assert.deepEqual([/^[0-9a-f]{32}$/.test(current.authorityId), readJson(watermarkFile(live)).bindings[PAIR_ID].authorityId === current.authorityId], [true, true])
	await rejectsCode(replace({ ...current, revision: 1 }), 'ACCESS_REVISION_CONFLICT')
	await rejectsCode(replace({ ...current, authorityId: newAuthorityId() }), 'ACCESS_AUTHORITY_CONFLICT')
	assert.equal(read().authorityId, current.authorityId)

	// 水位/摘要不匹配：拒绝发布新授权，只允许显式 reset。
	writeFileSync(accessFile(profile), JSON.stringify({ ...saved, policy: { enabled: true, defaultAllowRelay: true, targetOrigin: ORIGIN } }), { mode: 0o600 })
	throwsCode(() => store.verify(), 'ACCESS_RESET_REQUIRED')
	await rejectsCode(store.update(() => store.load(), state => ({ state: { ...state } })), 'ACCESS_RESET_REQUIRED')
	rmSync(watermarkFile(profile))
	throwsCode(() => store.verify(), 'ACCESS_RESET_REQUIRED')
	await rejectsCode(store.resetAccess(emptyAccessState()), 'ACCESS_ARGUMENT_INVALID')
	assert.equal((await store.resetAccess(emptyAccessState(), { reason: 'access-corrupt-recovery' })).format, 1)
	assert.equal(store.verify().format, 1)
})
test('待办操作：主体/请求哈希/幂等回执，晚到提交不得覆盖新授权，拒绝跨 origin 串单', async t => {
	// (1) prepare/commit 基本语义与幂等回执。
	const { store: plain } = await accessProfile(t)
	// 未知 origin、邀请码、未知 kind、缺主体一律拒绝（晚到操作必须可按主体核对）。
	for (const [operation, code] of [
		[{ kind: 'redeem', opOrigin: 'https://evil.example', expectedEpoch: 0, candidates: { accountToken: HOST_TOKEN } }, 'ACCESS_ORIGIN_UNKNOWN'],
		[{ kind: 'redeem', opOrigin: ORIGIN, expectedEpoch: 0, candidates: { accountToken: HOST_TOKEN, invite: KEY_A } }, 'ACCESS_INVALID'],
		[{ kind: 'nope', opOrigin: ORIGIN, expectedEpoch: 0 }, 'ACCESS_INVALID'],
		[{ kind: 'redeem', opOrigin: ORIGIN, expectedEpoch: 0, candidates: {} }, 'ACCESS_INVALID'],
	]) await rejectsCode(plain.prepareOperation(operation), code)
	const { pendingOps } = await plain.prepareOperation({ kind: 'redeem', opOrigin: ORIGIN, expectedEpoch: 0, subject: { ownerId: 'owner_1' }, candidates: { accountToken: HOST_TOKEN, desktopToken: HOST_RESUME } })
	assert.deepEqual([/^[0-9a-f]{64}$/.test(pendingOps[0].requestHash), (await plain.prepareOperation(pendingOps[0])).pendingOps.length], [true, 1], '同一 operation 重复准备幂等')
	const account = { origin: ORIGIN, ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: HOST_TOKEN, desktopToken: HOST_RESUME, accountEpoch: 1, desktopEpoch: 1 }
	const committed = await plain.commitOperation(pendingOps[0].operationId, { account, requestHash: pendingOps[0].requestHash })
	assert.deepEqual([committed.pendingOps.length, committed.accounts[ORIGIN].ownerId, committed.receipts[0].operationId], [0, 'owner_1', pendingOps[0].operationId])
	// 同 ID 重放：读回原结果，不报未知；请求哈希不同则拒绝，未知 ID 报未知。
	assert.equal((await plain.commitOperation(pendingOps[0].operationId, { account, requestHash: pendingOps[0].requestHash })).accounts[ORIGIN].ownerId, 'owner_1')
	await rejectsCode(plain.commitOperation(pendingOps[0].operationId, { requestHash: 'b'.repeat(64) }), 'ACCESS_OPERATION_CONFLICT')
	await rejectsCode(plain.commitOperation('3'.repeat(32)), 'ACCESS_OPERATION_UNKNOWN')
	// (2) 晚到提交不得覆盖更晚的授权；跨 origin / 串单绑定一律拒绝。
	const { store } = await accessProfile(t, { [PAIR_ID]: device() })
	const expectedRevision = store.load().devices[PAIR_ID].revision
	const route = { origin: ORIGIN, routeId: PAIR_ID, routeEpoch: 1, phoneToken: PHONE_TOKEN, phase: 'ready' }
	const prepare = extra => store.prepareOperation({ kind: 'route-create', opOrigin: ORIGIN, expectedEpoch: 0, routeId: PAIR_ID,
		subject: { pairId: PAIR_ID, phoneKey: PHONE_KEY }, candidates: { phoneToken: PHONE_TOKEN, resume: PHONE_RESUME }, expectedRevision, ...extra })
	const first = (await prepare()).pendingOps[0]
	for (const [binding, code] of [
		[{ device: PAIR_ID, route, requestHash: 'b'.repeat(64) }, 'ACCESS_OPERATION_CONFLICT'],
		[{ device: PAIR_ID, route: { ...route, origin: 'https://other.example' } }, 'ACCESS_ORIGIN_MISMATCH'],
		[{ device: PAIR_ID, route: { ...route, routeId: '3'.repeat(32) } }, 'ACCESS_OPERATION_CONFLICT'],
	]) await rejectsCode(store.commitOperation(first.operationId, binding), code)
	const wrongPhone = (await prepare({ subject: { pairId: PAIR_ID, phoneKey: '7'.repeat(64) } })).pendingOps.at(-1)
	await rejectsCode(store.commitOperation(wrongPhone.operationId, { device: PAIR_ID, route }), 'ACCESS_SUBJECT_MISMATCH')
	// 期间发生新授权（revision 前进）：旧操作的 CAS 必须失败，且不得覆盖任何新内容。
	await store.update(() => store.load(), current => ({ state: { ...current, devices: { [PAIR_ID]: { ...current.devices[PAIR_ID], allowRelay: false } } } }))
	await rejectsCode(store.commitOperation(first.operationId, { device: PAIR_ID, route }), 'ACCESS_REVISION_CONFLICT')
	assert.deepEqual([store.load().devices[PAIR_ID].allowRelay, store.load().devices[PAIR_ID].route], [false, undefined])
	// 按当前 revision 重新准备后提交：新授权保持不变，路由按新决定绑定。
	const later = (await prepare({ expectedRevision: undefined })).pendingOps.at(-1)
	const routed = await store.commitOperation(later.operationId, { device: PAIR_ID, route })
	assert.deepEqual([routed.devices[PAIR_ID].allowRelay, routed.devices[PAIR_ID].route], [false, { ...route, resume: PHONE_RESUME }])
})

test('落盘边界：逐写点崩溃不丢内容，软链接/越权路径被拒，锁超时不强删', async t => {
	// 落盘原语：崩溃时目标要么旧要么新，目录 fsync 失败必须上抛。
	const temp = await tempProfile(t)
	const file = join(temp, 'state.json')
	const boom = name => ({ [name]: () => { throw new Error(`crash-${name}`) } })
	assert.throws(() => writeFileDurableSync(file, '{"a":1}', { hooks: boom('afterTempWrite') }), /crash-afterTempWrite/)
	assert.deepEqual([existsSync(file), readdirSync(temp)], [false, []], '临时文件必须被清理')
	writeFileSync(file, '{"old":true}', { mode: 0o600 })
	assert.throws(() => writeFileDurableSync(file, '{"new":true}', { hooks: boom('afterFileSync') }), /crash-afterFileSync/)
	assert.equal(readText(file), '{"old":true}', 'rename 前崩溃必须保留旧内容')
	// rename 之后与目录 fsync 前后的崩溃都必须上抛（目录同步失败不得当成功）。
	for (const point of ['afterRename', 'beforeDirSync', 'afterDirSync']) assert.throws(() => writeFileDurableSync(file, `{"${point}":true}`, { hooks: boom(point) }), new RegExp(`crash-${point}`))
	writeFileDurableSync(file, '{"new":true}', { hooks: {} })
	assert.deepEqual([readText(file), statSync(file).mode & 0o777, readdirSync(temp).filter(name => name.endsWith('.tmp')).length], ['{"new":true}', 0o600, 0])
	// 越权目录、软链接目录一律拒绝（写域根不能被搬到别处）。
	const loose = await tempProfile(t)
	mkdirSync(stateDir(loose), { mode: 0o755 })
	chmodSync(stateDir(loose), 0o755)
	assert.throws(() => new RelayPairingStore(loose, stubNoise), /Unsafe state directory/)
	const linkedDir = await tempProfile(t)
	symlinkSync(await tempProfile(t), stateDir(linkedDir))
	assert.throws(() => new RelayPairingStore(linkedDir, stubNoise), /Unsafe state directory|not safe/)
	await assert.rejects(new RelayAccessStore(linkedDir).update(() => null, () => emptyAccessState()), /Unsafe|not safe/)
	const { dir } = await fixture(t)
	const lockPath = join(dir, 'state.lock')
	// 活进程持锁 / 记录不完整：超时报错且保留锁文件，绝不强删；持有者已退出才可接管。
	for (const record of [`${process.pid}\n`, '']) {
		writeFileSync(lockPath, record, { mode: 0o600 })
		assert.throws(() => acquireFileLockSync(lockPath, { waitMs: 50 }), FileLockTimeoutError)
		assert.equal(readText(lockPath), record)
	}
	writeFileSync(lockPath, '999999\n', { mode: 0o600 })
	acquireFileLockSync(lockPath, { waitMs: 50 })()
	assert.deepEqual([existsSync(lockPath), readdirSync(dir).some(name => name.includes('takeover'))], [false, false])
	// 配对文件是软链接：拒绝读取，避免写到别处。
	const linked = await fixture(t)
	const elsewhere = join(linked.profile, 'elsewhere.json')
	writeFileSync(elsewhere, JSON.stringify(format2State()), { mode: 0o600 })
	rmSync(linked.file)
	symlinkSync(elsewhere, linked.file)
	assert.throws(() => new RelayPairingStore(linked.profile, stubNoise), /Unsafe state file|not safe/)
	// 同一进程：异步迁移持锁时同步配对写入立即失败，不忙等也不强删锁。
	const held = await fixture(t)
	const heldLock = join(held.dir, 'state.lock')
	let waited
	await withStateLock(heldLock, async () => {
		const started = Date.now()
		assert.throws(() => new RelayPairingStore(held.profile, stubNoise).create('while-migrating'), FileLockTimeoutError)
		waited = Date.now() - started
		assert.equal(existsSync(heldLock), true, '失败的写入不得删掉别人的锁')
	}, { waitMs: 500 })
	assert.ok(waited < 200, `同步写入必须立即失败，实际等待 ${waited}ms`)
	assert.ok(new RelayPairingStore(held.profile, stubNoise).create('after-migration').id)
})
test('prepare：备份独占创建并校验 SHA-256，journal=prepared，旧文件未被改写', async t => {
	const { profile, file, bytes } = await fixture(t)
	const { access, result } = await prepared(profile)
	assert.deepEqual([result.phase, result.sourceSha256, readText(file)], ['prepared', sha256(bytes), bytes.toString('utf8')], 'prepare 不得改写配对文件')
	assert.deepEqual([readFileSync(backupFile(profile)), statSync(backupFile(profile)).mode & 0o777], [bytes, 0o600])
	const state = access.load()
	assert.match(state.migration.transactionId, /^[0-9a-f]{32}$/)
	assert.deepEqual([state.migration.sourceSha256, state.migration.phase], [sha256(bytes), 'prepared'])
	assert.deepEqual([state.devices[PAIR_ID].legacy.origin, state.devices[PAIR_ID].legacy.hostToken, state.devices[PAIR_ID].allowRelay, state.devices[PENDING_ID].allowRelay], [ORIGIN, HOST_TOKEN, true, false])
	// pending phone 的交付 origin 取父级 relay.url（真实 redeem 的 phone 没有 url）。
	assert.deepEqual([state.devices[PENDING_ID].legacy.pendingPhone.token, state.devices[PENDING_ID].legacy.pendingPhone.origin], [PHONE_TOKEN, ORIGIN])
	assert.deepEqual(state.accounts, {}, '新账户为空：绝不因 legacy 而兑换邀请')
	assert.match(state.devices[PAIR_ID].authorityId, /^[0-9a-f]{32}$/)
	// 幂等：重跑不再重复备份，也不改动旧文件；同一归档不递增 revision。
	assert.equal((await preparePairingUpgrade(profile, { accessStore: access })).reentrant, true)
	assert.deepEqual([readFileSync(backupFile(profile)), readText(file), access.load().devices[PAIR_ID].revision], [bytes, bytes.toString('utf8'), state.devices[PAIR_ID].revision])
	// 提交点：pairings.json 被原子替换为 format 3，随后补 journal=committed。
	const committed = await commitPairingUpgrade(profile, { accessStore: access })
	assert.deepEqual([committed.phase, committed.reentrant], ['committed', false])
	const saved = readJson(file)
	assert.deepEqual([saved.format, saved.identity], [3, { privateKey: KEY_A, publicKey: KEY_B }])
	const paired = saved.records.find(r => r.id === PAIR_ID)
	assert.deepEqual([paired.phoneKey, paired.label, paired.createdAt], [PHONE_KEY, 'iPhone', CREATED])
	assert.deepEqual([saved.records.find(r => r.id === PENDING_ID).secret, saved.records.every(r => !Object.hasOwn(r, 'relay'))], ['8'.repeat(64), true])
	assert.deepEqual([HOST_TOKEN, PHONE_TOKEN, PHONE_RESUME].map(secret => readText(file).includes(secret)), [false, false, false])
	const journal = access.load()
	assert.deepEqual([journal.migration.phase, journal.devices[PAIR_ID].legacy.hostToken, sha256(bytes) !== sha256(readText(file))], ['committed', HOST_TOKEN, true])
	// 迁移只碰这四个文件：不动 tokens.json/push/Maid/会话。
	assert.deepEqual(readdirSync(stateDir(profile)).sort(), ['access-v1.json', 'access-watermark-v1.json', BACKUP_FILE, 'pairings.json'])
	// 重入：已提交后重复 commit/prepare 不再改写 core；崩溃窗口「format 3 + journal=prepared」只补标记。
	const committedSha = sha256(readText(file))
	assert.equal((await commitPairingUpgrade(profile, { accessStore: access })).reentrant, true)
	assert.equal((await preparePairingUpgrade(profile, { accessStore: access })).phase, 'committed')
	assert.equal(sha256(readText(file)), committedSha)
	const stale = access.load()
	await access.update(() => access.load(), () => ({ state: { ...stale, migration: { ...stale.migration, phase: 'prepared' } } }))
	assert.equal((await commitPairingUpgrade(profile, { accessStore: access })).phase, 'committed')
	assert.deepEqual([access.load().migration.phase, readJson(file).identity.publicKey], ['committed', KEY_B])
})

test('崩溃窗口：迁移备份/提交点与 access 发布事务逐写点崩溃，都不放出未落盘的授权', async t => {
	// (1) 备份与提交点：core 不得被改写，重入后可完成。
	for (const window of ['afterTempWrite', 'afterFileSync', 'afterRename', 'beforeDirSync', 'afterDirSync']) {
		const { profile, file, bytes } = await fixture(t)
		const access = new RelayAccessStore(profile)
		const hooks = crashHooks(backupFile(profile), window)
		await assert.rejects(preparePairingUpgrade(profile, { accessStore: access, hooks }), new RegExp(`crash:${window}`))
		assert.ok(hooks.hits.includes(`${window}:${backupFile(profile)}`), `钩子必须命中备份文件的 ${window}`)
		assert.deepEqual(readFileSync(file), bytes, `prepare 崩溃(${window})不得改写 core`)
		assert.equal((await preparePairingUpgrade(profile, { accessStore: access })).phase, 'prepared')
		assert.deepEqual([access.load().migration.phase, readText(file)], ['prepared', bytes.toString('utf8')])
	}
	const committed = await fixture(t)
	const commitAccess = await upgraded(committed.profile)
	const committedSha = sha256(readFileSync(committed.file))
	for (const window of ['afterRename', 'beforeDirSync', 'afterDirSync']) {
		await commitPairingUpgrade(committed.profile, { accessStore: commitAccess, hooks: crashHooks(committed.file, window) })
		assert.equal((await commitPairingUpgrade(committed.profile, { accessStore: commitAccess })).phase, 'committed')
	}
	assert.equal(sha256(readFileSync(committed.file)), committedSha)
	const reopened = new RelayPairingStore(committed.profile, stubNoise)
	assert.deepEqual([reopened.writeFormat, readDesktopRelayState(reopened, commitAccess).relay], [3, 'ready'])
	// (2) 发布事务：候选/水位/rename 各写点崩溃后都不得放出新授权。
	const isCandidate = file => /access-v1\.json\.[0-9a-f]{32}\.candidate$/.test(file)
	const windows = [
		{ name: 'afterTempWrite', target: isCandidate, expect: 'unpublished' }, { name: 'afterFileSync', target: isCandidate, expect: 'unpublished' },
		{ name: 'publishAfterWatermark', target: accessFile, expect: 'frontRoll' },
		{ name: 'publishAfterRename', target: accessFile, expect: 'published' }, { name: 'publishAfterDirSync', target: accessFile, expect: 'published' },
	]
	for (const { name, target, expect } of windows) {
		const { profile } = await accessProfile(t)
		const before = sha256(readFileSync(accessFile(profile)))
		const hooks = crashHooks(target, name)
		const store = new RelayAccessStore(profile, { hooks })
		await assert.rejects(store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, enabled: true } } })), new RegExp(`crash:${name}`))
		assert.ok(hooks.hits.some(hit => hit.startsWith(`${name}:`)), `钩子必须命中 ${name}`)
		const watermark = readJson(watermarkFile(profile))
		if (expect === 'published') {
			// rename 已生效：提交点属于新内容，水位与之吻合。
			assert.deepEqual([watermark.commitSeq, watermark.accessSha256, store.verify().policy.enabled], [2, sha256(readFileSync(accessFile(profile))), true])
		} else if (expect === 'frontRoll') { // 水位已 durable、rename 未完成：只允许前滚与水位精确匹配的候选。
			assert.deepEqual([watermark.commitSeq, store.verify().policy.enabled, sha256(readFileSync(accessFile(profile)))], [2, true, watermark.accessSha256])
		} else { // 水位尚未提交：不得凭候选对外宣称已启用。
			assert.deepEqual([watermark.commitSeq, sha256(readFileSync(accessFile(profile))), store.verify().policy.enabled], [1, before, false])
		}
	}
})
test('硬崩：独立进程被 SIGKILL 后重开只前滚精确匹配的候选/账号 journal', async t => {
	// (1) 发布事务：水位已提交、access 尚未 rename 时硬崩。
	const publish = await tempProfile(t)
	crashProcess(publish, 'crash-writer.mjs', SCRIPT_PUBLISH)
	const watermark = readJson(watermarkFile(publish))
	assert.deepEqual([watermark.commitSeq, existsSync(accessFile(publish))], [1, false], '硬崩后 access 还没 rename')
	const store = new RelayAccessStore(publish)
	assert.deepEqual([store.verify().policy.enabled, sha256(readFileSync(accessFile(publish)))], [true, watermark.accessSha256], '只有与水位精确匹配的候选才能前滚')
	// 前滚后照常继续发布，且序号单调。
	await store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, enabled: false } } }))
	assert.deepEqual([readJson(watermarkFile(publish)).commitSeq, store.verify().policy.enabled], [2, false])
	// (2) 迁移提交：core 已写成 format 3、journal 还没写 committed。
	const { profile: migrate, bytes } = await fixture(t)
	crashProcess(migrate, 'crash-migrate.mjs', SCRIPT_MIGRATE)
	// core 已是 format 3（提交点），备份仍在且摘要吻合，重开只补 committed。
	assert.deepEqual([readJson(pairingsFile(migrate)).format, sha256(readFileSync(backupFile(migrate)))], [3, sha256(bytes)])
	const recovery = new RelayAccessStore(migrate)
	assert.equal((await commitPairingUpgrade(migrate, { accessStore: recovery })).phase, 'committed')
	assert.deepEqual([recovery.load().migration.phase, readDesktopRelayState(new RelayPairingStore(migrate, stubNoise), recovery).relay], ['committed', 'ready'])
})
test('备份与授权：坏/缺 access 只直连，源变化与换代崩溃都按归档恢复', async t => {
	// (1) access 缺失/损坏：relay 暂停、只直连，不从 format 2 备份自动复权。
	const first = await fixture(t)
	const firstAccess = await upgraded(first.profile)
	const store = new RelayPairingStore(first.profile, stubNoise)
	rmSync(accessFile(first.profile))
	assert.deepEqual(readDesktopRelayState(store, firstAccess), { format: 3, access: null, relay: 'paused', reason: 'access-missing' })
	assert.deepEqual([existsSync(watermarkFile(first.profile)), existsSync(backupFile(first.profile)), store.list().length, store.paired(PAIR_ID).phoneKey], [true, true, 2, PHONE_KEY])
	assert.deepEqual([(await preparePairingUpgrade(first.profile, { accessStore: firstAccess })).phase, (await commitPairingUpgrade(first.profile, { accessStore: firstAccess })).phase, existsSync(accessFile(first.profile))], ['none', 'none', false])
	writeFileSync(accessFile(first.profile), '{not json', { mode: 0o600 })
	assert.deepEqual(readDesktopRelayState(store, firstAccess), { format: 3, access: null, relay: 'paused', reason: 'access-corrupt' })
	assert.equal((await preparePairingUpgrade(first.profile, { accessStore: firstAccess })).phase, 'none', 'format 3 下坏 access 不猜着覆盖')
	await rejectsCode(firstAccess.resetAccess(emptyAccessState()), 'ACCESS_ARGUMENT_INVALID')
	assert.deepEqual([(await firstAccess.resetAccess(emptyAccessState(), { reason: 'access-corrupt-recovery' })).format, firstAccess.load().migration], [1, null])
	// (2) 源在 prepare 之后变化、备份换代中途崩溃：按归档恢复，不永久拒绝。
	const second = await fixture(t)
	const access = new RelayAccessStore(second.profile)
	const upgrade = options => preparePairingUpgrade(second.profile, { accessStore: access, ...options })
	await upgrade()
	const added = new RelayPairingStore(second.profile, stubNoise).create('added-after-prepare')
	await rejectsCode(commitPairingUpgrade(second.profile, { accessStore: access }), 'ACCESS_MIGRATION_NOT_PREPARED')
	// 换代中途崩溃：归档也没了，旧 journal 无法证明归属 → 明确拒绝，不猜。
	rmSync(backupFile(second.profile))
	await rejectsCode(upgrade(), 'ACCESS_BACKUP_MISMATCH')
	writeFileSync(at(second.profile, `pairings.format2.backup-${sha256(second.bytes).slice(0, 12)}.json`), second.bytes, { mode: 0o600 })
	const reprepared = await upgrade()
	assert.deepEqual([reprepared.phase, reprepared.reentrant], ['prepared', false])
	assert.ok(readdirSync(second.dir).some(name => /^pairings\.format2\.backup-[0-9a-f]{12}\.json$/.test(name)))
	assert.equal((await commitPairingUpgrade(second.profile, { accessStore: access })).phase, 'committed')
	assert.deepEqual([readJson(pairingsFile(second.profile)).records.some(record => record.id === added.id), lstatSync(backupFile(second.profile)).mode & 0o777, readJson(backupFile(second.profile)).format], [true, 0o600, 2])
})
test('旧 format 2 分支：坏 core 拒绝且不备份，坏/异源 relay 分支只隔离，pending 凭据按 phoneKey 交付', async t => {
	// (1) 坏 core 拒绝且不备份；坏 relay 分支只隔离该记录。
	for (const broken of ['{"format":2,"identity":{"privateKey":"short"},"records":[]}', 'not json']) {
		const { profile } = await fixture(t)
		writeFileSync(pairingsFile(profile), broken, { mode: 0o600 })
		await assert.rejects(preparePairingUpgrade(profile, { accessStore: new RelayAccessStore(profile) }), error => ['PAIRING_INVALID', 'PAIRING_UNSAFE'].includes(error.code) || error.message.includes('Invalid'))
		assert.deepEqual([readText(pairingsFile(profile)), existsSync(backupFile(profile))], [broken, false])
	}
	const state = format2State()
	state.records[1].relay = { url: 'http://evil.example', expiresAt: 1, host: { token: 'x', resume: 'y' } }
	const { profile, file } = await fixture(t, state)
	const { access, result } = await prepared(profile)
	assert.deepEqual(result.issues.map(issue => [issue.pairId, issue.reason]), [[PENDING_ID, 'relay-branch-invalid']])
	assert.deepEqual([access.load().devices[PENDING_ID].allowRelay, access.load().devices[PENDING_ID].legacy], [false, undefined])
	assert.equal((await commitPairingUpgrade(profile, { accessStore: access })).phase, 'committed')
	assert.deepEqual([readJson(file).identity.publicKey, readJson(file).records.find(record => record.id === PENDING_ID).secret], [KEY_B, '8'.repeat(64)])
	// phone.url 存在时必须与父级 relay.url 同源：异源隔离，同源仍可归档且交付 origin 取父级。
	for (const [phoneUrl, issues, origin] of [['wss://other.example', [[PAIR_ID, 'relay-branch-invalid']], undefined], ['wss://astropath.work', [], ORIGIN]]) {
		const variant = format2State()
		variant.records[0].relay = { ...relayBranch(), phone: { url: phoneUrl, token: PHONE_TOKEN, resume: PHONE_RESUME } }
		const { profile: variantProfile } = await fixture(t, variant)
		const variantAccess = await prepared(variantProfile)
		assert.deepEqual(variantAccess.result.issues.map(issue => [issue.pairId, issue.reason]), issues)
		assert.equal(variantAccess.access.load().devices[PAIR_ID].legacy?.origin, origin)
	}

	// (2) 迁移前的 pending phone 只在对应 phoneKey 已持久绑定时可交付。
	const pending = await fixture(t)
	const pendingAccess = await upgraded(pending.profile)
	const claimed = new RelayPairingStore(pending.profile, stubNoise).claim({ id: PENDING_ID, secret: '8'.repeat(64) }, '7'.repeat(64))
	assert.equal(claimed.phoneRelay, undefined, '领取后配对记录不再下发 phone 材料')
	const pendingState = pendingAccess.load()
	const claimedRecord = { id: PENDING_ID, phoneKey: '7'.repeat(64) }
	// access 尚未同步该 phoneKey：不得交付（必须等 D2 把归属持久绑定）。
	assert.equal(readLegacyPendingPhone(pendingState, claimedRecord), null)
	const bound = { ...pendingState, devices: { ...pendingState.devices, [PENDING_ID]: { ...pendingState.devices[PENDING_ID], phoneKey: '7'.repeat(64) } } }
	assert.deepEqual(readLegacyPendingPhone(bound, claimedRecord), { url: 'wss://astropath.work', token: PHONE_TOKEN, resume: PHONE_RESUME })
	// 未领取 / 过期 / 归属不符一律 null。
	const other = { ...bound, devices: { ...bound.devices, [PENDING_ID]: { ...bound.devices[PENDING_ID], phoneKey: '6'.repeat(64) } } }
	assert.deepEqual([
		readLegacyPendingPhone(bound, { id: PENDING_ID }), readLegacyPendingPhone(bound, claimedRecord, Date.now() + 10_000_000),
		readLegacyPendingPhone(bound, { id: PAIR_ID, phoneKey: PHONE_KEY }), readLegacyPendingPhone(other, claimedRecord),
	], [null, null, null, null])
})
