// 自更新卸载时，正在写的响应必须真的送达。
//
// 面板的 `apply` 要先拿到 202 才会去轮询状态；而 202 正是在「本插件被卸载」这一刻
// 发出去的。旧实现直接 `closeAllConnections()`，响应体还没写完就被砍掉，面板只看到
// 网络错误。这里用**真实 HTTP 服务 + 真实 socket** 复现：先让一个响应在途，再触发
// 卸载，验证连接不是立刻被掐断、响应能完整读完。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer, request } from 'node:http'
import test from 'node:test'

import { createResponseDrain } from '../http-teardown.js'

/** 用真实 `http-teardown.js` 建一个桥：只装门闩和慢响应，不牵进整个 DSH 上下文。 */
function createBridge() {
	const responses = createResponseDrain()
	const server = createServer((req, res) => {
		responses.track(req, res)
		/* 慢慢写：模拟 202 体还没发完就被要求卸载。 */
		res.writeHead(202, { 'content-type': 'application/json' })
		res.write('{"ok":true,')
		setTimeout(() => { try { res.end('"status":"updating"}') } catch { /* gone */ } }, 120)
	})
	let stopped = false
	return {
		server,
		responses,
		async listen() { await new Promise(done => server.listen(0, '127.0.0.1', done)); return server.address().port },
		dispose() {
			if (stopped) return Promise.resolve()
			stopped = true
			return new Promise((resolve) => {
				server.close(() => resolve())
				server.closeIdleConnections?.()
				void responses.drain().then(() => server.closeAllConnections?.())
			})
		},
	}
}

test('teardown waits for an in-flight response so the 202 actually arrives', async t => {
	const bridge = createBridge()
	const port = await bridge.listen()
	t.after(() => bridge.dispose())

	const body = new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: '/plugin-update', method: 'POST' }, (res) => {
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => resolve({ status: res.statusCode, text }))
		})
		req.on('error', reject)
		req.end('{"action":"apply"}')
	})

	await bridge.responses.nextArrival()
	/* 请求真的到了、响应还没写完：这就是卸载时最危险的那个瞬间。 */
	assert.equal(bridge.responses.pending(), 1)
	const closing = bridge.dispose()
	const result = await body
	await closing

	assert.equal(result.status, 202)
	assert.equal(result.text, '{"ok":true,"status":"updating"}', 'the 202 body must not be truncated by the teardown')
})

test('an idle bridge tears down immediately without waiting for the fallback timeout', async t => {
	const bridge = createBridge()
	const port = await bridge.listen()
	const started = Date.now()
	await bridge.dispose()
	/* 没有在写的响应：不该碰到 1s 兜底。 */
	assert.ok(Date.now() - started < 500, 'an idle teardown must not wait for the finish barrier')
	assert.equal(bridge.responses.pending(), 0)
	await assert.rejects(
		new Promise((resolve, reject) => {
			const req = request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, res => { res.resume(); resolve(res.statusCode) })
			req.on('error', reject)
			req.end()
		}),
	)
})

/* ---------------- 终审 #21：finish/close 双减与 writableEnded≠finish ---------------- */

/** 两个响应同时未写完时，卸载必须等**两个**都真正发完。 */
test('two in-flight 202s both arrive even though finish and close fire for each', async t => {
	const responses = createResponseDrain()
	const server = createServer((req, res) => {
		responses.track(req, res)
		res.writeHead(202, { 'content-type': 'application/json' })
		res.write('{"ok":true,')
		/* 第二个响应比第一个更晚写完：bool 双事件会提前放行第一个结算。 */
		const delay = req.url === '/second' ? 260 : 120
		setTimeout(() => { try { res.end('"status":"updating"}') } catch { /* gone */ } }, delay)
	})
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => new Promise(done => server.close(done)))
	const { port } = server.address()

	const read = path => new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path, method: 'POST', agent: false }, (res) => {
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => resolve({ status: res.statusCode, text }))
		})
		req.on('error', reject)
		req.end('{"action":"apply"}')
	})

	const first = read('/first')
	const second = read('/second')
	await responses.nextArrival()
	/* 两个请求都到齐才卸载：这才是「两个都还在写」的真实窗口。 */
	while (responses.pending() < 2) await new Promise(done => setImmediate(done))

	/*
	 * 与 `impl.js` 的 `closeServer()` 同序：close 的回调要等所有连接消失才会响，
	 * 所以 drain 与 closeAll 必须在同一个 Promise 里并行推进，不能串行 await。
	 */
	const closing = new Promise((resolve) => {
		server.close(() => resolve())
		server.closeIdleConnections?.()
		void responses.drain().then(() => server.closeAllConnections?.())
	})
	const bodies = await Promise.all([first, second])
	await closing

	assert.deepEqual(bodies.map(body => body.status), [202, 202])
	for (const body of bodies) assert.equal(body.text, '{"ok":true,"status":"updating"}', 'neither 202 may be truncated')
})

/** `end()` 之后、真正刷出去之前必须有门闩：判据是 `writableFinished`，不是 `writableEnded`。 */
test('the drain waits for writableFinished, not merely writableEnded', async () => {
	const response = new EventEmitter()
	let finished = false
	Object.defineProperty(response, 'writableEnded', { get: () => true })
	Object.defineProperty(response, 'writableFinished', { get: () => finished })
	response.destroyed = false
	const responses = createResponseDrain({ graceMs: 5_000 })
	responses.track({}, response)
	assert.equal(responses.pending(), 1)

	let drained = false
	const draining = responses.drain().then(() => { drained = true })
	await new Promise(done => setImmediate(done))
	assert.equal(drained, false, 'end() alone is not enough: the bytes may still be in flight')

	finished = true
	response.emit('finish')
	await draining
	assert.equal(drained, true)
})

/**
 * 一个响应重复到达 finish/close 只能结算一次。
 *
 * 真实时序：drain 开始时 A、B 都还没写完，于是两者都挂上了 finish+close 监听。
 * A 随后先 finish、再 close —— 若两次都扣减计数，等待会在 B 还写着的时候放行。
 */
test('duplicate finish and close events settle a response exactly once', async () => {
	const responses = createResponseDrain({ graceMs: 5_000 })
	const make = () => {
		const res = new EventEmitter()
		res.writableEnded = false
		res.writableFinished = false
		res.destroyed = false
		return res
	}
	const first = make()
	const second = make()
	responses.track({}, first)
	responses.track({}, second)

	let drained = false
	const draining = responses.drain().then(() => { drained = true })
	await new Promise(done => setImmediate(done))

	/* A 写完了：finish 与 close 会先后到达，但只算一次。 */
	first.writableEnded = true
	first.writableFinished = true
	first.emit('finish')
	first.emit('close')
	await new Promise(done => setImmediate(done))
	assert.equal(drained, false, 'B is still writing: a double decrement would release the drain too early')

	second.writableEnded = true
	second.writableFinished = true
	second.emit('finish')
	await draining
	assert.equal(drained, true)
	assert.equal(responses.pending(), 0)
})

/**
 * 第二条**已建立的 keep-alive 连接**上还有一个没写完的 202。
 * 生产顺序是 close → idle → drain → closeAll；若 drain 因为双减而提前放行，
 * 这条 socket 上的第二个 202 就会被 `closeAllConnections()` 掐成 ECONNRESET。
 */
test('a second 202 on an established keep-alive socket survives the teardown', async t => {
	const responses = createResponseDrain({ graceMs: 2_000 })
	const server = createServer((req, res) => {
		responses.track(req, res)
		res.writeHead(202, { 'content-type': 'application/json' })
		res.write('{"ok":true,')
		setTimeout(() => { try { res.end('"status":"updating"}') } catch { /* gone */ } }, req.url === '/second' ? 200 : 20)
	})
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections?.(); return new Promise(done => server.close(done)) })
	const { port } = server.address()

	/* 单 socket 的 keep-alive agent：第二个请求必然复用第一条连接。 */
	const { Agent } = await import('node:http')
	const agent = new Agent({ keepAlive: true, maxSockets: 1 })
	t.after(() => agent.destroy())
	const read = path => new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path, method: 'POST', agent }, (res) => {
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => resolve({ status: res.statusCode, text }))
		})
		req.on('error', reject)
		req.end('{"action":"apply"}')
	})

	const first = await read('/first')
	assert.equal(first.text, '{"ok":true,"status":"updating"}')

	/* 第二个 202 已经在这条连接上发出、还没写完：此刻开始卸载。 */
	const second = read('/second')
	while (responses.pending() < 1) await new Promise(done => setImmediate(done))
	const closing = new Promise((resolve) => {
		server.close(() => resolve())
		server.closeIdleConnections?.()
		void responses.drain().then(() => server.closeAllConnections?.())
	})
	const body = await second
	await closing
	assert.equal(body.status, 202)
	assert.equal(body.text, '{"ok":true,"status":"updating"}', 'the second 202 must not be reset by the teardown')
})
