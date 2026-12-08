// 热更判定、开关优先级与状态文件。
//
// 只有 `narwalRuntime.files` 内的文件变化、且格式匹配时才 overlay；
// `index.js`/`client.js`/更新器/cordis patch/依赖/引擎/原生文件或 format 变化只能整包
// ——这类候选不再由插件安装，面板只给「去 DSH 插件管理更新」的指引。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import test from 'node:test'

import { classifyRelease, newerVersion, RUNTIME_FORMAT } from '../runtime-updates.js'
import { createUpdateStore, normalizeState } from '../update-state.js'
import { resolveAutoUpdate } from '../plugin-updates.js'
import { tempDir } from './helpers/updates-fixtures.mjs'

/* ---------------- 版本比较 / 禁止降级 ---------------- */

test('newerVersion refuses equal and older versions (no downgrade)', () => {
	assert.equal(newerVersion('0.6.5', '0.6.4'), true)
	assert.equal(newerVersion('0.6.4', '0.6.4'), false)
	assert.equal(newerVersion('0.6.3', '0.6.4'), false)
	assert.equal(newerVersion('0.10.0', '0.9.9'), true)
	assert.equal(newerVersion('1.0.0', '0.99.99'), true)
	assert.equal(newerVersion('not-a-version', '0.6.4'), false)
})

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
/* ---------------- 热更 vs 整包分类 ---------------- */

const BOOTSTRAP = {
	'index.js': 'export const apply = () => {}',
	'runtime-updates.js': 'export const RUNTIME_FORMAT = 3',
	'plugin-updates.js': 'export const x = 1',
	'update-policy.js': 'export const PACKAGE = 1',
	'plugin-compat.js': 'export const y = 1',
	'update-state.js': 'export const z = 1',
	'update-scheduler.js': 'export const scheduler = 1',
	'update-transaction.js': 'export const applyOverlay = 1',
	'update-gate.js': 'export const createStartGate = 1',
	'bootstrap-runtime.js': 'export const bootRuntime = 1',
	'http-teardown.js': 'export const createResponseDrain = 1',
	'desktop-account.js': 'export const readDesktopAccount = 1',
	'client.js': 'window.__ModuleLoader__.load({})',
	'cordis.patch.yml': '- insert: []',
}

function manifest(overrides = {}) {
	return JSON.stringify({
		name: 'narwal-dsh-remote', version: '0.6.5', type: 'module',
		dependencies: { ws: '8.23.0' }, engines: { dsh: '>=0.2.2-rc.3 <0.3.0-0' },
		narwalRuntime: { format: RUNTIME_FORMAT, files: ['impl.js', 'bridge-panel.js'] },
		...overrides,
	})
}

const installed = (path) => {
	if (path === 'package.json') return Buffer.from(manifest())
	return BOOTSTRAP[path] === undefined ? undefined : Buffer.from(BOOTSTRAP[path])
}

function release(overrides = {}, extra = {}) {
	const files = new Map()
	files.set('package.json', Buffer.from(manifest(overrides)))
	files.set('impl.js', Buffer.from('export async function start() {}'))
	files.set('bridge-panel.js', Buffer.from('export const panel = 1'))
	for (const [name, content] of Object.entries(BOOTSTRAP)) files.set(name, Buffer.from(content))
	for (const [name, content] of Object.entries(extra)) files.set(name, Buffer.from(content))
	return files
}

test('a release differing only inside narwalRuntime.files is an overlay', () => {
	const files = release()
	files.set('impl.js', Buffer.from('export async function start() { /* new */ }'))
	const result = classifyRelease(files, installed)
	assert.equal(result.mode, 'overlay')
	assert.deepEqual([...result.paths].sort(), ['bridge-panel.js', 'impl.js', 'package.json'])
})

test('a changed bootstrap file can only be a whole-package update', () => {
	for (const name of ['index.js', 'runtime-updates.js', 'plugin-updates.js', 'update-policy.js', 'plugin-compat.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js', 'bootstrap-runtime.js', 'http-teardown.js', 'desktop-account.js', 'client.js', 'cordis.patch.yml']) {
		const files = release({}, { [name]: 'changed' })
		assert.equal(classifyRelease(files, installed).mode, 'bundle', `${name} must force a bundle update`)
	}
})

test('a format bump, dependency change, engine change, or lost runtime set forces a bundle update', () => {
	for (const format of [2, RUNTIME_FORMAT + 1]) {
		const bump = release({ narwalRuntime: { format, files: ['impl.js', 'bridge-panel.js'] } })
		assert.equal(classifyRelease(bump, installed).mode, 'bundle')
	}

	const dep = release({ dependencies: { ws: '8.24.0' } })
	assert.equal(classifyRelease(dep, installed).mode, 'bundle')

	const engine = release({ engines: { dsh: '>=0.2.3-alpha.2 <0.3.0-0' } })
	assert.equal(classifyRelease(engine, installed).mode, 'bundle')

	const native = release({ dependencies: { ws: '8.23.0' } }, { 'vendor/relay-crypto/narwal_noise.node': 'native' })
	assert.equal(classifyRelease(native, installed).mode, 'bundle')
})

test('a release that smuggles a bootstrap file into narwalRuntime.files forces a bundle update', () => {
	const files = release({ narwalRuntime: { format: RUNTIME_FORMAT, files: ['impl.js', 'index.js'] } })
	assert.equal(classifyRelease(files, installed).mode, 'bundle')
})

test('a runtime archive missing a declared file is rejected, not half-applied', () => {
	const files = release()
	files.delete('bridge-panel.js')
	assert.throws(() => classifyRelease(files, installed), /Incomplete/)
})

test('the merged bridge and Maid ship runtime format 3', () => {
	assert.equal(RUNTIME_FORMAT, 3)
})
/* ---------------- 状态文件 ---------------- */

test('the state file is atomic, 0600, and tolerant of corruption', async t => {
	const dir = await tempDir(t)
	const store = createUpdateStore(dir, () => {})
	assert.equal(store.read().status, 'idle')

	store.write({ autoUpdate: false, status: 'available', candidateVersion: '0.6.5' })
	if (process.platform !== 'win32') {
		assert.equal((await stat(store.file)).mode & 0o077, 0, 'state must be 0600')
	} else {
		assert.ok((await stat(store.file)).isFile())
	}
	const saved = JSON.parse(await readFile(store.file, 'utf8'))
	assert.equal(saved.autoUpdate, false)
	assert.equal(saved.candidateVersion, '0.6.5')
	assert.ok(saved.updatedAt > 0)

	await writeFile(store.file, '{ this is not json')
	assert.equal(store.read().status, 'idle')
	assert.equal(store.read().autoUpdate, undefined)

	/* 损坏后仍可写回，不会卡死在坏状态。 */
	store.write({ status: 'up-to-date' })
	assert.equal(store.read().status, 'up-to-date')
})

test('normalizeState drops unknown fields and illegal values', () => {
	const state = normalizeState({
		status: 'nonsense', autoUpdateSource: 'somewhere',
		candidateVersion: 'v1.2.3', manualVersion: 'v1.2.3', lastCheckedAt: -1, errorCode: 'NOT VALID', autoUpdate: 'yes',
	})
	assert.equal(state.status, 'idle')
	assert.equal(state.candidateVersion, undefined)
	assert.equal(state.manualVersion, undefined)
	assert.equal(state.lastCheckedAt, undefined)
	assert.equal(state.errorCode, undefined)
	assert.equal(state.autoUpdate, undefined)
})

test('the state file keeps the manual instruction and never a whole-package transaction', async t => {
	const dir = await tempDir(t)
	const store = createUpdateStore(dir, () => {})
	store.write({ status: 'manual', manualVersion: '0.6.5', candidateVersion: '0.6.5' })
	const saved = JSON.parse(await readFile(store.file, 'utf8'))
	assert.equal(saved.manualVersion, '0.6.5')
	/* 收敛后不再有安装事务：这两个字段只服务运行时热切换。 */
	assert.equal(saved.pendingVersion, undefined)
	assert.equal(saved.installSource, undefined)
	assert.equal(saved.restartRequired, undefined)
})

test('documentation and licence changes do not force a package update', () => {
	const files = release()
	files.set('README.md', Buffer.from('# changed'))
	files.set('LICENSE', Buffer.from('changed licence'))
	files.set('icon.svg', Buffer.from('<svg/>'))
	assert.equal(classifyRelease(files, installed).mode, 'overlay')
})

test('format 3 treats peer dependency metadata additions, deletions and optionality changes as bundle updates', () => {
	const optional = { 'dsh-auth': { optional: true } }
	const required = { 'dsh-auth': { optional: false } }
	for (const [before, after] of [[undefined, optional], [optional, undefined], [optional, required]]) {
		const old = release({ peerDependencies: { 'dsh-auth': '*' }, peerDependenciesMeta: before })
		const next = release({ peerDependencies: { 'dsh-auth': '*' }, peerDependenciesMeta: after })
		assert.equal(classifyRelease(next, name => old.get(name)).mode, 'bundle', `${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
	}
})

for (const [change, before, after] of [
	['adds', undefined, 'new native'], ['deletes', 'old native', undefined], ['changes', 'old native', 'new native'],
]) {
	test(`format 3 requires a bundle when the candidate ${change} a non-overlay file`, () => {
		const native = 'vendor/relay-crypto/narwal_noise.node'
		const old = release({ files: before ? [native] : [] }, before ? { [native]: before } : {})
		// Leave the candidate allowlist unchanged on deletion: classification must inspect actual members.
		const next = release({ files: [native] }, after ? { [native]: after } : {})
		assert.equal(classifyRelease(next, name => old.get(name)).mode, 'bundle')
	})
}
