// 自更新控制器（收敛版）：开关优先级、检查、手动热切换、回滚、重启/刷新提示。
//
// 插件不再有整包安装路径：判为 bundle 的候选只落 `manual` 指引，绝不调用 DSH 的
// `updateBundle`。这里连一个假的 pluginManager 都不提供——控制器根本不该去找它。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { createPluginUpdates, resolveAutoUpdate } from '../plugin-updates.js'
import { overlayStage, scriptedFetch, table, tableResponse, tempDir } from './helpers/updates-fixtures.mjs'

/* ---------------- 控制器桩 ---------------- */

/**
 * 控制器桩。`installed` 模拟磁盘上的包版本：默认与 `bundledVersion` 相同（正常运行），
 * 传成别的值即「DSH 已经把整包换掉」。
 */
function controller(t, {
	runtimeUpdates, activate, restore, directory,
	fetcher, installed = '0.6.4', currentVersion, config = {}, now,
} = {}) {
	return createPluginUpdates({
		config, directory: directory ?? '', bundledVersion: '0.6.4',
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

/* ---------------- 开关优先级 ---------------- */

test('switch precedence: explicit Cordis boolean > panel value > default on', () => {
	assert.deepEqual(resolveAutoUpdate(undefined, undefined), { autoUpdate: true, source: 'default', locked: false })
	assert.deepEqual(resolveAutoUpdate(undefined, false), { autoUpdate: false, source: 'panel', locked: false })
	assert.deepEqual(resolveAutoUpdate(true, false), { autoUpdate: true, source: 'cordis', locked: true })
	assert.deepEqual(resolveAutoUpdate(false, true), { autoUpdate: false, source: 'cordis', locked: true })
	/* schemastery volatile 引用按 .get() 读，仍算显式。 */
	assert.deepEqual(resolveAutoUpdate({ get: () => false }, true), { autoUpdate: false, source: 'cordis', locked: true })
	assert.deepEqual(resolveAutoUpdate({ get: () => undefined }, true), { autoUpdate: true, source: 'panel', locked: false })
})

test('the panel cannot flip the switch while an explicit Cordis value locks it', async t => {
	const updates = controller(t, {
		config: { autoUpdate: { get: () => false } },
		directory: await tempDir(t), fetcher: oneCandidate().fetcher,
	})
	const state = updates.snapshot()
	assert.equal(state.autoUpdate, false)
	assert.equal(state.autoUpdateSource, 'cordis')
	assert.equal(state.autoUpdateLocked, true)
	assert.deepEqual(updates.setAuto(true), { ok: false, error: 'locked-by-config' })
})

test('without an explicit value the panel persists its choice', async t => {
	const updates = controller(t, { directory: await tempDir(t), fetcher: oneCandidate().fetcher })
	assert.equal(updates.snapshot().autoUpdate, true)
	assert.equal(updates.snapshot().autoUpdateSource, 'default')
	const result = updates.setAuto(false)
	assert.equal(result.ok, true)
	assert.equal(updates.snapshot().autoUpdate, false)
	assert.equal(updates.snapshot().autoUpdateSource, 'panel')
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).autoUpdate, false)
})

/* ---------------- 检查 ---------------- */

test('checking records available / up-to-date and the last check time', async t => {
	const dir = await tempDir(t)
	const available = controller(t, { directory: dir, fetcher: oneCandidate().fetcher })
	assert.equal(await available.check(), '0.6.5')
	assert.equal(available.snapshot().status, 'available')
	assert.equal(available.snapshot().candidateVersion, '0.6.5')
	assert.ok(available.snapshot().lastCheckedAt > 0)

	const second = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([table({ latest: '0.6.4', compatible: ['0.6.4'] })]).fetcher,
	})
	assert.equal(await second.check(), null)
	assert.equal(second.snapshot().status, 'up-to-date')
})

test('a table that omits this plugin reports up-to-date rather than a failure', async t => {
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([tableResponse({ 'dsh-maid': { latest: '0.1.16', compatible: ['0.1.16'] } })]).fetcher,
	})
	assert.equal(await updates.check(), null)
	assert.equal(updates.snapshot().status, 'up-to-date')
})

test('a completely unavailable source reports a failure with a stable error code', async t => {
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([new Response('', { status: 503 }), new Response('', { status: 503 })]).fetcher,
	})
	assert.equal(await updates.check(), null)
	assert.equal(updates.snapshot().status, 'failed')
	assert.equal(updates.snapshot().errorCode, 'source-npm-latest')
})

test('a valid table with no candidate never falls back to the npm registry', async t => {
	const dir = await tempDir(t)
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.4', compatible: ['0.6.4'] })])
	const updates = controller(t, { directory: dir, fetcher })
	assert.equal(await updates.check(), null)
	assert.equal(updates.snapshot().status, 'up-to-date')
	/* 唯一一次请求就是那张兼容表：表有效时绝不再问 npm。 */
	assert.equal(calls.length, 1)
	assert.equal(calls[0].url, 'https://astropath.work/plugin-compat.json')
})

test('panel polling reuses the recent answer while an explicit check refreshes the timestamp', async t => {
	let clock = 1_000_000
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	const updates = controller(t, { directory: await tempDir(t), fetcher, now: () => clock })
	assert.equal(await updates.check(), '0.6.5')
	const first = updates.snapshot().lastCheckedAt
	assert.equal(first, clock)
	/* 冷却窗口内的重复检查直接复用结论，不再打发布渠道。 */
	clock += 1_000
	assert.equal(await updates.check(), '0.6.5')
	assert.equal(updates.snapshot().lastCheckedAt, first)
	assert.equal(calls.length, 1)
	/* 面板按钮是显式意图：刷新检查时间。 */
	clock += 1_000
	assert.equal(await updates.check(true), '0.6.5')
	assert.equal(updates.snapshot().lastCheckedAt, clock)
})

/* ---------------- 手动热切换 ---------------- */

test('a successful overlay applies the runtime and never asks for a restart', async t => {
	let activated
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage(),
		activate: async (release) => { activated = release.version },
	})
	await updates.check()
	const accepted = await updates.requestApply()
	assert.equal(accepted.ok, true)
	assert.equal(accepted.version, '0.6.5')
	await updates.settled()
	assert.equal(activated, '0.6.5')
	const state = updates.snapshot()
	assert.equal(state.status, 'updated')
	assert.equal(state.activeVersion, '0.6.5')
	/* 前端是否要刷新由浏览器自己比对 clientVersion，服务端只报告磁盘上的版本。 */
	assert.equal(state.installedVersion, '0.6.4')
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).pendingVersion, undefined)
})

test('the HTTP layer can answer 202 before the runtime switch happens', async t => {
	let release
	const gate = new Promise(done => { release = done })
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage(),
		activate: async () => { await gate },
	})
	await updates.check()
	/* requestApply 在 activate 之前就返回，调用方因此能先写出 202。 */
	const accepted = await updates.requestApply()
	assert.equal(accepted.status, 'updating')
	assert.equal(updates.snapshot().status, 'updating')
	release()
	await updates.settled()
	assert.equal(updates.snapshot().status, 'updated')
})

test('an overlay that fails to start restores the previous runtime and reports rolled-back', async t => {
	let restored = 0
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage(),
		activate: async () => { throw new Error('the new bridge never listened') },
		restore: async () => { restored += 1 },
	})
	await updates.check()
	await updates.requestApply()
	await updates.settled()
	assert.equal(restored, 1, 'the previous runtime must be restored exactly once')
	const state = updates.snapshot()
	assert.equal(state.status, 'rolled-back')
	assert.equal(state.errorCode, 'rollback')
	assert.equal(state.activeVersion, '0.6.4', 'the old runtime stays active')
})

test('a failed restore reports failure instead of claiming the previous runtime is back', async t => {
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage(),
		activate: async () => { throw new Error('the new bridge never listened') },
		restore: async () => { throw new Error('the old bridge will not come back') },
	})
	await updates.check()
	await updates.requestApply()
	await updates.settled()
	const state = updates.snapshot()
	assert.equal(state.status, 'restore-failed')
	assert.equal(state.errorCode, 'restore-failed')
	assert.equal(state.rejectedVersion, undefined, 'the payload shape must not pretend a rollback happened')
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).rejectedVersion, '0.6.5')
})

test('a version that failed to start is remembered as rejected and never retried automatically', async t => {
	const attempted = []
	const runtimeUpdates = {
		installed: () => ({ releases: [] }),
		remember: () => {},
		async stage(version, rejected) {
			attempted.push({ version, rejected })
			return rejected === version ? null : { mode: 'overlay', version, hash: 'c'.repeat(128), entry: '/tmp/impl.js' }
		},
	}
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: oneCandidate().fetcher, runtimeUpdates,
		activate: async () => { throw new Error('never listened') },
	})
	await updates.check()
	await updates.requestApply()
	await updates.settled()
	assert.equal(updates.snapshot().status, 'rolled-back')
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).rejectedVersion, '0.6.5')

	/* 下一轮检查：候选仍然存在，但这一版会被 stage 拒掉，不会再尝试启动。 */
	await updates.check(true)
	const again = await updates.requestApply()
	assert.equal(again.ok, false)
	assert.equal(again.error, 'rejected')
	await updates.settled()
	assert.deepEqual(attempted.at(-1), { version: '0.6.5', rejected: '0.6.5' })
	assert.equal(attempted.filter(entry => entry.rejected !== entry.version).length, 1)
	assert.equal(updates.snapshot().status, 'rolled-back')
})

/* ---------------- 整包候选：只给指引，不安装 ---------------- */

test('a candidate that needs a whole-package update only leaves a manual instruction', async t => {
	let activated = 0
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage({ mode: 'bundle' }),
		activate: async () => { activated += 1 },
	})
	await updates.check()
	const answer = await updates.requestApply()
	assert.equal(answer.ok, false)
	assert.equal(answer.error, 'manual')
	assert.equal(answer.version, '0.6.5')
	await updates.settled()
	/* 插件内没有任何安装动作：不切运行时，也没有 pending 事务。 */
	assert.equal(activated, 0)
	const state = updates.snapshot()
	assert.equal(state.status, 'manual')
	assert.equal(state.manualVersion, '0.6.5')
	assert.equal(state.pendingVersion, undefined)
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).pendingVersion, undefined)
})

test('a manual instruction survives polling until DSH installs the package', async t => {
	const dir = await tempDir(t)
	const updates = controller(t, {
		directory: dir, fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage({ mode: 'bundle' }),
	})
	await updates.check()
	await updates.requestApply()
	/* 轮询不能把「去 DSH 安装」抹成「已是最新」。 */
	assert.equal(await updates.check(true), '0.6.5')
	assert.equal(updates.snapshot().status, 'manual')
	assert.equal(updates.snapshot().manualVersion, '0.6.5')

	/* 用户真的在 DSH 里装完并重启：磁盘与运行版本都追上了候选。 */
	const installedNow = controller(t, {
		directory: dir, fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage({ mode: 'bundle' }),
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	assert.equal(installedNow.reconcile().status, 'updated')
})

test('a manual instruction whose package landed while the old bootstrap still runs asks for a restart', async t => {
	const dir = await tempDir(t)
	const updates = controller(t, {
		directory: dir, fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage({ mode: 'bundle' }),
	})
	await updates.check()
	await updates.requestApply()

	/* DSH 把整包落盘了，进程还跑旧引导。 */
	const landed = controller(t, {
		directory: dir, fetcher: oneCandidate().fetcher, runtimeUpdates: overlayStage({ mode: 'bundle' }),
		installed: '0.6.5', currentVersion: '0.6.4',
	})
	const state = landed.reconcile()
	assert.equal(state.status, 'restart-required')
	assert.equal(state.restartRequired, undefined, 'the restart flag is derived from versions, never stored')
	assert.equal(state.stagedVersion, '0.6.5')
	assert.equal(state.manualVersion, undefined)
})

/* ---------------- 拒绝线 ---------------- */

test('no candidate means no runtime is switched', async t => {
	let activated = 0
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([table({ latest: '0.6.4', compatible: ['0.6.4'] })]).fetcher,
		runtimeUpdates: overlayStage(),
		activate: async () => { activated += 1 },
	})
	/* 先检查一轮，把「已是最新」写进状态；面板随后点「立即更新」应得到同一个结论。 */
	await updates.check()
	const accepted = await updates.requestApply()
	assert.equal(accepted.ok, false)
	assert.equal(accepted.error, 'up-to-date')
	await updates.settled()
	assert.equal(activated, 0)
})

test('a state directory that cannot be written refuses the switch instead of accepting it', async t => {
	const { writeFile } = await import('node:fs/promises')
	const dir = await tempDir(t)
	/* 用同名文件占住状态目录：写 update.json 必然失败。 */
	const blocker = `${dir}/runtime`
	await writeFile(blocker, 'not a directory')
	const freshTable = () => new Response(
		JSON.stringify({ format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['0.6.5'] } } }),
		{ status: 200, headers: { 'content-type': 'application/json' } },
	)
	let activated = 0
	const updates = controller(t, {
		directory: blocker, fetcher: async () => freshTable(),
		runtimeUpdates: overlayStage(), activate: async () => { activated += 1 },
	})
	const accepted = await updates.requestApply()
	assert.equal(accepted.ok, false)
	assert.equal(accepted.error, 'state-unwritable')
	await updates.settled()
	assert.equal(activated, 0, 'a switch that cannot be persisted must not start')
})

test('the panel switch cannot claim a value that was never persisted', async t => {
	const { writeFile } = await import('node:fs/promises')
	const dir = await tempDir(t)
	const blocker = `${dir}/runtime`
	await writeFile(blocker, 'not a directory')
	const updates = controller(t, { directory: blocker, fetcher: oneCandidate().fetcher })
	const result = updates.setAuto(false)
	assert.equal(result.ok, false)
	assert.equal(result.error, 'state-unwritable')
})

test('a stale candidate in the state file is re-verified against the compatibility table', async t => {
	const updates = controller(t, {
		directory: await tempDir(t),
		/* 发布渠道现在说 0.6.4 就是最新：持久化的 0.6.5 候选必须作废。 */
		fetcher: scriptedFetch([table({ latest: '0.6.4', compatible: ['0.6.4'] })]).fetcher,
		runtimeUpdates: overlayStage(),
	})
	updates.store.write({ status: 'available', candidateVersion: '0.6.5', lastCheckedAt: 1 })
	const accepted = await updates.requestApply()
	assert.equal(accepted.ok, false)
	assert.equal(accepted.error, 'up-to-date')
	await updates.settled()
	assert.equal(updates.snapshot().status, 'up-to-date')
})

test('a failed check drops the unverified candidate so a retry cannot install it', async t => {
	const updates = controller(t, { directory: await tempDir(t), fetcher: oneCandidate().fetcher })
	await updates.check()
	assert.equal(updates.snapshot().candidateVersion, '0.6.5')

	/*
	 * 发布渠道随后不可用、且手上没有一份可信缓存：这一轮没能确认候选，
	 * 旧候选必须一起作废，否则「重试」会拿一个已经无法验证的版本去安装。
	 */
	const fresh = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([new Response('', { status: 503 }), new Response('', { status: 503 })]).fetcher,
	})
	fresh.store.write({ status: 'available', candidateVersion: '0.6.5', lastCheckedAt: 1 })
	await fresh.check()
	assert.equal(fresh.snapshot().status, 'failed')
	assert.equal(fresh.snapshot().candidateVersion, null)
})

/* ---------------- 并发 ---------------- */

test('two concurrent manual applies open at most one runtime switch', async t => {
	let release
	const gate = new Promise(done => { release = done })
	let activated = 0
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage(),
		activate: async () => { activated += 1; await gate },
	})
	await updates.check()
	const first = updates.requestApply()
	await new Promise(done => setImmediate(done))
	const second = await updates.requestApply()
	assert.equal(second.ok, false, 'a second request has no transaction behind it')
	assert.equal(second.error, 'in-progress')
	release()
	const accepted = await first
	assert.equal(accepted.ok, true)
	await updates.settled()
	assert.equal(activated, 1, 'two concurrent clicks must switch the runtime exactly once')
})

test('an apply while a staged bundle waits for the restart never opens a second transaction', async t => {
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })]).fetcher,
		runtimeUpdates: overlayStage(),
		/* 磁盘上已经落了 0.6.5，进程还跑 0.6.4：正在等重启。 */
		installed: '0.6.5', currentVersion: '0.6.4',
	})
	let activated = 0
	const refused = await updates.requestApply()
	assert.equal(refused.ok, false)
	assert.equal(refused.error, 'restart-required')
	await updates.settled()
	assert.equal(activated, 0)
	/* 拒绝不写状态：等重启的提示来自磁盘与运行版本的对比，而不是一次检查副作用。 */
	assert.equal(updates.snapshot().installedVersion, '0.6.5')
	assert.equal(updates.snapshot().activeVersion, '0.6.4')
})

/* ---------------- 启动对账与提示分级 ---------------- */

test('reconcile turns an interrupted runtime switch into a failure, not a restart prompt', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		/* 新版根本没落盘：磁盘仍是 0.6.4，进程也还是 0.6.4。 */
		installed: '0.6.4', currentVersion: '0.6.4',
	})
	updates.store.write({ status: 'updating', pendingVersion: '0.6.6' })
	const state = updates.reconcile()
	assert.equal(state.status, 'failed')
	assert.equal(state.errorCode, 'interrupted')
	assert.equal(state.pendingVersion, undefined)
})

test('reconcile asks for a restart only when the installed package is ahead of the running code', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.5', currentVersion: '0.6.4',
	})
	updates.store.write({ status: 'updating', pendingVersion: '0.6.5' })
	const state = updates.reconcile()
	assert.equal(state.status, 'restart-required')
	assert.equal(state.stagedVersion, '0.6.5')
	assert.equal(state.pendingVersion, undefined)
})

test('a restart prompt clears once the process runs the version that was staged', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		/* 重启之后：这一版正在跑，磁盘包也是它。 */
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'restart-required', stagedVersion: '0.6.5' })
	const state = updates.reconcile()
	assert.equal(state.status, 'updated', 'a completed restart must not keep asking for a restart')
})

test('reconcile keeps an explicit refresh-ui state but never invents one on a normal restart', async t => {
	const dir = await tempDir(t)
	const updates = controller(t, { directory: dir, fetcher: scriptedFetch([tableResponse({})]).fetcher })
	/* 上一次已经把包换掉、只等前端刷新：重启不该把它抹成 idle。 */
	updates.store.write({ status: 'refresh-ui' })
	assert.equal(updates.reconcile().status, 'refresh-ui')

	/* 正常重启（运行版本与磁盘包一致）：不能凭空报「刷新界面」。 */
	const second = controller(t, { directory: dir, fetcher: scriptedFetch([tableResponse({})]).fetcher })
	second.store.write({ status: 'updated' })
	assert.equal(second.reconcile().status, 'updated')
})

test('reconcile marks an update that died mid-flight as failed, keeping the reason', async t => {
	const updates = controller(t, { directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher })
	updates.store.write({ status: 'updating' })
	assert.equal(updates.reconcile().status, 'failed')
	assert.equal(updates.snapshot().errorCode, 'interrupted')
})

test('reconcile on a clean first launch leaves idle alone', async t => {
	const updates = controller(t, { directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher })
	const state = updates.reconcile()
	assert.equal(state.status, 'idle')
	assert.equal(updates.snapshot().bundleVersion, '0.6.4')
})

test('reconciling twice is idempotent and never turns a restart prompt into a success', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.5', currentVersion: '0.6.4',
	})
	updates.store.write({ status: 'updating', pendingVersion: '0.6.5' })
	assert.equal(updates.reconcile().status, 'restart-required')
	assert.equal(updates.reconcile().status, 'restart-required', 'the second reconcile must not report the staged version as applied')
})

test('reconcile never believes a persisted version over the running one', async t => {
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.4', currentVersion: '0.6.4',
	})
	updates.store.write({ status: 'updated' })
	assert.equal(updates.snapshot().activeVersion, '0.6.4', 'the snapshot must report what actually runs')
})

test('an overlay that already took effect neither asks for a restart nor blocks the next update', async t => {
	/* overlay 成功之后的形态：运行时是 0.6.5，磁盘上的包还是 0.6.4。 */
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: oneCandidate().fetcher,
		runtimeUpdates: overlayStage(), installed: '0.6.4', currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'updated', stagedVersion: '0.6.5' })
	const state = updates.reconcile()
	assert.equal(state.status, 'updated')
	assert.equal(updates.snapshot().activeVersion, '0.6.5')

	/* 下一次发布 0.6.6 仍然可以被受理：overlay 领先磁盘包不是「等重启」。 */
	const next = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		runtimeUpdates: overlayStage(),
		installed: '0.6.4', currentVersion: '0.6.5',
	})
	next.store.write({ status: 'updated', stagedVersion: '0.6.5' })
	assert.equal((await next.requestApply()).ok, true)
	await next.settled()
	assert.equal(next.snapshot().status, 'updated')
})

/* ---------------- 历史 updated 必须与实跑版本一致 ---------------- */

test('a historical updated record never survives when the running version is different', async t => {
	/*
	 * 复核问题：历史 `updated / stagedVersion: 0.6.6` + 实跑 0.6.5（缓存被篡改、引导
	 * 换过或 overlay 被预过滤整个滤掉）时，磁盘与运行版本相等，旧对账原样保留 updated，
	 * 面板继续宣称 0.6.6 在跑。只有 `stagedVersion` 真的对上实跑版本才允许保留。
	 */
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'updated', stagedVersion: '0.6.6' })
	const state = updates.reconcile()
	assert.equal(state.status, 'rolled-back', 'a cache that claims 0.6.6 while 0.6.5 runs is a rollback')
	assert.equal(state.errorCode, 'rollback')
	assert.equal(updates.snapshot().activeVersion, '0.6.5')
	/* 只报事实，不永久拒绝：原因可能是引导换过，针对当前引导重新 stage 是合法的。 */
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).rejectedVersion, undefined)

	/* GET 也必须给出同一个结论（不能只在 reconcile 里纠正）。 */
	assert.equal(updates.snapshot().status, 'rolled-back')
})

test('a historical updated record whose staged version is running is kept', async t => {
	/* 对照：overlay 成功之后的形态，实跑版本与记录一致，updated 必须保留。 */
	const updates = controller(t, {
		directory: await tempDir(t), fetcher: scriptedFetch([tableResponse({})]).fetcher,
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'updated', stagedVersion: '0.6.5' })
	assert.equal(updates.reconcile().status, 'updated')
	assert.equal(updates.reconcile().status, 'updated', 'reconciling twice must stay stable')
})
