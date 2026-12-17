// 面板更新区的真实渲染。
//
// `npm run check` 只做静态自检（hook 解构、字典完整性、no-undef），发现不了渲染期的
// 崩溃或状态文案接错。这里用最小 React 替身真正执行组件树：按组件名喂 hook 初值，
// 收集产出的元素树并断言文案，覆盖「有可用更新（可热切换）/ 需去 DSH 整包更新 /
// 更新中 / 需重启 / 刷新界面 / 失败 / 已恢复」以及开关锁定与禁用逻辑。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { withClientVersion } from './helpers/client-version.mjs'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/* ---------------- 最小 React 替身 ---------------- */

function createReact(plan) {
	const state = { component: '', index: 0 }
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
			const values = plan[state.component]
			const index = state.index++
			return [values && index < values.length ? values[index] : initial, () => {}]
		},
		useRef: () => ({ current: undefined }),
		useCallback: (fn) => fn,
		useEffect: () => {},
		useMemo: (fn) => fn(),
		useSyncExternalStore: (_subscribe, get) => get(),
		Component: class Component {
			constructor(props) { this.props = props; this.state = {} }
			setState() {}
		},
		PureComponent: class PureComponent {
			constructor(props) { this.props = props; this.state = {} }
			setState() {}
		},
	}
	React.Component.prototype.isReactComponent = true
	React.PureComponent.prototype.isReactComponent = true
	return { React, state }
}

function renderNode(node, { React, state, capture }) {
	if (node === null || node === undefined || node === false || node === true) return null
	if (Array.isArray(node)) return node.map(child => renderNode(child, { React, state, capture }))
	if (typeof node !== 'object') return String(node)
	const { type, props } = node
	if (typeof type === 'function') {
		const name = type.name || 'anonymous'
		const saved = { component: state.component, index: state.index }
		state.component = name
		state.index = 0
		try {
			const output = type.prototype?.isReactComponent ? new type(props).render() : type(props)
			const tree = renderNode(output, { React, state, capture })
			if (name === 'UpdateSection') capture.tree = tree
			return tree
		} finally {
			state.component = saved.component
			state.index = saved.index
		}
	}
	return { type, props, children: renderNode(props.children, { React, state, capture }) }
}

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

/* ---------------- 载入 client.js 并渲染更新区 ---------------- */

/** NarwalPairings 的 hook 初值：tokens=null 让它走「服务不可用」分支，其余保持安全默认。 */
const PAIRINGS_STATE = [null, null, [], null, null, null, '', 'astropath.work']

/**
 * 渲染更新区。
 * @param plan 组件名 → hook 初值数组；`UpdateSection` 的 0/1/2 号 hook 是 state/busy/failed。
 */
function renderUpdate(plan, { clientVersion = '' } = {}) {
	let registration = null
	const merged = { NarwalPairings: PAIRINGS_STATE, ...plan }
	const { React, state } = createReact(merged)
	const requireMock = (name) => (name === 'react' ? React : new Proxy({}, { get: () => () => null }))
	const windowMock = { __ModuleLoader__: { load(mod) { registration = mod } } }
	// eslint-disable-next-line no-new-func
	const bundle = withClientVersion(source, clientVersion)
	const run = new Function('require', 'window', 'location', 'fetch', bundle)
	run(requireMock, windowMock, { hostname: '127.0.0.1', protocol: 'http:' }, () => Promise.reject(new Error('offline')))
	assert.ok(registration, 'client.js must register itself')
	const exports = registration.factory(requireMock)

	let section = null
	const ctx = {
		// Maid effects are exercised by client-registration.test.mjs.
		effect: (fn, label) => label?.startsWith('maid:') ? undefined : fn(),
		locale: { register: () => {}, bind: () => (key) => key },
		configForms: {
			get: () => ({
				subscribe: () => () => {},
				getSnapshot: () => ({ value: { port: 48317 } }),
				set: () => {},
			}),
		},
		slots: {
			/* DSH 在 slot 就绪时调用注册回调；这里立刻调用，组件才拿得到。 */
			inject: (_slot, register) => register(),
			subscribe: () => () => {},
			entries: () => [],
			register: (spec, component) => {
				/* 图标与设置区都用 id=narwal 注册，靠 slot 名区分。 */
				if (spec?.name === 'settings.section') section = component
			},
		},
	}
	exports.apply(ctx)
	assert.ok(section, 'the Narwal settings section must register')

	const capture = {}
	/* t 返回 key 本身；带占位符的两条按真实字典的写法返回，才能验证替换是否生效。 */
	const placeholders = {
		updateAvailable: 'available {version}',
		updateUpdated: 'updated {version}',
		updateManual: 'manual {version}',
	}
	const t = (key) => placeholders[key] ?? key
	const tree = renderNode(React.createElement(section, { t, form: null }), { React, state, capture })
	return { tree, update: capture.tree }
}

const IDLE = { status: 'idle', activeVersion: '0.6.4', bundleVersion: '0.6.4', autoUpdate: true }

/** 用给定状态渲染更新区，返回文本与元素树。 */
function update(state, clientVersion = '0.6.4') {
	const { update: tree } = renderUpdate({ UpdateSection: [state, false, false] }, { clientVersion })
	assert.ok(tree, 'the update section must render')
	return { text: textOf(tree), nodes: nodesOf(tree) }
}

const labels = (nodes) => nodes.filter(node => node.type === 'button').map(node => textOf(node))

/* ---------------- 用例 ---------------- */

test('the section shows the current version and the latest check result', () => {
	assert.match(update(IDLE).text, /0\.6\.4/)

	const available = update({ ...IDLE, status: 'available', candidateVersion: '0.6.5' })
	/* 候选版本必须真的落进文案，而不是只换个状态词。 */
	assert.match(available.text, /available 0\.6\.5/)
	assert.doesNotMatch(available.text, /\{version\}/, 'the placeholder must be substituted')
	assert.ok(labels(available.nodes).includes('updateApply'), 'an available update must offer the apply button')

	assert.match(update({ ...IDLE, status: 'up-to-date' }).text, /updateUpToDate/)
	assert.match(update({ ...IDLE, status: 'checking' }).text, /updateChecking/)
	assert.match(update({ ...IDLE, status: 'updating' }).text, /updateUpdating/)
	assert.match(update({ ...IDLE, status: 'updated', stagedVersion: '0.6.5', activeVersion: '0.6.5' }).text, /updated 0\.6\.5/)
})

test('a whole-package candidate is only a pointer to DSH, never an install button', () => {
	const manual = update({ ...IDLE, status: 'manual', manualVersion: '0.6.5', candidateVersion: '0.6.5' })
	/* 目标版本必须真的落进文案，且明确说的是「去 DSH 插件管理安装」。 */
	assert.match(manual.text, /manual 0\.6\.5/)
	assert.doesNotMatch(manual.text, /\{version\}/, 'the placeholder must be substituted')
	assert.equal(labels(manual.nodes).includes('updateApply'), false, 'the plugin never installs a whole package')
	/* 检查按钮仍然可用：用户还能重新确认一次。 */
	assert.ok(labels(manual.nodes).includes('updateCheck'))
})

test('the current version survives an unreachable bridge instead of the block vanishing', () => {
	/* 首次 GET 就失败：没有 state，只有这一份 bundle 自带的打包版本可用。 */
	const { update: tree } = renderUpdate({ UpdateSection: [null, false, true] }, { clientVersion: '0.6.4' })
	assert.ok(tree, 'the version block must stay on screen')
	const text = textOf(tree)
	assert.match(text, /0\.6\.4/, 'the bundled version is the fallback')
	/* 桥离线有自己的文案：不能和「来源不可用」共用一句，处置完全不同。 */
	assert.match(text, /updateBridgeOffline/)
	assert.doesNotMatch(text, /updateFailed\b/, 'an offline bridge is not a source failure')
	assert.ok(labels(nodesOf(tree)).includes('updateCheck'))
	for (const button of nodesOf(tree).filter(node => node.type === 'button')) {
		assert.equal(button.props.disabled, true, 'an unreachable bridge disables every action')
	}
	const box = nodesOf(tree).find(node => node.type === 'input')
	assert.equal(box.props.disabled, true, 'an unreachable bridge also disables the switch')
})

test('initial pending load before first snapshot does not expose legacy update controls', () => {
	const { update: tree } = renderUpdate({ UpdateSection: [null, false, false] }, { clientVersion: '0.6.9' })
	assert.equal(nodesOf(tree).some(node => node.type === 'button' || node.type === 'input'), false)
	const hosted = update({ ...IDLE, status: 'host-managed', hostManaged: true, autoUpdate: false, autoUpdateLocked: true })
	assert.equal(hosted.nodes.some(node => node.type === 'button' || node.type === 'input'), false)
})

test('a bridge that goes offline after a successful load hides every stale action', () => {
	/*
	 * 复核问题：先成功读到 available、随后桥断开（DSH 重启或进程退出）时，
	 * 旧 state 仍留在内存里，面板会继续露出可点的「立即更新 / 立即检查 / 开关」。
	 * 断线必须压过已经过时的可用状态。
	 */
	const loaded = { ...IDLE, status: 'available', candidateVersion: '0.6.5' }
	const offline = renderUpdate({ UpdateSection: [loaded, false, true] }, { clientVersion: '0.6.4' }).update
	const text = textOf(offline)
	assert.match(text, /updateBridgeOffline/, 'the offline state must be stated explicitly')
	assert.doesNotMatch(text, /available 0\.6\.5/, 'a stale candidate must not be advertised while offline')
	for (const button of nodesOf(offline).filter(node => node.type === 'button')) {
		assert.equal(button.props.disabled, true, 'offline must disable check and apply')
	}
	assert.equal(nodesOf(offline).find(node => node.type === 'input').props.disabled, true, 'offline must disable the switch')

	/* 桥回来之后动作恢复：断线不能留下永久的禁用。 */
	const back = renderUpdate({ UpdateSection: [loaded, false, false] }, { clientVersion: '0.6.4' }).update
	const buttons = nodesOf(back).filter(node => node.type === 'button')
	assert.ok(buttons.length >= 1)
	assert.equal(buttons.every(node => node.props.disabled === false), true, 'actions must come back when the bridge does')
})

test('a source-side failure disables actions without claiming the bridge is offline', () => {
	/*
	 * `status: failed`（兼容表 503、下载或校验失败）是**来源侧**失败：
	 * 桥还活着，但再次点击只会重蹈同一次失败，所以检查与「立即更新」都要禁用。
	 *
	 * 文案被拆成两层：`errorCode` 说清原因（`source-npm-latest` → 来源/下载），
	 * `status` 只在没有更具体的原因时兜底成「检查更新失败」。这里两种情况都要钉住。
	 */
	const failed = update({ ...IDLE, status: 'failed', errorCode: 'source-npm-latest' })
	assert.match(failed.text, /updateActionSource/, 'the specific reason must be shown, not just a generic failure')
	assert.doesNotMatch(failed.text, /updateBridgeOffline/, 'a source failure must not be reported as an offline bridge')
	for (const button of failed.nodes.filter(node => node.type === 'button')) {
		assert.equal(button.props.disabled, true, 'a failed source disables check and apply')
	}
	assert.equal(failed.nodes.find(node => node.type === 'input').props.disabled, true, 'a failed source disables the switch')

	/* 没有更具体的原因时才退回状态摘要。 */
	const bare = update({ ...IDLE, status: 'failed' })
	assert.match(bare.text, /updateFailed/)
	assert.doesNotMatch(bare.text, /updateBridgeOffline/)

	/* 失败但桥在线：文案仍是可区分的，并且恢复后按钮不会永久禁用。 */
	const recovered = update({ ...IDLE, status: 'up-to-date' })
	assert.equal(recovered.nodes.filter(node => node.type === 'button').every(node => node.props.disabled === false), true)
})

test('a downloaded package asks for a DSH restart, a stale interface only asks for a refresh', () => {
	assert.match(update({ ...IDLE, status: 'restart-required', stagedVersion: '0.6.5' }).text, /updateRestart/)

	// The new package is installed and its bootstrap is loaded, but this client is old.
	const stale = update({ ...IDLE, bundleVersion: '0.6.5', installedVersion: '0.6.5', activeVersion: '0.6.5' })
	assert.match(stale.text, /updateRefresh/)
	assert.doesNotMatch(stale.text, /updateRestart/)
	assert.match(update({ ...IDLE, status: 'refresh-ui' }).text, /updateRefresh/)

	/* 版本一致就是最新：不该平白冒出「刷新界面」。 */
	assert.doesNotMatch(update({ ...IDLE, installedVersion: '0.6.4' }).text, /updateRefresh/)
})

test('failure states are explicit: failed, rolled back, and a failed restore', () => {
	assert.match(update({ ...IDLE, status: 'failed' }).text, /updateFailed/)
	assert.match(update({ ...IDLE, status: 'rolled-back' }).text, /updateRolledBack/)
	/* 检查失败之后可以重新检查，但不会凭空出现安装动作。 */
	const failed = update({ ...IDLE, status: 'failed' })
	assert.ok(labels(failed.nodes).includes('updateCheck'))
	assert.equal(labels(failed.nodes).includes('updateApply'), false)
})

test('the automatic-check switch reflects state and locks when DSH config owns it', () => {
	const box = (result) => result.nodes.find(node => node.type === 'input')

	assert.equal(box(update({ ...IDLE, autoUpdate: true })).props.checked, true)
	assert.equal(box(update({ ...IDLE, autoUpdate: true })).props.disabled, false)
	assert.equal(box(update({ ...IDLE, autoUpdate: false })).props.checked, false)

	const locked = update({ ...IDLE, autoUpdate: false, autoUpdateLocked: true })
	assert.equal(box(locked).props.disabled, true, 'a config-locked switch must not be clickable')
	assert.match(locked.text, /updateAutoLocked/, 'the panel must explain why the switch is locked')
})

test('checking and updating disable the buttons so a second click cannot start twice', () => {
	for (const status of ['checking', 'updating']) {
		for (const button of update({ ...IDLE, status }).nodes.filter(node => node.type === 'button')) {
			assert.equal(button.props.disabled, true, `${status} must disable the buttons`)
		}
	}
})



test('a development build without an injected version never claims the interface is stale', () => {
	/* 源码直跑没有注入版本：比对必须整体跳过，不能每次都说「刷新界面」。 */
	const { update: tree } = renderUpdate({ UpdateSection: [{ ...IDLE, bundleVersion: '0.6.9', installedVersion: '0.6.9' }, false, false] }, { clientVersion: '' })
	assert.ok(tree)
	assert.doesNotMatch(textOf(tree), /updateRefresh/)
	/* 没有注入版本时，版本块退回到 Host 报的版本，而不是空着。 */
	assert.match(textOf(tree), /0\.6\.4/)
})

test('a stale interface overrides the routine updated / up-to-date note', () => {
	/*
	 * 复核问题：刷新提示以前只在「状态没有文案」时兜底，而 updated/up-to-date 都有文案，
	 * 于是整包更新成功后旧界面永远看不到「刷新一下就能用上新版本」。
	 */
	const activated = { ...IDLE, bundleVersion: '0.6.5', installedVersion: '0.6.5', activeVersion: '0.6.5' }
	const updated = update({ ...activated, status: 'updated', stagedVersion: '0.6.5' }, '0.6.4')
	assert.match(updated.text, /updateRefresh/, 'a stale interface must be told to refresh even after an update lands')
	assert.doesNotMatch(updated.text, /updated 0\.6\.5/, 'the routine success note must not swallow the refresh prompt')
	assert.doesNotMatch(updated.text, /updateRestart/)

	const checked = update({ ...activated, status: 'up-to-date' }, '0.6.4')
	assert.match(checked.text, /updateRefresh/)
	assert.doesNotMatch(update(activated, '0.6.5').text, /updateRefresh/, 'fresh client does not need another refresh')
	/* 只有「需要重启 DSH」是更强的提示，它优先于刷新。 */
	const restart = update({ ...activated, status: 'restart-required', stagedVersion: '0.6.6' }, '0.6.4')
	assert.match(restart.text, /updateRestart/)
	assert.doesNotMatch(restart.text, /updateRefresh/)
})

test('a failed restore is reported as such instead of claiming a rollback', () => {
	const failed = update({ ...IDLE, status: 'restore-failed', errorCode: 'restore-failed' })
	assert.match(failed.text, /updateRestoreFailed/)
	assert.doesNotMatch(failed.text, /updateRolledBack/, 'a failed restore must not claim the old version is running again')
})

test('disk-only and overlay-only version changes do not make the interface stale', () => {
	assert.doesNotMatch(update({ ...IDLE, installedVersion: '0.6.5' }).text, /updateRefresh/, 'disk is newer but the old package still runs')
	assert.doesNotMatch(update({ ...IDLE, installedVersion: '0.6.4', activeVersion: '0.6.5' }).text, /updateRefresh/, 'the Host overlay changed but the shell did not')
})
