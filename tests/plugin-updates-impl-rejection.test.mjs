// 真实 `impl.js` 上的自更新端点：未处理的 rejection 不得逃出请求处理。
//
// 复核实证：`bridge-panel.js` 把 `/plugin-update` 分流写在通用 try/catch **之前**，
// 而生产 `impl.js` 是 `void handlePanelRequest(...)`——没有 catch。一旦
// `runtimeUpdates.stage()` 抛错（404 / 网络 / 完整性），这里就会产生一条未处理的
// rejection：有全局 handler 时请求悬挂，没有时进程退出，而状态还停在 available。
//
// 这个用例起的是**真实 impl.js**（真 HTTP 服务、真 socket），不是转发桩。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { createPluginUpdates } from '../plugin-updates.js'
import { createRuntimeUpdates } from '../runtime-updates.js'
import { table } from './helpers/updates-fixtures.mjs'
import { maidHostFixture } from './helpers/maid-host-fixture.mjs'

/**
 * impl.js 会按 `NARWAL_PROFILE_HOME` 落状态目录：必须在 import 之前指到临时目录。
 *
 * 模块求值时建的目录只能靠模块级 `after()` 回收。清理用它**自己**的常量：
 * `tests/index.js` 在同一进程里依次导入多个用例文件，后导入的会覆盖这个环境变量，
 * 读 env 就会删错对象并把自己的目录留下。
 */
const PROFILE_HOME = mkdtempSync(join(tmpdir(), 'narwal-impl-updates-'))
process.env.NARWAL_PROFILE_HOME = PROFILE_HOME
after(() => { rmSync(PROFILE_HOME, { recursive: true, force: true }) })

async function freePort() {
	const server = createServer()
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const { port } = server.address()
	await new Promise(done => server.close(done))
	return port
}

function post(port, payload) {
	return new Promise((resolve, reject) => {
		const body = JSON.stringify(payload)
		const req = request({
			host: '127.0.0.1', port, path: '/plugin-update', method: 'POST',
			headers: {
				host: '127.0.0.1', connection: 'close',
				'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
			},
		}, (res) => {
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => {
				let json = null
				try { json = text ? JSON.parse(text) : null } catch { /* 截断响应按 null 处理 */ }
				resolve({ status: res.statusCode, json })
			})
		})
		/* 请求悬挂时不挂住整轮测试：超时就是失败。 */
		req.setTimeout(5_000, () => req.destroy(new Error('the update endpoint hung')))
		req.on('error', reject)
		req.end(body)
	})
}

/**
 * 起一个真实的 impl.js 桥，并注入一个会用真实 stage() 抛错的控制器。
 * @param registry 决定 registry 侧的行为（404 / 网络错误 / 摘要不符）。
 */
async function liveBridge(t, registry) {
	/* 每轮一个 state + cache 目录：用例结束时必须真的删掉，否则全套每跑一次漏两个。 */
	const stateDir = mkdtempSync(join(tmpdir(), 'narwal-impl-state-'))
	const cacheDir = mkdtempSync(join(tmpdir(), 'narwal-impl-cache-'))
	t.after(() => { rmSync(stateDir, { recursive: true, force: true }) })
	t.after(() => { rmSync(cacheDir, { recursive: true, force: true }) })
	const fetcher = async (url) => {
		const target = String(url)
		if (target.includes('plugin-compat.json')) return table({ latest: '0.6.6', compatible: ['0.6.6'] })
		return registry(target)
	}
	const updates = createPluginUpdates({
		config: {}, directory: stateDir, bundledVersion: '0.6.5', log: () => {},
		fetcher,
		runtimeUpdates: createRuntimeUpdates(cacheDir, '0.6.5', fetcher),
		activate: async () => {},
		restore: async () => {},
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	const port = await freePort()
	const { start } = await import('../impl.js')
	const ws = await import('ws')
	const maid = await maidHostFixture(t)
	const handle = await start(maid.ctx, { ...maid.config, port }, { ...maid.runtime, ws, updates })
	t.after(() => handle.stop())
	return { port, updates }
}

test('a stage() failure inside the real impl bridge answers 409 instead of hanging', async t => {
	const seen = []
	const hook = (reason) => { seen.push(reason) }
	process.on('unhandledRejection', hook)
	t.after(() => process.off('unhandledRejection', hook))

	const { port, updates } = await liveBridge(t, async (url) => {
		if (String(url).includes('/0.6.6')) return new Response('not found', { status: 404 })
		throw new Error(`unexpected download ${url}`)
	})

	const result = await post(port, { action: 'apply' })
	assert.equal(result.status, 409, 'a failed stage must answer, not hang the request')
	assert.equal(result.json.ok, false)
	assert.equal(result.json.error, 'download-failed')
	assert.equal(result.json.state.status, 'failed')
	assert.equal(result.json.state.errorCode, 'download-failed')

	/* 桥必须还活着：再打一次 GET 仍然能拿到收敛后的状态。 */
	const polled = await new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: '/plugin-update', method: 'GET', headers: { host: '127.0.0.1', connection: 'close' } }, (res) => {
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }))
		})
		req.on('error', reject)
		req.end()
	})
	assert.equal(polled.status, 200)
	assert.equal(polled.json.status, 'failed')
	assert.equal(updates.snapshot().errorCode, 'download-failed')

	/* 给事件循环两拍，任何迟到的 rejection 都会在这里被捕获。 */
	await new Promise(done => setImmediate(done))
	await new Promise(done => setImmediate(done))
	assert.deepEqual(seen, [], 'the production request path must not leak an unhandled rejection')
})

test('a network failure inside the real impl bridge stays a bounded failure', async t => {
	const seen = []
	const hook = (reason) => { seen.push(reason) }
	process.on('unhandledRejection', hook)
	t.after(() => process.off('unhandledRejection', hook))

	const { port } = await liveBridge(t, async () => { throw new TypeError('fetch failed') })
	const result = await post(port, { action: 'apply' })
	assert.equal(result.status, 409)
	assert.equal(result.json.error, 'download-failed')
	await new Promise(done => setImmediate(done))
	assert.deepEqual(seen, [])
})

test('a check keeps the bridge serving after a failed apply on the same connection', async t => {
	const { port } = await liveBridge(t, async () => { throw new TypeError('offline') })
	/* 先让一次 apply 失败，再确认同一个桥仍然能回答常规请求。 */
	assert.equal((await post(port, { action: 'apply' })).status, 409)
	const result = await post(port, { action: 'check' })
	assert.equal(result.status, 200)
	assert.equal(result.json.status, 'available')
})
