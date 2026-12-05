// 收敛后的回归用例：没有整包安装路径、并发只开一次热切换、检查不覆盖状态、
// 整包候选只给指引、拒绝过的版本不重试、写失败不得回 202、对账只信事实。
//
// 并发用例走**真实 HTTP socket**（`createServer` + `node:http` 请求），不直接调内部
// 方法——单飞锁要挡的正是「两个请求同时进来」这种真实竞态。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import test from 'node:test'

import { createPluginUpdates } from '../plugin-updates.js'
import { overlayStage, scriptedFetch, table, tableResponse, tempDir } from './helpers/updates-fixtures.mjs'

function controller(t, {
	runtimeUpdates, activate, restore, directory,
	fetcher, installed = '0.6.4', currentVersion, now,
} = {}) {
	return createPluginUpdates({
		config: {}, directory: directory ?? '', bundledVersion: '0.6.4',
		log: () => {},
		runtimeUpdates: runtimeUpdates ?? null,
		activate: activate ?? (async () => {}),
		restore: restore ?? (async () => {}),
		fetcher,
		readManifest: () => JSON.stringify({ version: installed }),
		...(currentVersion !== undefined && { currentVersion }),
		...(now !== undefined && { now }),
	})
}

const oneCandidate = () => scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
const noUpdate = () => scriptedFetch([tableResponse({})])

/** 真起一个只转发 `/plugin-update` 的 HTTP 服务，用真实 socket 打并发。 */
async function panelServer(t, updates) {
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const panel = {
		stopping: false, updates,
		ctx: { logger: () => ({ info() {}, warn() {} }) },
		log: { info() {}, warn() {} },
		store: { dir: await tempDir(t), list: () => [] },
		devices: new Map(), traffic: { snapshot: () => ({}) },
		hostLabel: () => 'race-panel', findToken: () => null, config: {},
	}
	const server = createServer((req, res) => { void handlePanelRequest(panel, req, res) })
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
	return { port: server.address().port }
}

function post(port, payload) {
	return new Promise((resolve, reject) => {
		const body = JSON.stringify(payload)
		const req = request({
			host: '127.0.0.1', port, path: '/plugin-update', method: 'POST',
			headers: { host: '127.0.0.1', connection: 'close', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
		}, (res) => {
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }))
		})
		req.on('error', reject)
		req.end(body)
	})
}

/* ---------------- 没有整包安装路径 ---------------- */

test('the controller never looks for a plugin manager, even when the context has one', async t => {
	const dir = await tempDir(t)
	const calls = []
	const ctx = {
		get(name) {
			calls.push(name)
			return name === 'pluginManager'
				? { updateBundle: async () => { throw new Error('must never be called') }, listBundles: async () => [] }
				: undefined
		},
	}
	/* 引导壳本来就把 ctx 藏在控制器之外：这里显式传进去，确认它也不会被用上。 */
	const updates = createPluginUpdates({
		ctx, config: {}, directory: dir, bundledVersion: '0.6.4', log: () => {},
		fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage(),
		activate: async () => {},
		readManifest: () => JSON.stringify({ version: '0.6.4' }),
	})
	assert.equal(Object.hasOwn(updates, 'manager'), false, 'no manager handle is exposed at all')
	await updates.check()
	await updates.requestApply()
	await updates.settled()
	assert.equal(calls.includes('pluginManager'), false, 'the controller must not reach for the plugin manager')
	assert.equal(updates.snapshot().status, 'updated')
})

test('a whole-package candidate is never installed, even when the runtime archive is available', async t => {
	const dir = await tempDir(t)
	let activated = 0
	const updates = controller(t, {
		directory: dir, fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage({ mode: 'bundle' }),
		activate: async () => { activated += 1 },
	})
	await updates.check()
	const answer = await updates.requestApply()
	assert.equal(answer.ok, false)
	assert.equal(answer.error, 'manual')
	await updates.settled()
	assert.equal(activated, 0)
	assert.equal(updates.snapshot().status, 'manual')
})

/* ---------------- 单飞（真实 HTTP socket） ---------------- */

test('two concurrent cold applies switch the runtime exactly once (real HTTP sockets)', async t => {
	const dir = await tempDir(t)
	let release
	const gate = new Promise(done => { release = done })
	let activated = 0
	/* 冷启动：状态文件里还没有候选，两个请求都会先走 check()——正是原来漏锁的窗口。 */
	const updates = controller(t, {
		directory: dir, fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage(),
		activate: async () => { activated += 1; await gate },
	})
	const { port } = await panelServer(t, updates)

	const [first, second] = await Promise.all([post(port, { action: 'apply' }), post(port, { action: 'apply' })])
	release()
	await updates.settled()

	/* 一次受理（202），一次被拒（409）；后到的请求没有可宣称的事务。 */
	assert.deepEqual([first.status, second.status].sort(), [202, 409])
	assert.equal(activated, 1, 'a cold-start race must not switch the runtime twice')
	assert.equal(updates.snapshot().status, 'updated')
})

test('an apply accepted in the middle of a check does not start twice', async t => {
	let resolveCheck
	const slowTable = scriptedFetch([
		() => new Promise((resolve) => { resolveCheck = () => resolve(table({ latest: '0.6.5', compatible: ['0.6.5'] })) }),
		table({ latest: '0.6.5', compatible: ['0.6.5'] }),
	])
	let activated = 0
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: slowTable.fetcher, runtimeUpdates: overlayStage(),
		activate: async () => { activated += 1 },
	})
	const pending = updates.requestApply()
	await new Promise(done => setImmediate(done))
	/*
	 * 第二个请求在首请求还在解析候选时到达：既没有落盘的事务、也没有任务句柄，
	 * 所以**不能**算重复受理（首请求随后可能失败）。它必须被拒，且不许多切一次。
	 */
	const second = await updates.requestApply()
	assert.equal(second.ok, false)
	assert.equal(second.error, 'in-progress')
	resolveCheck()
	assert.equal((await pending).ok, true)
	await updates.settled()
	assert.equal(activated, 1)
})

test('an apply that cannot be persisted answers 503, never 202 (real HTTP sockets)', async t => {
	const { writeFile } = await import('node:fs/promises')
	const dir = await tempDir(t)
	const blocker = `${dir}/runtime`
	/* 用同名文件占住状态目录：写 update.json 必然失败。 */
	await writeFile(blocker, 'not a directory')
	const freshTable = () => new Response(
		JSON.stringify({ format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['0.6.5'] } } }),
		{ status: 200, headers: { 'content-type': 'application/json' } },
	)
	const updates = controller(t, { directory: blocker, fetcher: async () => freshTable(), runtimeUpdates: overlayStage() })
	const { port } = await panelServer(t, updates)
	const result = await post(port, { action: 'apply' })
	assert.equal(result.status, 503, 'a transaction that was never persisted must not look accepted')
	assert.equal(result.json.ok, false)
	assert.equal(result.json.error, 'state-unwritable')
})

test('an apply with no candidate answers 409 rather than pretending to start (real HTTP sockets)', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: noUpdate().fetcher, runtimeUpdates: overlayStage(),
	})
	const { port } = await panelServer(t, updates)
	const result = await post(port, { action: 'apply' })
	assert.equal(result.status, 409)
	assert.equal(result.json.ok, false)
})

/* ---------------- 检查不得覆盖 updating / 提示 ---------------- */

test('a check running during a switch cannot rewrite the updating status', async t => {
	let release
	const gate = new Promise(done => { release = done })
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage(),
		activate: async () => { await gate },
	})
	await updates.check()
	await updates.requestApply()
	await new Promise(done => setImmediate(done))
	assert.equal(updates.snapshot().status, 'updating')

	/* 面板这时的轮询不能把 updating 改回 available/up-to-date。 */
	await updates.check(true)
	assert.equal(updates.snapshot().status, 'updating')
	release()
	await updates.settled()
	assert.equal(updates.snapshot().status, 'updated')
})

test('polling after a package landed keeps asking for the restart instead of reporting up-to-date', async t => {
	let clock = 2_000_000
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage(),
		/* DSH 把整包落盘了，进程还跑旧引导。 */
		installed: '0.6.5', currentVersion: '0.6.4', now: () => clock,
	})
	updates.store.write({ status: 'restart-required', stagedVersion: '0.6.5', lastCheckedAt: clock })
	const before = updates.snapshot().lastCheckedAt
	clock += 5_000
	await updates.check(true)
	const after = updates.snapshot()
	assert.equal(after.status, 'restart-required', 'the restart prompt must survive a routine poll')
	assert.ok(after.lastCheckedAt > before)
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).status, 'restart-required')
})

/* ---------------- 拒绝过的版本不再重试 ---------------- */

test('a version rejected by the runtime is refused instead of being re-staged', async t => {
	const attempted = []
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: oneCandidate().fetcher,
		runtimeUpdates: {
			installed: () => ({ releases: [] }),
			remember: () => {},
			async stage(version, rejected) {
				attempted.push({ version, rejected })
				return null
			},
		},
		activate: async () => { throw new Error('should not be reached') },
	})
	updates.store.write({ rejectedVersion: '0.6.5' })
	await updates.check()
	await updates.requestApply()
	await updates.settled()
	assert.deepEqual(attempted, [{ version: '0.6.5', rejected: '0.6.5' }])
	assert.equal(updates.snapshot().status, 'rolled-back')
	assert.equal(updates.snapshot().errorCode, 'rejected')
})

test('a candidate the runtime cannot stage at all fails instead of staying available forever', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: oneCandidate().fetcher,
		/* stage 返回 null 但这一版并没有被拒绝过：归档根本下不下来。 */
		runtimeUpdates: { installed: () => ({ releases: [] }), remember: () => {}, stage: async () => null },
	})
	await updates.check()
	const answer = await updates.requestApply()
	assert.equal(answer.ok, false)
	assert.equal(answer.error, 'unavailable')
	await updates.settled()
	assert.equal(updates.snapshot().status, 'failed')
	assert.equal(updates.snapshot().errorCode, 'unavailable')
})

/* ---------------- 对账只信事实 ---------------- */

test('a pending version that never reached the disk is an interrupted update, not a restart prompt', async t => {
	/* 新版根本没落盘：磁盘仍是 0.6.4，进程也还是 0.6.4。 */
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.4', currentVersion: '0.6.4',
	})
	updates.store.write({ status: 'updating', pendingVersion: '0.6.6' })
	const state = updates.reconcile()
	assert.equal(state.status, 'failed')
	assert.equal(state.errorCode, 'interrupted')
	assert.equal(state.pendingVersion, undefined)
})

test('reconciling twice is idempotent and never turns a restart prompt into a success', async t => {
	/* 中断留下的状态：pending=0.6.6，磁盘与运行版本都还是 0.6.5。 */
	const interrupted = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	interrupted.store.write({ status: 'updating', pendingVersion: '0.6.6' })
	assert.equal(interrupted.reconcile().status, 'failed')
	assert.equal(interrupted.reconcile().status, 'failed', 'the second reconcile must not invent an update')

	/* 真的整包落盘的那种：两次都必须停在 restart-required，第二次不许谎报 updated。 */
	const landed = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.6', currentVersion: '0.6.5',
	})
	landed.store.write({ status: 'updating', pendingVersion: '0.6.6' })
	assert.equal(landed.reconcile().status, 'restart-required')
	const again = landed.reconcile()
	assert.equal(again.status, 'restart-required', 'a second reconcile must not report the staged version as applied')
	assert.equal(again.stagedVersion, '0.6.6')
})

test('a rollback to the older runtime is not reported as a finished update', async t => {
	/* 上次试图升到 0.6.6 后回退：进程跑 0.6.5，磁盘包也是 0.6.5。 */
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'restart-required', pendingVersion: '0.6.6', stagedVersion: '0.6.6' })
	const state = updates.reconcile()
	assert.notEqual(state.status, 'updated', 'restoring the old runtime is not a completed update')
	assert.equal(state.status, 'failed')
	assert.equal(state.stagedVersion, '0.6.6')
})

/* ---------------- 面板开关 ---------------- */

test('the switch only governs automatic checks, never a manual apply', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage(),
	})
	await updates.check()
	/* 手动点「立即更新」是用户的明确意图：开关关着也必须切换。 */
	updates.setAuto(false)
	assert.equal((await updates.requestApply()).ok, true)
	await updates.settled()
	assert.equal(updates.snapshot().status, 'updated')
	assert.equal(updates.snapshot().autoUpdate, false)
})
