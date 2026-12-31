// 更新区的**真实动作状态转移**：真的点按钮、真的发 POST、真的处理随后的 GET。
//
// 复核问题：旧用例只注入 hook 状态（`UpdateSection: [state, false, true]`），从不执行
// `onClick`/`post()`。于是「409 被当成桥离线」「staleInterface 把失败盖成刷新界面」
// 这两条在渲染层完全测不到。这里用一个能真正重渲染的最小 React，跑完
// 点击 → POST → 后续 GET 的整条链，并覆盖 GET 慢/失败两种收尾。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { withClientVersion } from './helpers/client-version.mjs'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/* ---------------- 能重渲染的最小 React ---------------- */

function createReact() {
	const hooks = new Map()
	const effects = new Map()
	/* 组件用 setInterval 轮询：这里换成受控时钟，每个用例结束后连根拔掉。 */
	const timers = new Set()
	const clock = {
		setInterval(fn, ms) {
			const id = { fn, ms }
			timers.add(id)
			return id
		},
		clearInterval(id) { timers.delete(id) },
		fire(ms) { for (const timer of timers) if (timer.ms === ms) timer.fn() },
		/* 只需丢掉句柄：这里的时间轴是假的不需要清理真实定时器。 */
		clear() { timers.clear() },
	}
	const dirty = { value: false }
	const state = { component: '', index: 0, occurrence: 0 }
	let instance = ''
	let occurrence = {}

	const slot = (kind, initial) => {
		const key = `${instance}#${kind}#${state.index++}`
		if (!hooks.has(key)) hooks.set(key, initial)
		return { key, value: hooks.get(key) }
	}

	const React = {
		createElement(type, props, ...children) {
			return {
				type,
				props: {
					...(props ?? {}),
					...(children.length ? { children: children.length === 1 ? children[0] : children } : {}),
				},
			}
		},
		Fragment: 'Fragment',
		useState(initial) {
			const { key } = slot('state', typeof initial === 'function' ? initial() : initial)
			const set = (next) => {
				const current = hooks.get(key)
				const value = typeof next === 'function' ? next(current) : next
				if (Object.is(value, current)) return
				hooks.set(key, value)
				dirty.value = true
			}
			return [hooks.get(key), set]
		},
		useRef(initial) {
			return slot('ref', { current: initial }).value
		},
		useCallback(fn, deps) {
			const { key } = slot('callback', { deps, fn })
			const stored = hooks.get(key)
			if (sameDeps(stored.deps, deps)) return stored.fn
			if (deps === undefined) return fn
			hooks.set(key, { deps, fn })
			return fn
		},
		useMemo(fn, deps) {
			const { key } = slot('memo', { deps, value: undefined })
			const stored = hooks.get(key)
			if (sameDeps(stored.deps, deps) && stored.value !== undefined) return stored.value
			const value = fn()
			hooks.set(key, { deps, value })
			return value
		},
		useEffect(fn, deps) {
			const { key } = slot('effect', { deps: undefined, cleanup: undefined, ran: false })
			const stored = hooks.get(key)
			/* 依赖没变就不重新跑：effect 里的 setState 否则会把自己无限重排。 */
			if (stored.ran && sameDeps(stored.deps, deps)) return
			stored.ran = true
			stored.deps = deps ?? null
			effects.set(key, { fn, stored })
		},
		useSyncExternalStore(_subscribe, get) {
			return get()
		},
		Component: class Component {
			constructor(props) { this.props = props; this.state = {} }
			setState() {}
		},
		PureComponent: class PureComponent {
			constructor(props) { this.props = props; this.state = {} }
			setState() {}
		},
	}
	/* 组件用 `class X extends React.Component` 声明：原型链上的标记必须照 React 的约定挂上。 */
	React.Component.prototype.isReactComponent = true
	React.PureComponent.prototype.isReactComponent = true

	/** 渲染一次整棵树；hook 身份由「组件名 + 出现序号 + hook 序号」稳定定位。 */
	function render(node, capture) {
		occurrence = {}
		state.index = 0
		return renderNode(node, capture)
	}

	function renderNode(node, capture) {
		if (node === null || node === undefined || node === false || node === true) return null
		if (Array.isArray(node)) return node.map(child => renderNode(child, capture))
		if (typeof node !== 'object') return String(node)
		const { type, props } = node
		if (typeof type === 'function') {
			const name = type.name || 'anonymous'
			const saved = { component: state.component, index: state.index, instance }
			state.component = name
			state.index = 0
			instance = `${name}#${occurrence[name] ?? 0}`
			occurrence[name] = (occurrence[name] ?? 0) + 1
			try {
				const output = isClass(type) ? new type(props).render() : type(props)
				const tree = renderNode(output, capture)
				if (name === 'UpdateSection') capture.tree = tree
				return tree
			} finally {
				state.component = saved.component
				state.index = saved.index
				instance = saved.instance
			}
		}
		return { type, props, children: renderNode(props.children, capture) }
	}

	return { React, hooks, effects, dirty, render, clock }
}

const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) &&
	a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

/** 类组件靠原型链上的 isReactComponent 认（照抄 React 自己的判据）。 */
const isClass = (type) => Boolean(type?.prototype?.isReactComponent)

function textOf(tree) {
	if (tree === null || tree === undefined || tree === false) return ''
	if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
	if (Array.isArray(tree)) return tree.map(textOf).join('')
	return textOf(tree.children)
}

function nodesOf(tree, out = []) {
	if (!tree || typeof tree !== 'object') return out
	if (Array.isArray(tree)) {
		for (const child of tree) nodesOf(child, out)
		return out
	}
	out.push(tree)
	nodesOf(tree.children, out)
	return out
}

const tick = () => new Promise(done => setTimeout(done, 0))

/* ---------------- 挂载真实设置区 ---------------- */

const PAIRINGS = { tokens: { tokens: [] } }

/**
 * 挂载设置区并返回可再次渲染 / 可点击的句柄。
 * @param fetchImpl `(url, init) => Promise<Response>`，被测代码唯一的网络出口。
 */
async function mount(t, fetchImpl, { clientVersion = '0.6.4' } = {}) {
	const { React, effects, dirty, render, clock } = createReact()
	let registration = null
	const windowMock = { __ModuleLoader__: { load(mod) { registration = mod } } }
	const bundle = withClientVersion(source, clientVersion)
	// eslint-disable-next-line no-new-func
	/* 包一层：把脚本里的 setInterval / clearInterval 收到受控时钟里，用例结束能清干净。 */
	const guarded = `const setInterval = globalThis.__narwalSetInterval; const clearInterval = globalThis.__narwalClearInterval;\n${bundle}`
	globalThis.__narwalSetInterval = clock.setInterval
	globalThis.__narwalClearInterval = clock.clearInterval
	new Function('require', 'window', 'location', 'fetch', guarded)(
		name => (name === 'react' ? React : new Proxy({}, { get: () => () => null })),
		windowMock, { hostname: '127.0.0.1', protocol: 'http:' }, fetchImpl,
	)
	assert.ok(registration, 'client.js must register itself')
	const exports = registration.factory(name => (name === 'react' ? React : new Proxy({}, { get: () => () => null })))

	let section = null
	exports.apply({
		// Maid effects are exercised by client-registration.test.mjs.
		effect: (fn, label) => label?.startsWith('maid:') ? undefined : fn(),
		locale: { register: () => {}, bind: () => key => key },
		configForms: {
			get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ value: { port: 48317 } }), set: () => {} }),
		},
		slots: {
			inject: (_slot, register) => register(),
			subscribe: () => () => {},
			entries: () => [],
			register: (spec, component) => { if (spec?.name === 'settings.section') section = component },
		},
	})
	assert.ok(section, 'the settings section must register')

	const placeholders = { updateAvailable: 'available {version}', updateUpdated: 'updated {version}', updateManual: 'manual {version}' }
	const translate = key => placeholders[key] ?? key
	const capture = {}

	const commit = () => {
		dirty.value = false
		const tree = render(React.createElement(section, { t: translate, form: null }), capture)
		/* 提交之后再跑本轮新登记（或依赖刚变）的 effect：它们里的 setState 会重新置位 dirty。 */
		for (const [key, entry] of [...effects]) {
			effects.delete(key)
			try { entry.stored.cleanup?.() } catch { /* cleanup failures must not break the test */ }
			entry.stored.cleanup = entry.fn() ?? undefined
		}
		return tree
	}

	/** 把状态机跑到静止：先放几拍让在途 promise 落地，再重渲染直到没有新写入。 */
	const settle = async () => {
		for (let i = 0; i < 3; i += 1) await tick()
		for (let guard = 0; dirty.value && guard < 50; guard += 1) {
			commit()
			await tick()
		}
		return capture.tree
	}

	commit()
	await settle()

	/*
	 * 卸载：组件里挂着 5 秒轮询的 setInterval，不清掉进程永远不会退出
	 * （这正是之前直接 `node tests/...` 会挂住的原因）。
	 */
	t.after(() => {
		for (const [key, entry] of [...effects]) {
			effects.delete(key)
			try { entry.stored.cleanup?.() } catch { /* cleanup must not fail the test */ }
		}
		clock.clear()
	})

	return {
		text: () => textOf(capture.tree),
		nodes: () => nodesOf(capture.tree),
		settle,
		poll: () => clock.fire(5000),
		click(label) {
			const button = nodesOf(capture.tree).find(node => node.type === 'button' && textOf(node) === label)
			assert.ok(button, `no button labelled ${label}`)
			button.props.onClick()
		},
	}
}

/** 只应答 `/plugin-update`；其余请求让用例显式失败，避免悄悄依赖别的端点。 */
function panelFetch(handler) {
	const calls = []
	const fetchImpl = async (url, init = {}) => {
		const target = String(url)
		const method = init.method ?? 'GET'
		calls.push({ url: target, method })
		if (!target.endsWith('/plugin-update')) throw new Error(`unexpected request ${method} ${target}`)
		return handler(method, init)
	}
	return { calls, fetchImpl }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
	status, headers: { 'content-type': 'application/json' },
})

const AVAILABLE = {
	status: 'available', candidateVersion: '0.6.5', activeVersion: '0.6.4', bundleVersion: '0.6.4',
	installedVersion: '0.6.4', autoUpdate: true,
}

/* ---------------- 用例 ---------------- */

test('a 409 from the action is reported as that failure even while the follow-up GET hangs', async t => {
	/*
	 * 复核问题：点「立即更新」收到 409 integrity 后，随后的 GET 悬而未决，面板就先显示
	 * 「Narwal Server 无法连接」。桥明明回答了请求，把它说成断线既误导又挡住了真正
	 * 原因（来源/完整性），用户不会知道该重试还是换来源。
	 */
	let gateGet
	const getGate = new Promise(done => { gateGet = done })
	let posted = false
	const { fetchImpl } = panelFetch((method) => {
		if (method === 'POST') {
			posted = true
			return json({ ok: false, error: 'integrity', state: { ...AVAILABLE, status: 'failed', errorCode: 'integrity' } }, 409)
		}
		/* 初始加载正常；动作失败之后的那次 GET 永远不返回。 */
		if (posted) return getGate.then(() => json({ ...AVAILABLE, status: 'failed', errorCode: 'integrity' }))
		return json(AVAILABLE)
	})
	const view = await mount(t, fetchImpl)
	assert.match(view.text(), /available 0\.6\.5/)
	view.click('updateApply')
	await new Promise(done => setTimeout(done, 20))
	await view.settle()

	const text = view.text()
	assert.match(text, /updateActionSource/, 'the specific reason must be shown right after the POST answers')
	assert.doesNotMatch(text, /updateBridgeOffline/, 'the bridge answered, so it is not offline')
	gateGet()
	await view.settle()
})

test('a failed follow-up GET does not turn a specific rejection into "bridge offline"', async t => {
	let posted = false
	const { fetchImpl } = panelFetch((method) => {
		if (method === 'POST') {
			posted = true
			return json({ ok: false, error: 'integrity', state: { ...AVAILABLE, status: 'failed', errorCode: 'integrity' } }, 409)
		}
		if (posted) return Promise.reject(new TypeError('fetch failed'))
		return json(AVAILABLE)
	})
	const view = await mount(t, fetchImpl)
	view.click('updateApply')
	await new Promise(done => setTimeout(done, 20))
	await view.settle()

	const text = view.text()
	assert.match(text, /updateActionSource/, 'the rejection reason outlives the failed poll')
	/*
	 * 桥也真的断了：两条都要说，且具体失败排在前面。只留一句「无法连接」正是复核里
	 * 那个 bug 的形态。
	 */
	assert.match(text, /updateBridgeOffline/)
	assert.ok(
		text.indexOf('updateActionSource') < text.indexOf('updateBridgeOffline'),
		'the specific failure must be shown before the offline notice',
	)
})

for (const staleOutcome of ['success', 'failure']) {
	test(`a pre-action GET with late ${staleOutcome} cannot overwrite the POST rejection`, async t => {
		const old = Promise.withResolvers(), fresh = Promise.withResolvers()
		let gets = 0
		const { fetchImpl, calls } = panelFetch(method => {
			if (method === 'POST') return json({
				ok: false, error: 'integrity', state: { ...AVAILABLE, status: 'failed', errorCode: 'integrity' },
			}, 409)
			if (++gets === 1) return json(AVAILABLE)
			return gets === 2 ? old.promise : fresh.promise
		})
		const view = await mount(t, fetchImpl)
		view.poll()
		view.click('updateApply')
		await view.settle()
		assert.deepEqual(calls.filter(call => call.url.endsWith('/plugin-update')).map(call => call.method), ['GET', 'GET', 'POST', 'GET'])
		assert.match(view.text(), /updateActionSource/)
		if (staleOutcome === 'success') old.resolve(json(AVAILABLE))
		else old.reject(new TypeError('stale poll failed'))
		await view.settle()
		assert.match(view.text(), /updateActionSource/, 'keep the more recent rejection')
		assert.doesNotMatch(view.text(), /available 0\.6\.5|updateBridgeOffline/)
		fresh.resolve(json({ ...AVAILABLE, status: 'up-to-date' }))
		await view.settle()
		assert.match(view.text(), /updateUpToDate/, 'a fresh post-action snapshot may clear the failure')
	})
}

test('the failure detail comes from the GET payload errorCode', async t => {
	/* 没有动作、只有轮询：GET 的 `errorCode` 是唯一来源，也必须被说清楚。 */
	const { fetchImpl } = panelFetch(() => json({
		...AVAILABLE, status: 'failed', errorCode: 'source-npm-latest',
	}))
	const view = await mount(t, fetchImpl)
	const text = view.text()
	assert.match(text, /updateActionSource/, 'a source-side failure is named, not just "could not check"')
	assert.doesNotMatch(text, /updateBridgeOffline/)
})

test('a transport failure with no rejection reason is still reported as an offline bridge', async t => {
	/* 对照：请求真的没到桥，才是桥离线。 */
	const { fetchImpl } = panelFetch(() => Promise.reject(new TypeError('fetch failed')))
	const view = await mount(t, fetchImpl)
	assert.match(view.text(), /updateBridgeOffline/)
})

test('a rolled-back action survives a stale-interface hint', async t => {
	/*
	 * 复核问题：`staleInterface`（installed 0.6.5 / client 0.6.4）会把 failed/rolled-back
	 * 的错误盖成「刷新界面」。刷新提示是收尾动作，不能压过一条需要用户处置的失败。
	 */
	let posted = false
	const { fetchImpl } = panelFetch((method) => {
		if (method === 'POST') {
			posted = true
			return json({
				ok: false, error: 'rollback',
				state: { ...AVAILABLE, bundleVersion: '0.6.5', installedVersion: '0.6.5', status: 'rolled-back', errorCode: 'rollback' },
			}, 409)
		}
		/* 初始加载仍是「有可用更新」：否则根本没有「立即更新」按钮可点。 */
		if (!posted) return json({ ...AVAILABLE, installedVersion: '0.6.5' })
		return json({
			...AVAILABLE, bundleVersion: '0.6.5', installedVersion: '0.6.5', status: 'rolled-back', errorCode: 'rollback',
			stagedVersion: '0.6.5',
		})
	})
	const view = await mount(t, fetchImpl)
	view.click('updateApply')
	await new Promise(done => setTimeout(done, 20))
	await view.settle()

	const text = view.text()
	assert.match(text, /updateRolledBack/, 'the rollback must be visible')
	assert.doesNotMatch(text, /updateRefresh/, 'a refresh hint must not swallow a rollback')
	assert.doesNotMatch(text, /updateBridgeOffline/)
	assert.equal(posted, true)
})

test('a stale interface still hints at refreshing after a successful update', async t => {
	/* 对照：失败之外，刷新提示必须照旧生效（不能为了修 bug 把它删掉）。 */
	const { fetchImpl } = panelFetch(() => json({
		...AVAILABLE, status: 'updated', stagedVersion: '0.6.5', candidateVersion: null,
		bundleVersion: '0.6.5', activeVersion: '0.6.5', installedVersion: '0.6.5',
	}))
	const view = await mount(t, fetchImpl)
	assert.match(view.text(), /updateRefresh/)
})

test('a not-started switch keeps the actions enabled so the user can retry', async t => {
	/*
	 * 202 没能发出去、事务在启动前放弃（`start-aborted`）：这一版一次都没被尝试，
	 * 把它当成来源失败锁死所有按钮会让用户无法重试。
	 */
	const { fetchImpl } = panelFetch(() => json({
		...AVAILABLE, status: 'failed', errorCode: 'start-aborted', candidateVersion: '0.6.5',
	}))
	const view = await mount(t, fetchImpl)
	assert.match(view.text(), /updateActionNotStarted/)
	for (const button of view.nodes().filter(node => node.type === 'button')) {
		assert.equal(button.props.disabled, false, 'an aborted switch must leave the controls usable')
	}
})

test('too-large errorCode maps to updateActionManual', async t => {
	const { fetchImpl } = panelFetch(() => json({
		...AVAILABLE, status: 'failed', errorCode: 'too-large',
	}))
	const view = await mount(t, fetchImpl)
	const text = view.text()
	assert.match(text, /updateActionManual/, 'too-large must direct the user to DSH Plugin Manager')
	assert.doesNotMatch(text, /updateActionSource/, 'too-large must not say the update source is unavailable')
})
