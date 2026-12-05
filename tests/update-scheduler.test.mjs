// 自动检查排程：只允许一条检查链，而且**只检查、不安装**。
//
// 之前有两个排程入口（启动一次 + 面板开关 `onState` 又一次），而 `checkForUpdate` 的
// finally 无条件覆盖定时器句柄：开关为 true 时每来一次状态通知就多排一条 30s 计时器，
// 先前的长周期句柄随即丢失，检查链越叠越多、关掉开关也停不下来。
//
// 这里用注入的假计时器精确验证「排了几个、什么时候被取消」，不依赖真实时间。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

import { createUpdateScheduler, FIRST_CHECK_DELAY, UPDATE_INTERVAL } from '../update-scheduler.js'

/** 假计时器：记下所有排过的句柄和取消记录。 */
function fakeTimers() {
	const live = new Map()
	const scheduled = []
	const cleared = []
	let next = 1
	return {
		scheduled,
		cleared,
		live,
		setTimer(fn, ms) {
			const id = next++
			live.set(id, { fn, ms })
			scheduled.push({ id, ms })
			return id
		},
		clearTimer(id) {
			cleared.push(id)
			live.delete(id)
		},
		unref: timer => timer,
		fire(id) {
			const entry = live.get(id)
			live.delete(id)
			return entry?.fn()
		},
	}
}

function snapshotController({ autoUpdate = true, candidate = '0.6.5' } = {}) {
	const calls = { check: 0, apply: 0 }
	return {
		calls,
		snapshot: () => ({ autoUpdate }),
		async check() { calls.check += 1; return candidate },
		/* 排程永远不该调用它：插件不再自动安装任何版本。 */
		async requestApply() { calls.apply += 1; return { ok: true } },
	}
}

function scheduler(timers, controller, extra = {}) {
	return createUpdateScheduler({
		controller, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
		unref: timers.unref, ...extra,
	})
}

test('arming once is enough, and further state notifications do not stack a second chain', () => {
	const timers = fakeTimers()
	const controller = snapshotController()
	const plan = scheduler(timers, controller)

	assert.equal(plan.arm(), true)
	assert.equal(plan.arm(), false, 'a second arm must be refused while one is pending')
	/* 面板反复上报「开关开着」：不许再排。 */
	for (let i = 0; i < 5; i += 1) plan.onState({ autoUpdate: true, status: 'available' })
	assert.equal(timers.scheduled.length, 1, 'only one timer may exist at a time')
	assert.equal(timers.scheduled[0].ms, FIRST_CHECK_DELAY)
})

test('a finished check replaces its own timer with exactly one long-cycle timer', async () => {
	const timers = fakeTimers()
	const controller = snapshotController()
	const plan = scheduler(timers, controller)

	plan.arm()
	const id = timers.scheduled[0].id
	timers.fire(id)
	/* 定时器回调是脱离的（`void run()`）：等它结算完再看。 */
	await new Promise(done => setImmediate(done))
	await new Promise(done => setImmediate(done))

	assert.equal(controller.calls.check, 1)
	assert.equal(controller.calls.apply, 0, 'an automatic cycle only checks; it never installs')
	assert.equal(timers.scheduled.length, 2)
	assert.equal(timers.scheduled[1].ms, UPDATE_INTERVAL)
	assert.equal(timers.live.size, 1, 'exactly one chain remains scheduled')
})

test('the panel switch turning off cancels the pending check immediately', async () => {
	const timers = fakeTimers()
	const controller = snapshotController()
	const plan = scheduler(timers, controller)
	plan.arm()
	plan.onState({ autoUpdate: false })
	assert.equal(timers.live.size, 0)
	assert.equal(plan.pending(), false)

	/* 已经开跑的那一轮也不许在结算时把链重新排起来。 */
	controller.snapshot = () => ({ autoUpdate: false })
	plan.arm()
	assert.equal(plan.pending(), false, 'a disabled switch must not schedule anything')
	await plan.run()
	assert.equal(timers.live.size, 0)
})

test('a check in flight cannot be started twice', async () => {
	const timers = fakeTimers()
	let release
	const gate = new Promise(done => { release = done })
	const controller = snapshotController()
	controller.check = async () => { controller.calls.check += 1; await gate; return null }
	const plan = scheduler(timers, controller)

	const running = plan.run()
	await new Promise(done => setImmediate(done))
	assert.equal(plan.busy(), true)
	/* 这一轮还没结算：第二次 arm 必须被拒绝，否则又会出现两条链。 */
	assert.equal(plan.arm(), false)
	release()
	await running
	assert.equal(controller.calls.check, 1)
	assert.equal(timers.live.size, 1)
})

test('a stopped bridge never schedules another check', async () => {
	const timers = fakeTimers()
	const controller = snapshotController()
	const plan = scheduler(timers, controller, { isStopped: () => true })
	assert.equal(plan.arm(), false)
	await plan.run()
	assert.equal(controller.calls.check, 0)
	assert.equal(timers.live.size, 0)
})

test('turning the switch on before any schedule arms exactly one check', async () => {
	const timers = fakeTimers()
	const controller = snapshotController({ autoUpdate: false })
	const plan = scheduler(timers, controller)
	assert.equal(plan.arm(), false, 'a disabled switch must not arm')

	controller.snapshot = () => ({ autoUpdate: true })
	plan.onState({ autoUpdate: true })
	assert.equal(timers.live.size, 1)
	plan.onState({ autoUpdate: true })
	assert.equal(timers.live.size, 1, 'repeated notifications must not stack')
})

/* ---------------- 只检查，不安装 ---------------- */

test('an automatic cycle reports the candidate and never starts an update', async () => {
	const timers = fakeTimers()
	const controller = snapshotController({ candidate: '0.6.5' })
	const plan = scheduler(timers, controller)
	plan.arm()
	timers.fire(timers.scheduled[0].id)
	await new Promise(done => setImmediate(done))
	await new Promise(done => setImmediate(done))

	assert.equal(controller.calls.check, 1)
	assert.equal(controller.calls.apply, 0, '自动检查只把候选写进状态，装不装由用户决定')
	/* 下一轮仍然排着，且只有一条链。 */
	assert.equal(timers.live.size, 1)
	assert.equal(timers.scheduled.at(-1).ms, UPDATE_INTERVAL)
})

/* ---------------- 生效值：显式 Cordis > 持久值 > 默认开 ---------------- */

test('an explicit Cordis true outranks a stored false and still arms the schedule', () => {
	/*
	 * 复核问题：`index.js` 曾把持久原始状态传给 `onState`，于是
	 * 「面板关过（持久 false）+ 运维显式配 true」的启动永远排不上检查。
	 * 排程必须只看**生效**值。
	 */
	const timers = fakeTimers()
	const controller = snapshotController({ autoUpdate: true })
	const plan = scheduler(timers, controller)

	assert.equal(plan.onState({ autoUpdate: false }), undefined, 'a raw stored false alone is not the effective value')
	assert.equal(plan.pending(), false)

	/* 控制器已经算好生效值（autoUpdateEffective 由 resolveAutoUpdate 得出）。 */
	plan.onState({ autoUpdate: true, autoUpdateEffective: true })
	assert.equal(plan.pending(), true, 'the explicit Cordis value must win and schedule the check')

	/* 显式 false 时无论持久值说什么都不排。 */
	const off = fakeTimers()
	const disabled = snapshotController({ autoUpdate: false })
	const second = scheduler(off, disabled)
	second.onState({ autoUpdate: true, autoUpdateEffective: false })
	assert.equal(off.live.size, 0, 'an explicit Cordis false must cancel regardless of the stored value')
})

test('the effective value wins when both it and the raw value are supplied', () => {
	/*
	 * `index.js` 传给排程器的是 `autoUpdateEffective`。一次通知里若同时带着持久原始值
	 * 与生效值，排程只能看生效值——用持久 `false` 取消定时器就是「配置开着却从不检查」。
	 */
	const timers = fakeTimers()
	const controller = snapshotController({ autoUpdate: true })
	const plan = scheduler(timers, controller)
	plan.onState({ autoUpdate: true, autoUpdateEffective: true })
	assert.equal(plan.pending(), true)

	/* 生效值关掉：才允许取消。 */
	plan.onState({ autoUpdate: true, autoUpdateEffective: false })
	assert.equal(plan.pending(), false, 'only the effective value may cancel the schedule')
})

test('sync() re-aligns the schedule from the live snapshot, not from a status notification', () => {
	const timers = fakeTimers()
	const controller = snapshotController({ autoUpdate: false })
	const plan = scheduler(timers, controller)
	/* 配置刚被设上：没有任何状态通知，只有一次 volatile 变化。 */
	controller.snapshot = () => ({ autoUpdate: true })
	assert.equal(plan.sync(), true)
	assert.equal(plan.pending(), true)

	/* 配置被撤掉或改成关闭：同样没有状态通知，必须立刻取消。 */
	controller.snapshot = () => ({ autoUpdate: false })
	assert.equal(plan.sync(), false)
	assert.equal(plan.pending(), false)
})

test('a volatile change while a check runs does not stack a second chain', async () => {
	const timers = fakeTimers()
	let release
	const gate = new Promise(done => { release = done })
	const controller = snapshotController({ autoUpdate: true })
	controller.check = async () => { controller.calls.check += 1; await gate; return null }
	const plan = scheduler(timers, controller)

	const running = plan.run()
	await new Promise(done => setImmediate(done))
	/* 检查在跑：volatile 变化只能被忽略，绝不能排出第二条链。 */
	plan.sync()
	assert.equal(timers.live.size, 0, 'a sync during a running check must not schedule another timer')
	release()
	await running
	assert.equal(timers.live.size, 1, 'the running check replaces its own timer with exactly one')
})

/* ---------------- 结算时不得重挂一个已被关掉的排程 ---------------- */

test('a switch turned off while a check is in flight leaves no timer behind', async () => {
	/*
	 * 复核问题（假时钟实测）：检查等待期间用户关掉开关并 `sync()`，`sync()` 因为
	 * `checking` 什么都没做；结算却无条件重挂 6h 句柄。于是「开关已关，但排程里有
	 * 句柄」：用户重新打开时 `arm()` 被这个旧句柄挡住，30 秒启动检查丢失，
	 * 只能等 6 小时后那一轮。
	 */
	const timers = fakeTimers()
	let release
	const gate = new Promise(done => { release = done })
	const controller = snapshotController({ autoUpdate: true })
	controller.check = async () => { controller.calls.check += 1; await gate; return null }
	const plan = scheduler(timers, controller)

	const running = plan.run()
	await new Promise(done => setImmediate(done))
	assert.equal(plan.busy(), true)

	/* 等待期间关掉开关：`sync()` 此刻无能为力（检查在跑），契约要求结算时补救。 */
	controller.snapshot = () => ({ autoUpdate: false })
	plan.sync()
	plan.onState({ autoUpdate: false })
	release()
	await running

	assert.equal(timers.live.size, 0, 'a finished check must not re-arm a schedule that was switched off')
	assert.equal(plan.pending(), false)
	/* 那一轮仍然真的检查了一次：关开关不代表取消已在跑的那次。 */
	assert.equal(controller.calls.check, 1)
})

test('turning the switch back on after an off-while-checking cycle still gets the startup check', async () => {
	/* 与上一条连起来：结算没有留下旧句柄，重新打开就该立刻排上 30 秒首检。 */
	const timers = fakeTimers()
	let release
	const gate = new Promise(done => { release = done })
	const controller = snapshotController({ autoUpdate: true })
	controller.check = async () => { controller.calls.check += 1; await gate; return null }
	const plan = scheduler(timers, controller)

	const running = plan.run()
	await new Promise(done => setImmediate(done))
	controller.snapshot = () => ({ autoUpdate: false })
	plan.sync()
	release()
	await running
	assert.equal(timers.live.size, 0)

	controller.snapshot = () => ({ autoUpdate: true })
	plan.sync()
	assert.equal(timers.live.size, 1, 're-enabling must arm a fresh schedule')
	assert.equal(timers.scheduled.at(-1).ms, FIRST_CHECK_DELAY, 'it must be the 30s first check, not a stale 6h handle')
})

test('a check that finishes while the switch is still on keeps exactly one long-cycle timer', async () => {
	/* 对照：开关一直开着时，结算行为必须与以前一致。 */
	const timers = fakeTimers()
	const controller = snapshotController({ autoUpdate: true })
	const plan = scheduler(timers, controller)
	await plan.run()
	assert.equal(timers.live.size, 1)
	assert.equal(timers.scheduled.at(-1).ms, UPDATE_INTERVAL)
})
