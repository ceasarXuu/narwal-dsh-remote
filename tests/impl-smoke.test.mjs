// 真实 `impl.js` 起停冒烟：桥必须真的监听、真的能应答、真的能干净卸载。
//
// 复核的核心是「桥没监听却报 applied」。这里直接 `start()` 真实运行时（带最小 ctx 桩），
// 用真实 socket 确认端点可用，再 `stop()` 确认卸载能落地（含响应门闩）。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { maidHostFixture } from './helpers/maid-host-fixture.mjs'

/**
 * impl.js 会按 `NARWAL_PROFILE_HOME` 落状态目录：必须在 import 之前指到临时目录。
 *
 * 这个目录在**模块求值时**就建好了（早于任何用例），只能靠模块级 `after()` 回收。
 * 清理必须用它**自己**的路径，不能读 `process.env`：`tests/index.js` 会在同一进程里
 * 依次导入多个 `*.test.mjs`，后导入的文件会覆盖这个环境变量，读 env 就会删错对象、
 * 把自己的目录留下（这正是以前每跑一次全套就漏一个 `narwal-impl-smoke-*` 的原因）。
 */
const PROFILE_HOME = mkdtempSync(join(tmpdir(), 'narwal-impl-smoke-'))
process.env.NARWAL_PROFILE_HOME = PROFILE_HOME
after(() => { rmSync(PROFILE_HOME, { recursive: true, force: true }) })

/** 借一个空闲端口：监听 0 拿到号后立刻放掉，再交给被测运行时。 */
async function freePort() {
	const server = createServer()
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const { port } = server.address()
	await new Promise(done => server.close(done))
	return port
}

function statusOf(port) {
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: '/stats', method: 'GET' }, (res) => {
			res.resume()
			res.on('end', () => resolve(res.statusCode))
		})
		req.on('error', reject)
		req.end()
	})
}

test('the real runtime listens, answers, and stops cleanly', async t => {
	const port = await freePort()
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	const handle = await start(maid.ctx, { ...maid.config, port }, { ...maid.runtime, ws, updates: null })
	t.after(() => handle.stop())

	assert.equal(await statusOf(port), 200, 'a runtime that resolved must really be listening')

	await handle.stop()
	/* 卸载之后端口必须真的关掉，否则下一次热切换会撞端口。 */
	await assert.rejects(statusOf(port))
})

test('a runtime that cannot bind rejects instead of resolving', async t => {
	const port = await freePort()
	/* 先占住端口：真实运行时绑定失败必须抛出，而不是「起不来但看着成功」。 */
	/* 必须同样绑到 0.0.0.0：macOS 上 127.0.0.1 与 0.0.0.0 不冲突。 */
	const blocker = createServer()
	await new Promise(done => blocker.listen(port, '0.0.0.0', done))
	t.after(() => new Promise(done => blocker.close(done)))

	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	await assert.rejects(start(maid.ctx, { ...maid.config, port }, { ...maid.runtime, ws }), { code: 'EADDRINUSE' })
	assert.equal(maid.ctx.get('maidConversation'), undefined, 'failed bridge bind disposes the just-started Maid fiber')
})
