// #9 D1 定向测试（设计 3.1/3.2）：format 2 旧行为、format 3 白名单、逐写点崩溃、防回退水位、
// 晚到操作、pending 交付门禁、no-follow、目录 fsync、SIGKILL 重开。只用临时目录。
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
const rejectsCode = (promise, code) => assert.rejects(promise, isCode(code)), throwsCode = (fn, code) => assert.throws(fn, isCode(code))
/** macOS tmpdir 含 /var → /private/var 软链接；存储层锚定真实路径。 */
async function tempProfile(t) {
	const dir = realpathSync(await mkdtemp(join(tmpdir(), 'narwal-state-migration-')))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}
// 真实 redeem 只下发 {token,resume}，phone 分支没有 url。
const relayBranch = (expiresAt = Date.now() + 3_600_000) => ({ url: 'wss://astropath.work', expiresAt,
	host: { token: HOST_TOKEN, resume: HOST_RESUME }, phone: { token: PHONE_TOKEN, resume: PHONE_RESUME } })
const format2State = () => ({
	format: 2, identity: { privateKey: KEY_A, publicKey: KEY_B },
	records: [{ id: PAIR_ID, label: 'iPhone', createdAt: CREATED, phoneKey: PHONE_KEY, relay: relayBranch() },
		{ id: PENDING_ID, label: 'iPad', createdAt: CREATED, expiresAt: Date.now() + 600_000, secret: '8'.repeat(64), relay: relayBranch(Date.now() + 600_000) }, ],
})
const device = (overrides = {}) => ({ phoneKey: PHONE_KEY, allowRelay: true, authorityId: newAuthorityId(), revision: 1, ...overrides })

/** 按「目标文件 + 写点」注入崩溃：只有命中时抛错，其它写点正常完成并记账。 */
function crashHooks(target, point, hits = []) {
	const matches = typeof target === 'function' ? target : file => file === target
	const fire = (file, name) => {
		hits.push(`${name}:${file}`)
		if (matches(file) && name === point) throw new Error(`crash:${name}`)
	}
	const points = ['afterTempWrite', 'afterFileSync', 'afterRename', 'beforeDirSync', 'afterDirSync', 'publishAfterWatermark', 'publishAfterRename', 'publishAfterDirSync']
	return { hits, ...Object.fromEntries(points.map(name => [name, fire])) }
}

const prepared = async profile => {
	const access = new RelayAccessStore(profile)
	return { access, result: await preparePairingUpgrade(profile, { accessStore: access }) }
}

/** 带 known targetOrigin 的 access store。 */
async function accessProfile(t, devices) {
	const profile = await tempProfile(t)
	const store = new RelayAccessStore(profile)
	await store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, targetOrigin: ORIGIN }, ...(devices ? { devices } : {}) } }))
	return { profile, store }
}

/** 写出合法 format 2 夹具（0700/0600）。 */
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
/** 独立进程真 SIGKILL（不是异常+finally）。 */
function crashProcess(profile, name, body) {
	writeFileSync(join(profile, name), `const M = ${JSON.stringify({ repoRoot, profile })}\nconst load = p => import(M.repoRoot + p)\n${body}\n`)
	assert.equal(spawnSync(process.execPath, [join(profile, name)], { encoding: 'utf8' }).signal, 'SIGKILL', `子进程必须真的被杀掉：${name}`)
}

test('配对存储：迁移默认关闭时 format 2 逐字不变，format 3 只写白名单且拒绝旧 writer 覆回', async t => {
	const { profile, file, bytes } = await fixture(t)
	const store = new RelayPairingStore(profile, stubNoise)
	assert.equal(store.writeFormat, 2)
	const paired = store.paired(PAIR_ID)
	assert.deepEqual([paired.relay.url, paired.relay.host, store.pending(PENDING_ID).secret], ['wss://astropath.work', { token: HOST_TOKEN, resume: HOST_RESUME }, '8'.repeat(64)])
	assert.deepEqual(readFileSync(file), bytes, '只读打开不得产生迁移或额外写入')
	const created = store.create('new phone')
	assert.deepEqual([created.relay, readJson(file).format], [undefined, 2])
	const claimed = store.claim(created, '7'.repeat(64))
	assert.deepEqual([claimed.record.phoneKey, claimed.record.relay], ['7'.repeat(64), undefined])
	assert.equal(store.relabel(created.id, 'renamed').label, 'renamed')
	store.revoke(created.id)
	assert.equal(store.paired(created.id), undefined)
	const { RelayV2 } = await import('../relay-v2.js')
	const calls = []
	class FakeWs {
		constructor(url, options) { calls.push({ url: String(url), headers: options?.headers }) }
		on() {} once() {} terminate() {}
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
	const switched = await fixture(t)
	const stale = new RelayPairingStore(switched.profile, stubNoise)
	const access = await upgraded(switched.profile)
	const format3 = new RelayPairingStore(switched.profile, stubNoise)
	assert.deepEqual([format3.writeFormat, format3.create('format3', relayBranch()).relay], [3, undefined])
	const saved = readJson(format3.file)
	assert.deepEqual([Object.keys(saved).sort(), Object.keys(saved.identity).sort()], [['format', 'identity', 'records'], ['privateKey', 'publicKey']])
	const allowed = ['id', 'label', 'createdAt', 'expiresAt', 'secret', 'phoneKey'], text = readText(format3.file)
	assert.deepEqual([saved.records.flatMap(record => Object.keys(record).filter(key => !allowed.includes(key))), [HOST_TOKEN, HOST_RESUME, PHONE_TOKEN, PHONE_RESUME].filter(secret => text.includes(secret))], [[], []])
	assert.equal(new RelayPairingStore(switched.profile, stubNoise).paired(PAIR_ID).phoneKey, PHONE_KEY)
	assert.equal(stale.writeFormat, 2)
	throwsCode(() => stale.create('stale-writer'), 'PAIRING_WRITER_STALE')
	const after = readJson(format3.file)
	assert.deepEqual([after.format, after.records.some(record => record.label === 'stale-writer'), readDesktopRelayState(format3, access).relay], [3, false, 'ready'])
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
	assert.deepEqual([watermark.commitSeq, watermark.accessSha256, store.verify().format, emptyWatermark()], [1, sha256(readFileSync(accessFile(profile))), 1,
		{ format: 1, commitSeq: 0, transactionId: null, accessSha256: null, bindings: {} }])
	const bogus = { ...emptyAccessState(), devices: { [PAIR_ID]: { ...device(), route: { origin: ORIGIN, routeId: PAIR_ID, routeEpoch: 1, phoneToken: PHONE_TOKEN, phase: 'bogus' } } } }
	const badPolicy = { ...emptyAccessState(), policy: { enabled: true, defaultAllowRelay: false, targetOrigin: 'https://a.example/path' } }
	for (const [bad, pattern] of [[{ ...emptyAccessState(), extra: true }, /unknown field/], [bogus, /not allowed/], [badPolicy, /bare origin|canonical/]]) assert.throws(() => validateAccessState(bad), pattern)
	assert.deepEqual([canonicalOrigin('wss://astropath.work'), ACCESS_STATES.includes('legacy-ready')], [ORIGIN, true])
	assert.throws(() => canonicalOrigin('http://example.com'), /HTTPS/)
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
	const current = read()
	const replace = next => liveStore.update(() => liveStore.load(), state => ({ state: { ...state, devices: { [PAIR_ID]: next } } }))
	assert.deepEqual([/^[0-9a-f]{32}$/.test(current.authorityId), readJson(watermarkFile(live)).bindings[PAIR_ID].authorityId === current.authorityId], [true, true])
	await rejectsCode(replace({ ...current, revision: 1 }), 'ACCESS_REVISION_CONFLICT')
	await rejectsCode(replace({ ...current, authorityId: newAuthorityId() }), 'ACCESS_AUTHORITY_CONFLICT')
	assert.equal(read().authorityId, current.authorityId)
	writeFileSync(accessFile(profile), JSON.stringify({ ...saved, policy: { enabled: true, defaultAllowRelay: true, targetOrigin: ORIGIN } }), { mode: 0o600 })
	throwsCode(() => store.verify(), 'ACCESS_RESET_REQUIRED')
	await rejectsCode(store.update(() => store.load(), state => ({ state: { ...state } })), 'ACCESS_RESET_REQUIRED')
	rmSync(watermarkFile(profile))
	throwsCode(() => store.verify(), 'ACCESS_RESET_REQUIRED')
	await rejectsCode(store.resetAccess(emptyAccessState()), 'ACCESS_ARGUMENT_INVALID')
	assert.equal((await store.resetAccess(emptyAccessState(), { reason: 'access-corrupt-recovery' })).format, 1)
	assert.equal(store.verify().format, 1)
})
const epochs = op => ({ expectedAccountEpoch: op.expectedAccountEpoch, expectedDesktopEpoch: op.expectedDesktopEpoch,
	expectedRouteEpoch: op.expectedRouteEpoch, expectedEpoch: op.expectedEpoch })
test('待办操作：主体/请求哈希/幂等回执，晚到提交不得覆盖新授权，拒绝跨 origin 串单', async t => {
	const { store: plain } = await accessProfile(t)
	const redeem = (extra = {}) => ({ kind: 'redeem', opOrigin: ORIGIN, expectedEpoch: 0, ...extra })
	const badOps = [[redeem({ opOrigin: 'https://evil.example', candidates: { accountToken: HOST_TOKEN } }), 'ACCESS_ORIGIN_UNKNOWN'],
		[redeem({ candidates: { accountToken: HOST_TOKEN, invite: KEY_A } }), 'ACCESS_INVALID'],
		[{ kind: 'nope', opOrigin: ORIGIN, expectedEpoch: 0 }, 'ACCESS_INVALID'], [redeem({ candidates: {} }), 'ACCESS_INVALID']]
	for (const [operation, code] of badOps) await rejectsCode(plain.prepareOperation(operation), code)
	const { pendingOps } = await plain.prepareOperation({ kind: 'redeem', opOrigin: ORIGIN, expectedEpoch: 0, subject: { ownerId: 'owner_1' }, candidates: { accountToken: HOST_TOKEN, desktopToken: HOST_RESUME } })
	assert.deepEqual([/^[0-9a-f]{64}$/.test(pendingOps[0].requestHash), (await plain.prepareOperation(pendingOps[0])).pendingOps.length], [true, 1], '同一 operation 重复准备幂等')
	const account = { origin: ORIGIN, ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: HOST_TOKEN, desktopToken: HOST_RESUME, accountEpoch: 1, desktopEpoch: 1 }
	const committed = await plain.commitOperation(pendingOps[0].operationId, { account, requestHash: pendingOps[0].requestHash, ...epochs(pendingOps[0]) })
	assert.deepEqual([committed.pendingOps.length, committed.accounts[ORIGIN].ownerId, committed.receipts[0].operationId], [0, 'owner_1', pendingOps[0].operationId])
	assert.equal((await plain.commitOperation(pendingOps[0].operationId, { account, requestHash: pendingOps[0].requestHash, ...epochs(pendingOps[0]) })).accounts[ORIGIN].ownerId, 'owner_1')
	await rejectsCode(plain.commitOperation(pendingOps[0].operationId, { requestHash: 'b'.repeat(64) }), 'ACCESS_OPERATION_CONFLICT')
	await rejectsCode(plain.commitOperation('3'.repeat(32), { requestHash: 'c'.repeat(64) }), 'ACCESS_OPERATION_UNKNOWN')
	const { store } = await accessProfile(t, { [PAIR_ID]: device() })
	const expectedRevision = store.load().devices[PAIR_ID].revision
	const route = { origin: ORIGIN, routeId: PAIR_ID, routeEpoch: 1, phoneToken: PHONE_TOKEN, phase: 'ready' }
	const prepare = extra => store.prepareOperation({ kind: 'route-create', opOrigin: ORIGIN, expectedEpoch: 0, routeId: PAIR_ID,
		subject: { pairId: PAIR_ID, phoneKey: PHONE_KEY }, candidates: { phoneToken: PHONE_TOKEN, resume: PHONE_RESUME }, expectedRevision, ...extra })
	const first = (await prepare()).pendingOps[0], hash = first.requestHash
	await rejectsCode(store.commitOperation(first.operationId, { device: PAIR_ID, route }), 'ACCESS_ARGUMENT_INVALID')
	const badBindings = [[{ device: PAIR_ID, route, hash: 'b'.repeat(64), ...epochs(first) }, 'ACCESS_OPERATION_CONFLICT'],
		[{ device: PAIR_ID, route: { ...route, origin: 'https://other.example' }, hash, ...epochs(first) }, 'ACCESS_ORIGIN_MISMATCH'],
		[{ device: PAIR_ID, route: { ...route, routeId: '3'.repeat(32) }, hash, ...epochs(first) }, 'ACCESS_OPERATION_CONFLICT'],
		// 路由代际要与准备时一致：晚到的旧代结果不得写出。
		[{ device: PAIR_ID, route: { ...route, routeEpoch: 5 }, hash, ...epochs(first) }, 'ACCESS_EPOCH_CONFLICT']]
	for (const [binding, code] of badBindings) await rejectsCode(store.commitOperation(first.operationId, binding), code)
	const wrongPhone = (await prepare({ subject: { pairId: PAIR_ID, phoneKey: '7'.repeat(64) } })).pendingOps.at(-1)
	await rejectsCode(store.commitOperation(wrongPhone.operationId, { device: PAIR_ID, route, hash: wrongPhone.requestHash, ...epochs(wrongPhone) }), 'ACCESS_SUBJECT_MISMATCH')
	const decision = { kind: 'keep_legacy', sourceRef: 'format2:test' }
	const migrating = (await prepare({ routeDecision: decision })).pendingOps.at(-1)
	await rejectsCode(store.commitOperation(migrating.operationId, { device: PAIR_ID, route, hash: migrating.requestHash, ...epochs(migrating) }), 'ACCESS_ARGUMENT_INVALID')
	await rejectsCode(store.commitOperation(migrating.operationId, { device: PAIR_ID, route, hash: migrating.requestHash, decision: { ...decision, kind: 'keep_current' }, ...epochs(migrating) }), 'ACCESS_OPERATION_CONFLICT')
	await store.update(() => store.load(), current => ({ state: { ...current, devices: { [PAIR_ID]: { ...current.devices[PAIR_ID], allowRelay: false } } } }))
	await rejectsCode(store.commitOperation(first.operationId, { device: PAIR_ID, route, hash, ...epochs(first) }), 'ACCESS_REVISION_CONFLICT')
	assert.deepEqual([store.load().devices[PAIR_ID].allowRelay, store.load().devices[PAIR_ID].route], [false, undefined])
	const later = (await prepare({ expectedRevision: undefined })).pendingOps.at(-1)
	const routed = await store.commitOperation(later.operationId, { device: PAIR_ID, route, hash: later.requestHash, ...epochs(later) })
	assert.deepEqual([routed.devices[PAIR_ID].allowRelay, routed.devices[PAIR_ID].route], [false, { ...route, resume: PHONE_RESUME }])
	const again = await plain.prepareOperation({ ...pendingOps[0] })
	assert.deepEqual([again.pendingOps.length, again.receipts[0].operationId], [0, pendingOps[0].operationId])
	await rejectsCode(plain.prepareOperation({ ...pendingOps[0], routeId: '4'.repeat(32) }), 'ACCESS_OPERATION_CONFLICT')
})

test('路由提交：请求 expectedEpoch 须等于 prepare 记录值并与当前代际一致', async t => {
	const { store } = await accessProfile(t, { [PAIR_ID]: device() })
	const expectedRevision = store.load().devices[PAIR_ID].revision
	const route = { origin: ORIGIN, routeId: PAIR_ID, routeEpoch: 1, phoneToken: PHONE_TOKEN, phase: 'ready' }
	const prepare = (expectedEpoch = 0, extra = {}) => store.prepareOperation({ kind: 'route-create', opOrigin: ORIGIN, expectedEpoch, routeId: PAIR_ID,
		subject: { pairId: PAIR_ID, phoneKey: PHONE_KEY }, candidates: { phoneToken: PHONE_TOKEN, resume: PHONE_RESUME }, expectedRevision, ...extra })
	const created = (await prepare()).pendingOps.at(-1)
	assert.equal(created.expectedRouteEpoch, created.expectedEpoch, '请求 expectedEpoch 必须原样记成路由代际')
	const mismatch = (await prepare(4)).pendingOps.at(-1)
	assert.equal(mismatch.expectedRouteEpoch, 4, '记录值来自请求而不是本地现况')
	await rejectsCode(store.commitOperation(mismatch.operationId, { device: PAIR_ID, route: { ...route, routeEpoch: 5 }, hash: mismatch.requestHash, ...epochs(mismatch) }), 'ACCESS_EPOCH_CONFLICT')
	// 提交复述的请求 epoch 与 prepare 记录不一致：冲突，且不落回执、不消费待办。
	await rejectsCode(store.commitOperation(created.operationId, { device: PAIR_ID, route, hash: created.requestHash, ...epochs(created), expectedEpoch: 1 }), 'ACCESS_EPOCH_CONFLICT')
	// 旧写入方留下的分叉记录（路由代际被本地现况顶替）同样按冲突拒绝，不得照单全收。
	const legacyId = '5'.repeat(32)
	await store.update(() => store.load(), current => ({ state: { ...current, pendingOps: [...current.pendingOps,
		{ ...created, operationId: legacyId, expectedRouteEpoch: 3 }] } }))
	await rejectsCode(store.commitOperation(legacyId, { device: PAIR_ID, route: { ...route, routeEpoch: 4 }, hash: created.requestHash,
		...epochs({ ...created, expectedRouteEpoch: 3 }) }), 'ACCESS_EPOCH_CONFLICT')
	assert.equal(store.load().receipts.length, 0)
	await store.update(() => store.load(), current => ({ state: { ...current, devices: { [PAIR_ID]: { ...current.devices[PAIR_ID], route: { ...route, routeEpoch: 2 } } } } }))
	const stale = (await prepare()).pendingOps.at(-1)
	const pendingBefore = store.load().pendingOps.length
	assert.equal(stale.expectedRouteEpoch, 0, '不得用本地现况顶替请求 epoch')
	await rejectsCode(store.commitOperation(stale.operationId, { device: PAIR_ID, route: { ...route, routeEpoch: 3 }, hash: stale.requestHash, ...epochs(stale) }), 'ACCESS_EPOCH_CONFLICT')
	assert.deepEqual([store.load().pendingOps.length, store.load().receipts.length], [pendingBefore, 0], '被拒的提交不得写回执也不得消费待办')
	assert.deepEqual([store.load().receipts.length, store.load().devices[PAIR_ID].route.routeEpoch], [0, 2])
})

test('轮换：缺 account 绑定即参数错误不落回执，双代际都 CAS，无旧账户不得新造授权', async t => {
	const account = { origin: ORIGIN, ownerId: 'owner_1', relayDesktopId: 'desk_1', accountToken: HOST_TOKEN, desktopToken: HOST_RESUME, accountEpoch: 1, desktopEpoch: 1 }
	const { store } = await accessProfile(t)
	const redeem = (await store.prepareOperation({ kind: 'redeem', opOrigin: ORIGIN, expectedEpoch: 0, subject: { ownerId: 'owner_1' }, candidates: { accountToken: HOST_TOKEN, desktopToken: HOST_RESUME } })).pendingOps.at(-1)
	await store.commitOperation(redeem.operationId, { account, requestHash: redeem.requestHash, ...epochs(redeem) })
	const op = async (kind, candidates) => (await store.prepareOperation({ kind, opOrigin: ORIGIN, expectedEpoch: 1, subject: { ownerId: 'owner_1' }, candidates })).pendingOps.at(-1)
	const desktop = await op('rotate-desktop', { desktopToken: PHONE_TOKEN })
	await rejectsCode(store.commitOperation(desktop.operationId, { requestHash: desktop.requestHash, ...epochs(desktop) }), 'ACCESS_ARGUMENT_INVALID')
	assert.deepEqual([store.load().pendingOps.length, store.load().receipts.length], [1, 1], '缺绑定不得落回执，也不得消费待办')
	await rejectsCode(store.commitOperation(desktop.operationId, { account, requestHash: desktop.requestHash, ...epochs(desktop) }), 'ACCESS_EPOCH_CONFLICT')
	const rotated = await store.commitOperation(desktop.operationId, { account: { ...account, desktopToken: PHONE_TOKEN, desktopEpoch: 2 }, requestHash: desktop.requestHash, ...epochs(desktop) })
	assert.deepEqual([rotated.accounts[ORIGIN].desktopEpoch, rotated.receipts[0].account.ownerId], [2, 'owner_1'])
	const acct = await op('rotate-account', { accountToken: KEY_A })
	await store.update(() => store.load(), current => ({ state: { ...current, accounts: { [ORIGIN]: { ...current.accounts[ORIGIN], accountEpoch: 2 } } } }))
	await rejectsCode(store.commitOperation(acct.operationId, { account: { ...account, accountToken: KEY_A, accountEpoch: 3 }, requestHash: acct.requestHash, ...epochs(acct) }), 'ACCESS_EPOCH_CONFLICT')
	assert.equal(store.load().accounts[ORIGIN].accountEpoch, 2)
	const { store: fresh } = await accessProfile(t)
	const orphan = (await fresh.prepareOperation({ kind: 'rotate-desktop', opOrigin: ORIGIN, expectedEpoch: 0, subject: { ownerId: 'owner_1' }, candidates: { desktopToken: PHONE_TOKEN } })).pendingOps.at(-1)
	await rejectsCode(fresh.commitOperation(orphan.operationId, { account: { ...account, desktopEpoch: 2 }, requestHash: orphan.requestHash, ...epochs(orphan) }), 'ACCESS_EPOCH_CONFLICT')
	assert.deepEqual([fresh.load().accounts[ORIGIN], fresh.load().receipts.length], [undefined, 0], '无旧账户不得靠轮换新造授权')
})

test('落盘边界：逐写点崩溃不丢内容，软链接/越权路径被拒，锁超时不强删', async t => {
	const temp = await tempProfile(t)
	const file = join(temp, 'state.json')
	const boom = name => ({ [name]: () => { throw new Error(`crash-${name}`) } })
	assert.throws(() => writeFileDurableSync(file, '{"a":1}', { hooks: boom('afterTempWrite') }), /crash-afterTempWrite/)
	assert.deepEqual([existsSync(file), readdirSync(temp)], [false, []], '临时文件必须被清理')
	writeFileSync(file, '{"old":true}', { mode: 0o600 })
	assert.throws(() => writeFileDurableSync(file, '{"new":true}', { hooks: boom('afterFileSync') }), /crash-afterFileSync/)
	assert.equal(readText(file), '{"old":true}', 'rename 前崩溃必须保留旧内容')
	for (const point of ['afterRename', 'beforeDirSync', 'afterDirSync']) assert.throws(() => writeFileDurableSync(file, `{"${point}":true}`, { hooks: boom(point) }), new RegExp(`crash-${point}`))
	writeFileDurableSync(file, '{"new":true}', { hooks: {} })
	assert.deepEqual([readText(file), statSync(file).mode & 0o777, readdirSync(temp).filter(name => name.endsWith('.tmp')).length], ['{"new":true}', 0o600, 0])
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
	for (const record of [`${process.pid}\n`, '']) {
		writeFileSync(lockPath, record, { mode: 0o600 })
		assert.throws(() => acquireFileLockSync(lockPath, { waitMs: 50 }), FileLockTimeoutError)
		assert.equal(readText(lockPath), record)
	}
	writeFileSync(lockPath, '999999\n', { mode: 0o600 })
	acquireFileLockSync(lockPath, { waitMs: 50 })()
	assert.deepEqual([existsSync(lockPath), readdirSync(dir).some(name => name.includes('takeover'))], [false, false])
	const linked = await fixture(t)
	const elsewhere = join(linked.profile, 'elsewhere.json')
	writeFileSync(elsewhere, JSON.stringify(format2State()), { mode: 0o600 })
	rmSync(linked.file)
	symlinkSync(elsewhere, linked.file)
	assert.throws(() => new RelayPairingStore(linked.profile, stubNoise), /Unsafe state file|not safe/)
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
	assert.deepEqual([/^[0-9a-f]{32}$/.test(state.migration.transactionId), state.migration.sourceSha256, state.migration.phase], [true, sha256(bytes), 'prepared'])
	assert.deepEqual([state.devices[PAIR_ID].legacy.origin, state.devices[PAIR_ID].legacy.hostToken, state.devices[PAIR_ID].allowRelay, state.devices[PENDING_ID].allowRelay], [ORIGIN, HOST_TOKEN, true, false])
	assert.deepEqual([state.devices[PENDING_ID].legacy.pendingPhone.token, state.devices[PENDING_ID].legacy.pendingPhone.origin], [PHONE_TOKEN, ORIGIN])
	assert.deepEqual([state.accounts, /^[0-9a-f]{32}$/.test(state.devices[PAIR_ID].authorityId)], [{}, true], '新账户为空：绝不因 legacy 而兑换邀请')
	assert.equal((await preparePairingUpgrade(profile, { accessStore: access })).reentrant, true)
	assert.deepEqual([readFileSync(backupFile(profile)), readText(file), access.load().devices[PAIR_ID].revision], [bytes, bytes.toString('utf8'), state.devices[PAIR_ID].revision])
	const committed = await commitPairingUpgrade(profile, { accessStore: access })
	assert.deepEqual([committed.phase, committed.reentrant], ['committed', false])
	const saved = readJson(file), paired = saved.records.find(r => r.id === PAIR_ID)
	assert.deepEqual([saved.format, saved.identity, paired.phoneKey, paired.label, paired.createdAt], [3, { privateKey: KEY_A, publicKey: KEY_B }, PHONE_KEY, 'iPhone', CREATED])
	assert.deepEqual([saved.records.find(r => r.id === PENDING_ID).secret, saved.records.every(r => !Object.hasOwn(r, 'relay'))], ['8'.repeat(64), true])
	assert.deepEqual([HOST_TOKEN, PHONE_TOKEN, PHONE_RESUME].map(secret => readText(file).includes(secret)), [false, false, false])
	const journal = access.load()
	assert.deepEqual([journal.migration.phase, journal.devices[PAIR_ID].legacy.hostToken, sha256(bytes) !== sha256(readText(file))], ['committed', HOST_TOKEN, true])
	assert.deepEqual(readdirSync(stateDir(profile)).sort(), ['access-v1.json', 'access-watermark-v1.json', BACKUP_FILE, 'pairings.json'])
	const committedSha = sha256(readText(file))
	assert.deepEqual([(await commitPairingUpgrade(profile, { accessStore: access })).reentrant,
		(await preparePairingUpgrade(profile, { accessStore: access })).phase, sha256(readText(file))], [true, 'committed', committedSha])
	// 崩溃窗口「format 3 + journal=prepared」只补标记，不重写 core。
	const stale = access.load()
	await access.update(() => access.load(), () => ({ state: { ...stale, migration: { ...stale.migration, phase: 'prepared' } } }))
	assert.equal((await commitPairingUpgrade(profile, { accessStore: access })).phase, 'committed')
	assert.deepEqual([access.load().migration.phase, readJson(file).identity.publicKey], ['committed', KEY_B])
})

test('崩溃窗口：迁移备份/提交点与 access 发布事务逐写点崩溃，都不放出未落盘的授权', async t => {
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
	// 提交点必须在**升级前**注入钩子：journal 已 committed 时 commit 直接短路、钩子永不命中，
	// 旧测试因此假通过。这里逐个窗口断言确实命中且不会出现「format 2 core + committed journal」。
	for (const window of ['afterRename', 'beforeDirSync', 'afterDirSync']) {
		const pending = await fixture(t)
		const { access: pendingAccess } = await prepared(pending.profile)
		const hooks = crashHooks(pending.file, window)
		await assert.rejects(commitPairingUpgrade(pending.profile, { accessStore: pendingAccess, hooks }), new RegExp(`crash:${window}`))
		assert.ok(hooks.hits.includes(`${window}:${pending.file}`), `删除点必须命中 core 的 ${window}（不得跳过书写）`)
		const journal = pendingAccess.load().migration
		assert.ok(!(journal.phase === 'committed' && readJson(pending.file).format === 2), `${window} 崩溃后不得宣称已提交`)
		const done = await commitPairingUpgrade(pending.profile, { accessStore: pendingAccess })
		assert.deepEqual([readJson(pending.file).format, done.phase], [3, 'committed'], `${window} 之后重入必须可完成`)
	}
	const finished = await fixture(t)
	const finishedAccess = await upgraded(finished.profile)
	const reopened = new RelayPairingStore(finished.profile, stubNoise)
	assert.deepEqual([reopened.writeFormat, readDesktopRelayState(reopened, finishedAccess).relay], [3, 'ready'])
		const isCandidate = file => /access-v1\.json\.[0-9a-f]{32}\.candidate$/.test(file)
	const windows = [{ name: 'afterTempWrite', target: isCandidate, expect: 'unpublished' }, { name: 'afterFileSync', target: isCandidate, expect: 'unpublished' },
		{ name: 'publishAfterWatermark', target: accessFile, expect: 'frontRoll' }, { name: 'publishAfterRename', target: accessFile, expect: 'published' },
		{ name: 'publishAfterDirSync', target: accessFile, expect: 'published' }]
	for (const { name, target, expect } of windows) {
		const { profile } = await accessProfile(t)
		const before = sha256(readFileSync(accessFile(profile)))
		const hooks = crashHooks(target, name)
		const store = new RelayAccessStore(profile, { hooks })
		await assert.rejects(store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, enabled: true } } })), new RegExp(`crash:${name}`))
		assert.ok(hooks.hits.some(hit => hit.startsWith(`${name}:`)), `钩子必须命中 ${name}`)
		const watermark = readJson(watermarkFile(profile))
		if (expect === 'published') { // rename 已生效：提交点属于新内容，水位与之吻合。
			assert.deepEqual([watermark.commitSeq, watermark.accessSha256, store.verify().policy.enabled], [2, sha256(readFileSync(accessFile(profile))), true])
		} else if (expect === 'frontRoll') { // 水位已 durable、rename 未完成：verify 只读不得 rename，只有 repair() 持锁前滚。
			assert.deepEqual([sha256(readFileSync(accessFile(profile))), store.verify().policy.enabled], [before, true], 'verify 不得在锁外前滚')
			await store.repair()
			assert.deepEqual([watermark.commitSeq, store.verify().policy.enabled, sha256(readFileSync(accessFile(profile)))], [2, true, watermark.accessSha256])
		} else { // 水位尚未提交：不得凭候选对外宣称已启用。
			assert.deepEqual([watermark.commitSeq, sha256(readFileSync(accessFile(profile))), store.verify().policy.enabled], [1, before, false])
		}
	}
})
test('硬崩：独立进程被 SIGKILL 后重开只前滚精确匹配的候选/账号 journal', async t => {
	const publish = await tempProfile(t)
	crashProcess(publish, 'crash-writer.mjs', SCRIPT_PUBLISH)
	const watermark = readJson(watermarkFile(publish))
	assert.deepEqual([watermark.commitSeq, existsSync(accessFile(publish))], [1, false], '硬崩后 access 还没 rename')
	const store = new RelayAccessStore(publish)
	assert.deepEqual([store.verify().policy.enabled, existsSync(accessFile(publish))], [true, false], 'verify 不得在锁外前滚候选')
	assert.deepEqual([(await store.repair()).policy.enabled, sha256(readFileSync(accessFile(publish)))], [true, watermark.accessSha256], '只有与水位精确匹配的候选才能前滚')
	await store.update(() => store.load(), current => ({ state: { ...current, policy: { ...current.policy, enabled: false } } }))
	assert.deepEqual([readJson(watermarkFile(publish)).commitSeq, store.verify().policy.enabled], [2, false])
	const { profile: migrate, bytes } = await fixture(t)
	crashProcess(migrate, 'crash-migrate.mjs', SCRIPT_MIGRATE)
	assert.deepEqual([readJson(pairingsFile(migrate)).format, sha256(readFileSync(backupFile(migrate)))], [3, sha256(bytes)])
	const recovery = new RelayAccessStore(migrate)
	assert.equal((await commitPairingUpgrade(migrate, { accessStore: recovery })).phase, 'committed')
	assert.deepEqual([recovery.load().migration.phase, readDesktopRelayState(new RelayPairingStore(migrate, stubNoise), recovery).relay], ['committed', 'ready'])
})
test('备份与授权：坏/缺 access 只直连，源变化与换代崩溃都按归档恢复', async t => {
	const first = await fixture(t)
	const firstAccess = await upgraded(first.profile), store = new RelayPairingStore(first.profile, stubNoise)
	rmSync(accessFile(first.profile))
	assert.deepEqual(readDesktopRelayState(store, firstAccess), { format: 3, access: null, relay: 'paused', reason: 'access-missing' })
	assert.deepEqual([existsSync(watermarkFile(first.profile)), existsSync(backupFile(first.profile)), store.list().length, store.paired(PAIR_ID).phoneKey], [true, true, 2, PHONE_KEY])
	assert.deepEqual([(await preparePairingUpgrade(first.profile, { accessStore: firstAccess })).phase, (await commitPairingUpgrade(first.profile, { accessStore: firstAccess })).phase, existsSync(accessFile(first.profile))], ['none', 'none', false])
	writeFileSync(accessFile(first.profile), '{not json', { mode: 0o600 })
	assert.deepEqual(readDesktopRelayState(store, firstAccess), { format: 3, access: null, relay: 'paused', reason: 'access-corrupt' })
	assert.equal((await preparePairingUpgrade(first.profile, { accessStore: firstAccess })).phase, 'none', 'format 3 下坏 access 不猜着覆盖')
	await rejectsCode(firstAccess.resetAccess(emptyAccessState()), 'ACCESS_ARGUMENT_INVALID')
	assert.deepEqual([(await firstAccess.resetAccess(emptyAccessState(), { reason: 'access-corrupt-recovery' })).format, firstAccess.load().migration], [1, null])
	const second = await fixture(t)
	const access = new RelayAccessStore(second.profile)
	const upgrade = options => preparePairingUpgrade(second.profile, { accessStore: access, ...options })
	await upgrade()
	const added = new RelayPairingStore(second.profile, stubNoise).create('added-after-prepare')
	await rejectsCode(commitPairingUpgrade(second.profile, { accessStore: access }), 'ACCESS_MIGRATION_NOT_PREPARED')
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
	for (const [phoneUrl, issues, origin] of [['wss://other.example', [[PAIR_ID, 'relay-branch-invalid']], undefined], ['wss://astropath.work', [], ORIGIN]]) {
		const variant = format2State()
		variant.records[0].relay = { ...relayBranch(), phone: { url: phoneUrl, token: PHONE_TOKEN, resume: PHONE_RESUME } }
		const { profile: variantProfile } = await fixture(t, variant)
		const variantAccess = await prepared(variantProfile)
		assert.deepEqual(variantAccess.result.issues.map(issue => [issue.pairId, issue.reason]), issues)
		assert.equal(variantAccess.access.load().devices[PAIR_ID].legacy?.origin, origin)
	}
	const pending = await fixture(t)
	const pendingAccess = await upgraded(pending.profile)
	const claimed = new RelayPairingStore(pending.profile, stubNoise).claim({ id: PENDING_ID, secret: '8'.repeat(64) }, '7'.repeat(64))
	assert.equal(claimed.phoneRelay, undefined, '领取后配对记录不再下发 phone 材料')
	const pendingState = pendingAccess.load(), claimedRecord = { id: PENDING_ID, phoneKey: '7'.repeat(64) }
	assert.equal(readLegacyPendingPhone(pendingState, claimedRecord), null)
	const bound = { ...pendingState, devices: { ...pendingState.devices, [PENDING_ID]: { ...pendingState.devices[PENDING_ID], phoneKey: '7'.repeat(64) } } }
	assert.deepEqual(readLegacyPendingPhone(bound, claimedRecord), { url: 'wss://astropath.work', token: PHONE_TOKEN, resume: PHONE_RESUME })
	const other = { ...bound, devices: { ...bound.devices, [PENDING_ID]: { ...bound.devices[PENDING_ID], phoneKey: '6'.repeat(64) } } }
	assert.deepEqual([readLegacyPendingPhone(bound, { id: PENDING_ID }), readLegacyPendingPhone(bound, claimedRecord, Date.now() + 10_000_000),
		readLegacyPendingPhone(bound, { id: PAIR_ID, phoneKey: PHONE_KEY }), readLegacyPendingPhone(other, claimedRecord)], [null, null, null, null])
})

test('水位留置与锁：删设备不回退水位、FIFO/越权锁不阻塞、首建并发接管、format3+prepared 同事务', async t => {
	// (1) 删除设备必须保留该配对历史高水位，不能按 next.devices 重造水位。
	const { profile, store } = await accessProfile(t, { [PAIR_ID]: device(), [PENDING_ID]: device({ phoneKey: undefined }) })
	const before = readJson(watermarkFile(profile)).bindings
	const raised = await store.update(() => store.load(), current => ({ state: { ...current, devices: {...current.devices, [PAIR_ID]: { ...current.devices[PAIR_ID], allowRelay: false },
		[PENDING_ID]: { ...current.devices[PENDING_ID], allowRelay: false }, } } }))
	const highWater = raised.devices[PENDING_ID].revision
	assert.ok(highWater > before[PENDING_ID].maxRevision)
	const pruned = await store.update(() => store.load(), current => {const { [PENDING_ID]: _removed, ...rest } = current.devices
		return { state: { ...current, devices: rest } }
	})
	assert.deepEqual([pruned.devices[PENDING_ID], readJson(watermarkFile(profile)).bindings[PENDING_ID]], [undefined, { phoneKey: null, authorityId: before[PENDING_ID].authorityId, maxRevision: highWater }])
	assert.deepEqual([readJson(watermarkFile(profile)).bindings[PAIR_ID].authorityId, readJson(watermarkFile(profile)).bindings[PAIR_ID].maxRevision], [before[PAIR_ID].authorityId, raised.devices[PAIR_ID].revision])
	// 同一 pairId 带低 revision 复活：必须被保留的水位拒绝，且不借机改写 phoneKey 绑定。
	await rejectsCode(store.update(() => store.load(), current => ({ state: { ...current, devices: {...current.devices, [PENDING_ID]: { phoneKey: PHONE_KEY, allowRelay: true, authorityId: before[PENDING_ID].authorityId, revision: 1 },
	} } })), 'ACCESS_REVISION_REGRESSION')
	assert.deepEqual(readJson(watermarkFile(profile)).bindings[PENDING_ID].phoneKey, null)
	// (2) 锁记录为活锁/软链接/FIFO 时必须快速失败：FIFO 阻塞打开会卡死进程，须 O_NONBLOCK + 类型拒绝。
	const { dir } = await fixture(t)
	const lockPath = join(dir, 'state.lock')
	writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 })
	const started = Date.now()
	assert.throws(() => acquireFileLockSync(lockPath, { waitMs: 50 }), FileLockTimeoutError)
	assert.ok(Date.now() - started < 1_000, '活锁必须快速超时而不是阻塞')
	rmSync(lockPath)
	const pipe = join(dir, 'pipe.lock')
	assert.equal(spawnSync('mkfifo', [pipe]).status, 0)
	const fifoStarted = Date.now()
	assert.throws(() => acquireFileLockSync(pipe, { waitMs: 50 }), FileLockTimeoutError)
	assert.ok(Date.now() - fifoStarted < 1_000, 'FIFO 锁记录不得阻塞打开')
	symlinkSync(join(dir, 'missing-target'), lockPath)
	assert.throws(() => acquireFileLockSync(lockPath, { waitMs: 50 }), FileLockTimeoutError)
	// (3) 首建并发：败方的 save 抛 PAIRING_WRITER_STALE，必须接管胜方文件而不是启动失败。
	const race = await tempProfile(t)
	mkdirSync(stateDir(race), { recursive: true, mode: 0o700 })
	chmodSync(stateDir(race), 0o700)
	const winner = new RelayPairingStore(race, stubNoise)
	const winnerBytes = readFileSync(pairingsFile(race))
	const loser = new RelayPairingStore(race, stubNoise)
	assert.deepEqual([loser.writeFormat, loser.identity.privateKey, readFileSync(pairingsFile(race))], [2, winner.identity.privateKey, winnerBytes])
	assert.ok(winner.create('winner').id)
	// (4) format3 + prepared：core 必须与 journal 指向的源属同一事务（只凭旧备份存在不算）。
	const third = await fixture(t)
	const thirdAccess = new RelayAccessStore(third.profile)
	await preparePairingUpgrade(third.profile, { accessStore: thirdAccess })
	const journal = thirdAccess.load().migration
	const projected = { format: 3, identity: format2State().identity, records: [{ id: PAIR_ID, label: 'other', createdAt: CREATED, phoneKey: PHONE_KEY }] }
	writeFileSync(pairingsFile(third.profile), JSON.stringify(projected), { mode: 0o600 })
	await rejectsCode(commitPairingUpgrade(third.profile, { accessStore: thirdAccess }), 'ACCESS_MIGRATION_MISMATCH')
	await rejectsCode(preparePairingUpgrade(third.profile, { accessStore: thirdAccess }), 'ACCESS_MIGRATION_MISMATCH')
	assert.deepEqual([thirdAccess.load().migration.phase, readJson(pairingsFile(third.profile)).format], [journal.phase, 3])
})