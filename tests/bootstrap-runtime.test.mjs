// 首启语义：失败必须传播。
//
// cordis 在 `apply()` resolve 之后才把插件 fiber 标成 active，DSH 也据此判断一次整包
// 安装是否成功。`apply()` 若把首启失败吞成 `void enqueue(...)`，fiber 照样 active、
// 桥却没监听，用户既没有新版本也没有旧版本。这里用真实 HTTP 服务验证
// 「起来了 = 真的能连上」「起不来 = 抛出」。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import test from 'node:test'

import { bootRuntime } from '../bootstrap-runtime.js'

/** 真起一个监听 0 端口的 HTTP 服务；返回可 `stop()` 的句柄。 */
async function listen(version, { fail = false } = {}) {
	if (fail) throw new Error(`${version} never listened`)
	const server = createServer((_req, res) => { res.writeHead(204); res.end() })
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const { port } = server.address()
	return {
		version, port,
		stop: () => new Promise(done => { server.closeAllConnections(); server.close(() => done()) }),
	}
}

/** 用真实 socket 打一下：能连上才算「桥真的在监听」。 */
function reachable(port) {
	return new Promise((resolve) => {
		const req = request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
			res.resume()
			res.on('end', () => resolve(true))
		})
		req.on('error', () => resolve(false))
		req.end()
	})
}

test('a runnable cached release becomes the live runtime and really listens', async t => {
	let current
	const booted = await bootRuntime({
		releases: [{ version: '0.6.5' }],
		bundled: { version: '0.6.4' },
		prepare: release => release,
		switchRuntime: async release => { current = await listen(release.version) },
		hasCurrent: () => Boolean(current),
		isStopped: () => false,
	})
	t.after(() => current?.stop())
	assert.equal(current.version, '0.6.5')
	assert.equal(await reachable(current.port), true, 'a successful boot must leave a reachable bridge')
	assert.equal(booted.stopped, false)
})

test('a cached release that will not listen falls back to the bundled runtime', async t => {
	let current
	const tried = []
	const booted = await bootRuntime({
		releases: [{ version: '0.6.5' }, { version: '0.6.4-cached' }],
		bundled: { version: '0.6.4' },
		prepare: release => release,
		switchRuntime: async (release) => {
			tried.push(release.version)
			/* 0.6.5 起不来；缓存里的 0.6.4-cached 也起不来；只有随包的能起。 */
			if (release.version === '0.6.4') current = await listen(release.version)
			else throw new Error(`${release.version} never listened`)
		},
		hasCurrent: () => Boolean(current),
		isStopped: () => false,
	})
	t.after(() => current?.stop())
	assert.deepEqual(tried, ['0.6.5', '0.6.4-cached', '0.6.4'])
	assert.equal(current.version, '0.6.4')
	assert.equal(booted.rolledBack, true)
	assert.equal(booted.rejected, '0.6.5', 'the first failure is the version to reject')
	/* 最后跑的是随包运行时、没有更旧的缓存可回退：previous 必须留空，别指向一个跑不起来的版本。 */
	assert.equal(booted.previous, undefined)
})

test('a runtime that cannot start at all propagates the failure instead of resolving', async () => {
	const failures = []
	await assert.rejects(
		bootRuntime({
			releases: [{ version: '0.6.5' }],
			bundled: { version: '0.6.4' },
			prepare: release => release,
			switchRuntime: async (release) => { throw new Error(`${release.version} never listened`) },
			hasCurrent: () => false,
			isStopped: () => false,
			log: message => failures.push(message),
		}),
		/Narwal bridge did not start/,
	)
	assert.deepEqual(failures, ['cached runtime 0.6.5 failed'])
})

test('a startup aborted by shutdown does not report a health claim', async () => {
	let stopped = false
	const result = await bootRuntime({
		releases: [{ version: '0.6.5' }],
		bundled: { version: '0.6.4' },
		prepare: release => release,
		switchRuntime: async () => { stopped = true; throw new Error('stopping') },
		hasCurrent: () => false,
		isStopped: () => stopped,
	})
	assert.equal(result.stopped, true)
})

/* ---------------- 回退事实必须写回自更新状态 ---------------- */

test('a cached overlay that fails to boot is reported to the update state, not just logged', async t => {
	/*
	 * 真实启动顺序：bootRuntime 先试缓存 overlay（起不来），回退到随包运行时，
	 * 然后把「被拒绝的版本 + 回退」交给 reportBoot → reconcile。
	 * 这是 index.js 的实际调用序列，只有一个入口不同：`createPluginUpdates` 用的是
	 * 真实实现，`bootRuntime` 用的是真实实现。
	 */
	const { createPluginUpdates } = await import('../plugin-updates.js')
	const { mkdtemp } = await import('node:fs/promises')
	const { tmpdir } = await import('node:os')
	const { join } = await import('node:path')
	const directory = await mkdtemp(join(tmpdir(), 'narwal-boot-reconcile-'))
	t.after(async () => { await (await import('node:fs/promises')).rm(directory, { recursive: true, force: true }) })

	let current
	const updates = createPluginUpdates({
		config: {}, directory, bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async () => new Response('', { status: 503 }),
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		/* 运行时版本按「真的在跑的那一版」读：契约要求，回退后必须由它反映。 */
		currentVersion: () => current?.version ?? '0.6.5',
	})

	/* 上次 overlay 成功过：状态里写着 updated + stagedVersion 0.6.6。 */
	updates.store.write({ status: 'updated', stagedVersion: '0.6.6' })

	const booted = await bootRuntime({
		releases: [{ version: '0.6.6' }],
		bundled: { version: '0.6.5' },
		prepare: release => release,
		switchRuntime: async (release) => {
			if (release.version === '0.6.6') throw new Error('the cached overlay never listened')
			current = await listen(release.version)
		},
		hasCurrent: () => Boolean(current),
		isStopped: () => false,
		log: () => {},
	})
	t.after(() => current?.stop())
	assert.equal(booted.rolledBack, true)
	assert.equal(booted.rejected, '0.6.6')
	assert.equal(current.version, '0.6.5')

	updates.reportBoot({ rejected: booted.rejected, rolledBack: booted.rolledBack })
	const state = updates.reconcile()
	/* 面板不能再宣称「已更新到 0.6.6」：跑的是 0.6.5。 */
	assert.notEqual(state.status, 'updated')
	assert.equal(state.status, 'rolled-back')
	const reported = updates.snapshot()
	assert.equal(reported.status, 'rolled-back')
	assert.equal(reported.activeVersion, '0.6.5')
	assert.equal(reported.errorCode, 'rollback')
	/* 被拒绝的版本已同步到状态：下一轮检查不会再拿它来试。 */
	const persisted = JSON.parse(await (await import('node:fs/promises')).readFile(updates.store.file, 'utf8'))
	assert.equal(persisted.rejectedVersion, '0.6.6')
})
