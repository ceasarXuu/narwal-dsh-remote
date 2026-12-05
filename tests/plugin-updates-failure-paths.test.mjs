// 真实失败路径：stage() 真的抛错时，控制器必须收敛成 failed，HTTP 层必须给出明确
// 错误，并且**不能留下未处理的 rejection**。
//
// 这里刻意不桩 `stage()` 的返回值（那只能验证「返回 null」这一种分支）。被测的是
// `runtime-updates.js` 的真实代码路径：registry 404、网络错误、摘要不符——三条都会
// throw，而 `bridge-panel.js` 的 `/plugin-update` 分流在通用 try/catch 之前，历史
// 上正是一次 throw 让请求悬挂、状态却停在 available。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import test from 'node:test'

import { createPluginUpdates } from '../plugin-updates.js'
import { createRuntimeUpdates } from '../runtime-updates.js'
import {
	buildRepoRelease, jsonResponse, sha512Integrity, table, tempDir,
} from './helpers/updates-fixtures.mjs'

const PACKAGE = 'narwal-dsh-remote'
const METADATA = `https://registry.npmjs.org/${PACKAGE}/0.6.6`
const TARBALL = `https://registry.npmjs.org/${PACKAGE}/-/${PACKAGE}-0.6.6.tgz`

/** 捕获未处理的 rejection，用例结束时断言一条都没有。 */
function unhandledRejections(t) {
	const seen = []
	const hook = (reason) => { seen.push(reason) }
	process.on('unhandledRejection', hook)
	t.after(() => process.off('unhandledRejection', hook))
	/* 让所有已排队的微任务与事件跑完，再交给调用方检查。 */
	return async () => {
		await new Promise(done => setImmediate(done))
		await new Promise(done => setImmediate(done))
		return seen
	}
}

/** 兼容表 + registry 的组合桩：表永远给出 0.6.6，registry 的行为由 `registry` 决定。 */
function releaseFetch(registry, calls = []) {
	return async (url) => {
		const target = String(url)
		calls.push(target)
		if (target.includes('plugin-compat.json')) {
			return table({ latest: '0.6.6', compatible: ['0.6.6'] })
		}
		return registry(target)
	}
}

/** 真起一个只处理 `/plugin-update` 的桥，用真实 socket 打请求。 */
async function panelServer(t, updates) {
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const panel = {
		stopping: false, updates,
		ctx: { logger: () => ({ info() {}, warn() {} }) },
		log: { info() {}, warn() {} },
		store: { dir: await tempDir(t), list: () => [] },
		devices: new Map(), traffic: { snapshot: () => ({}) },
		hostLabel: () => 'failure-panel', findToken: () => null, config: {},
	}
	const server = createServer((req, res) => { void handlePanelRequest(panel, req, res) })
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
	return { port: server.address().port, panel }
}

function call(port, { method = 'GET', payload } = {}) {
	return new Promise((resolve, reject) => {
		const body = payload === undefined ? undefined : JSON.stringify(payload)
		const req = request({
			host: '127.0.0.1', port, path: '/plugin-update', method,
			headers: {
				host: '127.0.0.1', connection: 'close',
				...(body !== undefined && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
			},
		}, (res) => {
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => {
				let json = null
				try { json = text ? JSON.parse(text) : null } catch { /* 截断响应按 null 处理 */ }
				resolve({ status: res.statusCode, json, text })
			})
		})
		req.on('error', reject)
		req.end(body)
	})
}

/** 装配真实的控制器 + 真实 stage()。 */
async function updateFixture(t, registry, calls = []) {
	const dir = await tempDir(t)
	const stateDir = await tempDir(t)
	const fetcher = releaseFetch(registry, calls)
	const updates = createPluginUpdates({
		config: {}, directory: stateDir, bundledVersion: '0.6.5', log: () => {},
		fetcher,
		runtimeUpdates: createRuntimeUpdates(dir, '0.6.5', fetcher),
		activate: async () => {},
		restore: async () => {},
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	return updates
}

/* ---------------- 三条真实失败路径 ---------------- */

test('a registry 404 converges to failed with a stable error code and no unhandled rejection', async t => {
	const drain = unhandledRejections(t)
	const calls = []
	const updates = await updateFixture(t, async (url) => {
		if (url === METADATA) return new Response('not found', { status: 404 })
		throw new Error(`unexpected download ${url}`)
	}, calls)
	const { port } = await panelServer(t, updates)

	const result = await call(port, { method: 'POST', payload: { action: 'apply' } })
	assert.equal(result.status, 409, 'a failed stage is not an accepted transaction')
	assert.equal(result.json.ok, false)
	assert.equal(result.json.error, 'download-failed')
	/* 状态必须真的收敛，而不是停在 available 让用户反复点同一个失败。 */
	assert.equal(result.json.state.status, 'failed')
	assert.equal(result.json.state.errorCode, 'download-failed')
	assert.equal(result.json.state.candidateVersion, null)

	const polled = await call(port)
	assert.equal(polled.status, 200)
	assert.equal(polled.json.status, 'failed')
	assert.equal(polled.json.errorCode, 'download-failed')
	assert.deepEqual(await drain(), [], 'a 404 must not leak an unhandled rejection')
	/* 表是有效的（只是那一版下不下来）：绝不能因此回退到 npm 的 latest。 */
	assert.equal(
		calls.some(url => url.endsWith(`/${PACKAGE}/latest`)),
		false,
		'a valid table that names the candidate never falls back to npm latest',
	)
})

test('a network error during the download converges to failed and keeps the bridge alive', async t => {
	const drain = unhandledRejections(t)
	const updates = await updateFixture(t, async () => {
		throw new TypeError('fetch failed')
	})
	const { port } = await panelServer(t, updates)

	const result = await call(port, { method: 'POST', payload: { action: 'apply' } })
	assert.equal(result.status, 409)
	assert.equal(result.json.error, 'download-failed')
	assert.equal(result.json.state.status, 'failed')
	assert.equal(result.json.state.errorCode, 'download-failed')

	/* 桥必须还能应答别的请求：一次网络失败不该把端点带走。 */
	const after = await call(port)
	assert.equal(after.status, 200)
	assert.equal(after.json.status, 'failed')
	assert.deepEqual(await drain(), [], 'a network error must not leak an unhandled rejection')
})

test('an archive whose digest does not match converges to failed/integrity', async t => {
	const drain = unhandledRejections(t)
	const release = await buildRepoRelease({ version: '0.6.6' })
	/* 元数据声明的摘要与真实归档不符：下载成功、校验失败。 */
	const integrity = await sha512Integrity(Buffer.from('some other bytes'))
	const updates = await updateFixture(t, async (url) => {
		if (url === METADATA) {
			return jsonResponse({ name: PACKAGE, version: '0.6.6', dist: { tarball: TARBALL, integrity } })
		}
		if (url === TARBALL) return new Response(release.archive, { status: 200 })
		throw new Error(`unexpected download ${url}`)
	})
	const { port } = await panelServer(t, updates)

	const result = await call(port, { method: 'POST', payload: { action: 'apply' } })
	assert.equal(result.status, 409)
	assert.equal(result.json.error, 'integrity')
	assert.equal(result.json.state.status, 'failed')
	assert.equal(result.json.state.errorCode, 'integrity')
	/* 校验失败绝不能留下一个可加载的 overlay。 */
	assert.deepEqual(updates.snapshot().candidateVersion, null)
	assert.deepEqual(await drain(), [], 'an integrity failure must not leak an unhandled rejection')
})

test('a truncated or hostile metadata response is refused as untrusted, not accepted', async t => {
	const drain = unhandledRejections(t)
	const updates = await updateFixture(t, async (url) => {
		if (url === METADATA) {
			/* tarball 指向别处：元数据不可信。 */
			return jsonResponse({ name: PACKAGE, version: '0.6.6', dist: { tarball: 'https://evil.example/x.tgz', integrity: `sha512-${'A'.repeat(86)}==` } })
		}
		throw new Error(`unexpected download ${url}`)
	})
	const { port } = await panelServer(t, updates)
	const result = await call(port, { method: 'POST', payload: { action: 'apply' } })
	assert.equal(result.status, 409)
	assert.equal(result.json.error, 'untrusted-archive')
	assert.equal(result.json.state.status, 'failed')
	assert.deepEqual(await drain(), [])
})

/* ---------------- 无缓存 + 表 503：不许报「已是最新」 ---------------- */

test('a manual instruction with no cache and a 503 table fails instead of claiming up-to-date', async t => {
	/*
	 * 复核问题：持久状态停在 manual（等用户去 DSH 安装），此时发布渠道 503 且本地
	 * 没有任何缓存。旧逻辑把它当作「表里没有这一版」报成 up-to-date/null——那是在
	 * 宣称一个没有任何来源支撑的结论，用户会以为更新已被撤销。
	 */
	const stateDir = await tempDir(t)
	const updates = createPluginUpdates({
		config: {}, directory: stateDir, bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async () => new Response('', { status: 503 }),
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'manual', manualVersion: '0.6.6', candidateVersion: '0.6.6' })
	await updates.check(true)
	const state = updates.snapshot()
	assert.equal(state.status, 'failed', 'an unavailable source is not a confirmed "no update"')
	assert.equal(state.errorCode, 'source-npm-latest')
	/* 指引已经不可信：必须一起清掉，别继续让用户去装一个没人担保的版本。 */
	assert.equal(state.manualVersion, null)
	assert.equal(state.candidateVersion, null)
})

test('a manual instruction the table no longer lists still falls back to up-to-date', async t => {
	/* 对照：表**确认**这一版已撤下时，退回 up-to-date 是正确答案。 */
	const updates = createPluginUpdates({
		config: {}, directory: await tempDir(t), bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async () => table({ latest: '0.6.5', compatible: ['0.6.5'] }),
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'manual', manualVersion: '0.6.6', candidateVersion: '0.6.6' })
	await updates.check(true)
	assert.equal(updates.snapshot().status, 'up-to-date')
})

/* ---------------- 生产转移：外部落盘 ---------------- */

test('GET alone derives restart-required when DSH lands a newer package while the old code runs', async t => {
	/*
	 * 复核问题：外部落盘模拟 installed=0.6.6、active=0.6.5 且旧桥继续跑时，旧实现只有
	 * 启动期 reconcile 才会进入 restart-required。运行期轮询必须自己推导出来。
	 */
	const stateDir = await tempDir(t)
	let installed = '0.6.5'
	const updates = createPluginUpdates({
		config: {}, directory: stateDir, bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async () => table({ latest: '0.6.6', compatible: ['0.6.6'] }),
		readManifest: () => JSON.stringify({ version: installed }),
		currentVersion: '0.6.5',
	})
	/* 用户此前收到过 manual 指引：这是真实生产里的前置状态。 */
	updates.store.write({ status: 'manual', manualVersion: '0.6.6', candidateVersion: '0.6.6' })

	/* DSH 把整包落盘了，进程还在跑旧代码。 */
	installed = '0.6.6'
	const { port } = await panelServer(t, updates)
	const polled = await call(port)
	assert.equal(polled.json.status, 'restart-required')
	assert.equal(polled.json.manualVersion, null)
	assert.equal(polled.json.stagedVersion, '0.6.6')

	/* 检查也必须给出同一个结论，不能退回 manual。 */
	await updates.check(true)
	assert.equal(updates.snapshot().status, 'restart-required')
})

test('a routine check after the package landed keeps asking for the restart', async t => {
	let installed = '0.6.5'
	const updates = createPluginUpdates({
		config: {}, directory: await tempDir(t), bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async () => table({ latest: '0.6.6', compatible: ['0.6.6'] }),
		readManifest: () => JSON.stringify({ version: installed }),
		currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'manual', manualVersion: '0.6.6' })
	installed = '0.6.6'
	await updates.check(true)
	assert.equal(updates.snapshot().status, 'restart-required')
	/* 重启完成：两端一致，提示必须消失。 */
	installed = '0.6.5'
})

/* ---------------- npm 后备不得宣称「兼容表已证实最新」 ---------------- */

test('an npm fallback equal to the running version does not wash away a pending manual instruction', async t => {
	/*
	 * 复核问题：兼容表 503 + 本地无缓存 + npm `latest` 恰好等于当前版本时，旧逻辑
	 * 把 npm 的「没有更高版本」当成兼容表证实的「已是最新」，于是把一条仍在等用户
	 * 去 DSH 安装的 `manual` 指引洗成 `up-to-date`。表从头到尾没被读到过，
	 * 这条结论没有任何来源。
	 */
	const updates = createPluginUpdates({
		config: {}, directory: await tempDir(t), bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async (url) => (String(url).includes('plugin-compat.json')
			? new Response('', { status: 503 })
			: jsonResponse({ name: PACKAGE, version: '0.6.5' })),
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'manual', manualVersion: '0.6.6', candidateVersion: '0.6.6' })
	await updates.check(true)
	const state = updates.snapshot()
	assert.equal(state.status, 'failed', 'an unverified npm answer is not a confirmed "no update"')
	assert.equal(state.errorCode, 'source-npm-latest')
})

test('an npm fallback newer than the running version is still a usable candidate', async t => {
	/* 对照：表不可用但 npm 确实有更高版本时，允许用它当候选。 */
	const updates = createPluginUpdates({
		config: {}, directory: await tempDir(t), bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async (url) => (String(url).includes('plugin-compat.json')
			? new Response('', { status: 503 })
			: jsonResponse({ name: PACKAGE, version: '0.6.6' })),
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	assert.equal(await updates.check(true), '0.6.6')
	assert.equal(updates.snapshot().status, 'available')
})
