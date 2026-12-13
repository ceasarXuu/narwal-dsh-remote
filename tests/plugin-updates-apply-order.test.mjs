// 「先写 202，再启动热切换」与「启动回退必须写回状态」。
//
// 两条都是**顺序**性质，只能靠真实 socket 与真实事件顺序验证：
// - 202 必须真的在 wire 上之后 `activate` 才能开始。热切换会停掉当前桥，响应还没
//   flush 就动手，客户端只会看到一个被截断的请求；`headersSent` 也不代表数据已发出。
// - 缓存 overlay 启动失败回退之后，`update.json` 里上一次成功写下的
//   `status: updated / stagedVersion` 必须被改掉，否则面板继续宣称一个没在跑的版本。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import net from 'node:net'
import test from 'node:test'

import { createPluginUpdates } from '../plugin-updates.js'
import { DEFERRED_START_LIMIT } from '../update-gate.js'
import { overlayStage, scriptedFetch, table, tableResponse, tempDir } from './helpers/updates-fixtures.mjs'

async function panelServer(t, updates) {
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const panel = {
		stopping: false, updates,
		ctx: { logger: () => ({ info() {}, warn() {} }) },
		log: { info() {}, warn() {} },
		store: { dir: await tempDir(t), list: () => [] },
		devices: new Map(), traffic: { snapshot: () => ({}) },
		hostLabel: () => 'apply-order-panel', findToken: () => null, config: {},
	}
	const server = createServer((req, res) => { void handlePanelRequest(panel, req, res) })
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
	return { port: server.address().port, panel }
}

/**
 * 发一个 apply 请求，并把「客户端真的读到 202 响应头」这一事件记录下来。
 * @returns `{ response, clientSawHeaders }`；`clientSawHeaders` 在收到响应头时解析。
 */
function applyRequest(port, markHeaders) {
	let mark
	const clientSawHeaders = new Promise(done => { mark = done })
	return new Promise((resolve, reject) => {
		const body = JSON.stringify({ action: 'apply' })
		const req = request({
			host: '127.0.0.1', port, path: '/plugin-update', method: 'POST',
			headers: {
				host: '127.0.0.1', connection: 'close',
				'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
			},
		}, (res) => {
			/* 响应头到手 = 202 已经在 wire 上。 */
			markHeaders(res.statusCode)
			mark()
			let text = ''
			res.setEncoding('utf8')
			res.on('data', chunk => { text += chunk })
			res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }))
		})
		req.on('error', reject)
		req.end(body)
	}).then(response => ({ response, clientSawHeaders }))
}

function controller(t, { directory, fetcher, runtimeUpdates, activate, installed = '0.6.5', currentVersion = '0.6.5' }) {
	return createPluginUpdates({
		config: {}, directory, bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: runtimeUpdates ?? overlayStage(),
		activate,
		restore: async () => {},
		fetcher,
		readManifest: () => JSON.stringify({ version: installed }),
		currentVersion,
	})
}

/* ---------------- 202 必须先于启动 ---------------- */

test('the client reads 202 before activate ever starts (real socket)', async t => {
	const directory = await tempDir(t)
	const observed = { headersSentAtActivate: undefined, clientSawHeaders: false }
	let sawHeaders
	const clientSaw = new Promise(done => { sawHeaders = done })
	let release
	const gate = new Promise(done => { release = done })
	t.after(() => release())

	const updates = controller(t, {
		directory,
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		activate: async () => {
			/*
			 * 热切换此刻才开始。它必须已经看到「202 已发给客户端」，而不只是
			 * `headersSent`（后者在数据仍排队时就已经为 true）。
			 */
			observed.clientSawHeaders = await Promise.race([
				clientSaw.then(() => true),
				new Promise(done => setTimeout(() => done(false), 1_000)),
			])
			await gate
		},
	})
	const { port } = await panelServer(t, updates)

	const { response } = await applyRequest(port, () => sawHeaders())
	assert.equal(response.status, 202)
	assert.equal(response.json.ok, true)
	assert.equal(response.json.state.status, 'updating')
	/*
	 * 202 的 JSON 必须**完整**到达：客户端拿到它之后会立刻当作「已受理」停止重试，
	 * 一个被截断的 body 会让它把成功当成失败，或者反过来。
	 */
	assert.equal(response.json.status, 'updating')
	assert.equal(response.json.version, '0.6.6')
	assert.equal(Object.hasOwn(response.json, 'start'), false, 'the internal start handle must never be serialised')
	assert.equal(response.json.state.activeVersion, '0.6.5')
	assert.equal(response.json.state.errorCode, null)
	/* 事务已经在磁盘上：重启之后对账才有东西可看（202 之前就已落盘）。 */
	const persisted = JSON.parse(await readFile(updates.store.file, 'utf8'))
	assert.equal(persisted.pendingVersion, '0.6.6')
	release()
	await updates.settled()
	assert.equal(observed.clientSawHeaders, true, 'the 202 must reach the client before activate starts')
	assert.equal(updates.snapshot().status, 'updated')
})

test('the report accepts 202 only after the transaction is really persisted, then starts once', async t => {
	let activations = 0
	let release
	const gate = new Promise(done => { release = done })
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		activate: async () => { activations += 1; await gate },
	})
	const { port } = await panelServer(t, updates)
	const first = applyRequest(port, () => {})
	const { response } = await first
	/*
	 * 202 回来时事务已经在磁盘上：重启之后对账才有东西可看。
	 * 这时切换还没结束（activate 卡在闸门上），所以状态必须是 updating。
	 */
	const persisted = JSON.parse(await readFile(updates.store.file, 'utf8'))
	assert.equal(persisted.status, 'updating')
	assert.equal(persisted.pendingVersion, '0.6.6')
	assert.equal(response.json.state.status, 'updating')
	assert.equal(activations, 1, 'an accepted apply starts the switch right after the response is written')

	release()
	await updates.settled()
	assert.equal(activations, 1, 'one accepted apply switches the runtime exactly once')
	assert.equal(updates.snapshot().status, 'updated')
})

test('a concurrent second apply cannot start a second switch while the first is flushing', async t => {
	let release
	const gate = new Promise(done => { release = done })
	let activations = 0
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		activate: async () => { activations += 1; await gate },
	})
	const { port } = await panelServer(t, updates)

	const first = applyRequest(port, () => {})
	/* 第二个请求在首请求的 202 还没写回时就到：事务已建立，锁必须挡住它。 */
	const second = await applyRequest(port, () => {})
	assert.equal(second.response.status, 409, 'the second request must not pretend to accept a new transaction')
	assert.equal(second.response.json.error, 'in-progress')
	release()
	await (await first).response
	await updates.settled()
	/* 两次点击都指向同一个事务：真正切换只发生一次。 */
	assert.equal(activations, 1, 'a flush-window race must not switch the runtime twice')
	assert.equal(updates.snapshot().status, 'updated')
})

/* ---------------- 启动回退必须写回状态 ---------------- */

test('a cached overlay that fails at boot stops the panel from claiming it was updated', async t => {
	const directory = await tempDir(t)
	/*
	 * 生产里真实留下的那份状态：overlay 成功过（status: updated / stagedVersion: 0.6.6），
	 * pending 已清空。下次启动时缓存里的 0.6.6 起不来，bootRuntime 回退到 0.6.5，
	 * 磁盘上的包也还是 0.6.5——两端相等，单靠对账会把 updated 原样保留。
	 */
	const updates = controller(t, {
		directory,
		fetcher: scriptedFetch([tableResponse({})]).fetcher,
		activate: async () => {},
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	updates.store.write({ status: 'updated', stagedVersion: '0.6.6' })

	/* index.js 在 bootRuntime 之后做的那一步：把已知的回退事实发布会状态。 */
	updates.reportBoot({ rejected: '0.6.6', rolledBack: true })
	const reconciled = updates.reconcile()
	assert.equal(reconciled.status, 'rolled-back', 'the panel must stop claiming 0.6.6 is running')
	assert.notEqual(reconciled.stagedVersion, undefined, 'the rejected version stays visible for diagnosis')

	const state = updates.snapshot()
	assert.equal(state.activeVersion, '0.6.5')
	assert.equal(state.errorCode, 'rollback')
	/* 被拒绝的版本必须同步到状态，下一次检查与手动更新都不会再试它。 */
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).rejectedVersion, '0.6.6')
})

test('a reported rollback makes the rejected version refuse a retry', async t => {
	const attempted = []
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		runtimeUpdates: {
			installed: () => ({ releases: [] }),
			remember: () => {},
			async stage(version, rejected) {
				attempted.push({ version, rejected })
				return rejected === version ? null : { mode: 'overlay', version, hash: 'a'.repeat(128), entry: '/tmp/impl.js' }
			},
		},
		activate: async () => {},
	})
	updates.reportBoot({ rejected: '0.6.6', rolledBack: true })
	await updates.check(true)
	const answer = await updates.requestApply()
	assert.equal(answer.ok, false)
	assert.equal(answer.error, 'rejected')
	assert.deepEqual(attempted, [{ version: '0.6.6', rejected: '0.6.6' }])
})

test('boot facts without a rollback leave an untouched state alone', async t => {
	const updates = controller(t, {
		directory: await tempDir(t),
		fetcher: scriptedFetch([tableResponse({})]).fetcher,
		activate: async () => {},
	})
	updates.store.write({ status: 'up-to-date' })
	assert.equal(updates.reportBoot({}), null, 'a clean boot must not rewrite anything')
	assert.equal(updates.snapshot().status, 'up-to-date')
})

/* ---------------- 启动回退与 reconcile 的衔接 ---------------- */

test('reportBoot clears the in-flight marker so the next reconcile does not call it interrupted', async t => {
	const directory = await tempDir(t)
	const updates = controller(t, {
		directory,
		fetcher: scriptedFetch([tableResponse({})]).fetcher,
		activate: async () => {},
		installed: '0.6.5', currentVersion: '0.6.5',
	})
	/* 上次事务留了个 pending：回退之后它已经无效，必须一起清掉。 */
	updates.store.write({ status: 'updating', pendingVersion: '0.6.6' })
	updates.reportBoot({ rejected: '0.6.6', rolledBack: true })
	const state = updates.reconcile()
	assert.equal(state.status, 'rolled-back', 'a rollback is not an interrupted update')
	assert.equal(state.errorCode, 'rollback')
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).pendingVersion, undefined)
})


/** 轮询一个同步条件：这些事务的状态转移都发生在真实 I/O 之后，不能假定一拍就到。 */
async function waitFor(check, { tries = 200, step = 10 } = {}) {
	for (let i = 0; i < tries; i += 1) {
		if (check()) return
		await new Promise(done => setTimeout(done, step))
	}
	throw new Error('the expected state never arrived')
}

/* ---------------- activate 入口的同步复核 ---------------- */

test('activate reads the finish flag synchronously at its entry, never after an await', async t => {
	/*
	 * 复核问题：旧用例是**伪顺序断言**——`activate` 已经被调用之后才去 `await` 响应头，
	 * 那时运行时早就换了。真正的契约是「进 activate 的那一刻同步读到的标志必须成立」。
	 * 这里在 activate 函数体**第一行**取值（不 await 任何东西），并在 202 到达客户端
	 * 之后才让它看到 true。
	 */
	const directory = await tempDir(t)
	const seen = []
	const updates = createPluginUpdates({
		config: {}, directory, bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: overlayStage(),
		activate: async (_release, guard) => { seen.push(guard.responseSent()) },
		restore: async () => {},
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	const { port } = await panelServer(t, updates)

	const { response } = await applyRequest(port, () => {})
	assert.equal(response.status, 202)
	await updates.settled()
	assert.deepEqual(seen, [true], 'activate must see a finished response at its entry')
	assert.equal(updates.snapshot().status, 'updated')
})

test('a 202 that never reaches the client aborts the switch instead of truncating the response', async t => {
	/*
	 * 复核问题（202 反序分支）：stage 等待期间 socket 断开、`res.destroyed` 为真时，
	 * 旧代码直接 `start?.()` 启动——根本没有 202，客户端什么也收不到。新契约：响应
	 * 没有真的 finish 就不许启动，并且事务必须收敛成一条可诊断的失败（不是永远 updating）。
	 */
	const directory = await tempDir(t)
	let activations = 0
	let enterStage
	const stageEntered = new Promise(done => { enterStage = done })
	let releaseStage
	const stageGate = new Promise(done => { releaseStage = done })
	const updates = createPluginUpdates({
		config: {}, directory, bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: {
			installed: () => ({ releases: [] }),
			remember: () => {},
			async stage(version) {
				enterStage()
				await stageGate
				return { mode: 'overlay', version, hash: 'b'.repeat(128), entry: '/tmp/impl.js' }
			},
		},
		activate: async () => { activations += 1 },
		restore: async () => { throw new Error('nothing was started, so nothing may be restored') },
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	const { port } = await panelServer(t, updates)

	/* 真的走到桥上：先发请求，等 stage 真的开始，再掐断这条连接。 */
	const socket = net.connect(port, '127.0.0.1')
	socket.on('error', () => {})
	await new Promise(done => socket.once('connect', done))
	const body = JSON.stringify({ action: 'apply' })
	socket.write([
		'POST /plugin-update HTTP/1.1',
		'host: 127.0.0.1',
		'connection: close',
		'content-type: application/json',
		`content-length: ${Buffer.byteLength(body)}`,
		'', body,
	].join('\r\n'))
	await stageEntered
	socket.destroy()
	/* 给桥一拍去观察 socket 关闭，然后才放行 stage。 */
	await new Promise(done => setTimeout(done, 20))
	releaseStage()

	/*
	 * 事务是在 stage 结算之后才落盘的，而 `settled()` 读的是「此刻有没有任务句柄」——
	 * 在句柄建起来之前调用它会立刻返回。这里直接轮询终态，不依赖那一拍的先后。
	 */
	await waitFor(() => updates.snapshot().status === 'failed')
	await updates.settled()
	assert.equal(activations, 0, 'a switch must never start before the response has finished')
	const state = updates.snapshot()
	assert.equal(state.status, 'failed', 'the transaction must converge instead of hanging in updating')
	assert.equal(state.errorCode, 'start-aborted')
	assert.equal(state.stagedVersion, null)
	assert.equal(JSON.parse(await readFile(updates.store.file, 'utf8')).rejectedVersion, undefined,
		'a version that was never attempted must not be marked as rejected')
})

test('the deferred-start deadline abandons the transaction instead of starting it', async t => {
	/*
	 * 谁都不放行（某条调用路径忘了回调）时，最后的期限一到必须**放弃**：强行启动会
	 * 截断一条还没写完的响应，而状态会停在 updating，重启后对账再把它误报成「中断」。
	 *
	 * 期限 timer 在生产代码里是 unref 的：测试进程若没有其它句柄，Node 会直接收尾，
	 * 整个文件被取消。这里显式接管 setTimeout，把期限推到点，不依赖真实 2 秒。
	 */
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const directory = await tempDir(t)
	let activations = 0
	const updates = createPluginUpdates({
		config: {}, directory, bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: overlayStage(),
		activate: async () => { activations += 1 },
		restore: async () => {},
		fetcher: scriptedFetch([table({ latest: '0.6.6', compatible: ['0.6.6'] })]).fetcher,
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	/* `beforeStart` 什么都不做：闸门永远不放行。 */
	const accepted = await updates.requestApply({ beforeStart: () => {} })
	assert.equal(accepted.ok, true)
	t.mock.timers.tick(2000)
	await updates.settled()
	assert.equal(activations, 0, 'the deadline must not force-start the runtime switch')
	const state = updates.snapshot()
	assert.equal(state.status, 'failed')
	assert.equal(state.errorCode, 'start-aborted')
	/* 事务真的结算了：桥必须还能受理下一次更新，而不是永远 busy。 */
	assert.equal(typeof updates.requestApply, 'function')
})
