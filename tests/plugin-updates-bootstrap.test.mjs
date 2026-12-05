// 引导契约与 overlay 只读校验。
//
// 这里钉住两条容易悄悄退化的规则：
// 1. `scripts/pack.mjs` 会把发布版本注入 `client.js`，那是**展示用**常量，不该把
//    一次纯运行时发布升格成整包更新（否则热更新永远没机会发生）。
// 2. 缓存 overlay 只有在「与当前引导壳的加载契约一致、且申报的文件真的落盘」时才
//    可以加载——旧 overlay 缺文件会让新引导直接启动失败。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { classifyRelease, normalizeBootstrap, RUNTIME_FORMAT } from '../runtime-updates.js'
import { repoFile, tempDir } from './helpers/updates-fixtures.mjs'

const CLIENT = [
	"const clientVersion = typeof __NARWAL_CLIENT_VERSION__ === 'string' ? __NARWAL_CLIENT_VERSION__ : ''",
	'export const inject = []',
	'',
].join('\n')

/** 打包后的形态：占位符已被替换成具体版本号。 */
/* 打包后的真实形态：terser 改名 + 保留标记（见 runtime-updates.js 的注释）。 */
const packedClient = (version) => `const W=${JSON.stringify(version)}/*!@narwal-client-version*/\nexport const inject = []\n`

const manifest = (overrides = {}) => JSON.stringify({
	name: 'narwal-dsh-remote', version: '0.6.5', type: 'module',
	dependencies: { ws: '8.23.0' }, engines: { dsh: '>=0.2.2-rc.3 <0.3.0-0' },
	narwalRuntime: { format: RUNTIME_FORMAT, files: ['impl.js'] },
	...overrides,
})

/** 归档等价于「本地装的就是 0.6.5、只把 impl.js 换成新的」。 */
function release({ client = packedClient('0.6.6'), bootstrap = {} } = {}) {
	return new Map([
		['package.json', Buffer.from(manifest())],
		['impl.js', Buffer.from('export async function start() { /* new */ }')],
		['index.js', Buffer.from('export const apply = () => {}')],
		['runtime-updates.js', Buffer.from('export const RUNTIME_FORMAT = 3')],
		['plugin-updates.js', Buffer.from('export const x = 1')],
		['update-policy.js', Buffer.from('export const PACKAGE = 1')],
		['plugin-compat.js', Buffer.from('export const y = 1')],
		['update-state.js', Buffer.from('export const z = 1')],
		['update-scheduler.js', Buffer.from('export const scheduler = 1')],
		['update-transaction.js', Buffer.from('export const applyOverlay = 1')],
		['update-gate.js', Buffer.from('export const createStartGate = 1')],
		['bootstrap-runtime.js', Buffer.from('export const bootRuntime = 1')],
		['http-teardown.js', Buffer.from('export const createResponseDrain = 1')],
		['desktop-account.js', Buffer.from('export const readDesktopAccount = 1')],
		['cordis.patch.yml', Buffer.from('- insert: []')],
		['client.js', Buffer.from(client)],
		...Object.entries(bootstrap).map(([name, content]) => [name, Buffer.from(content)]),
	])
}

/** 本地装的引导副本：client.js 是上一版打包注入的。 */
const installed = (path) => {
	if (path === 'package.json') return Buffer.from(manifest())
	if (path === 'client.js') return Buffer.from(packedClient('0.6.5'))
	const stub = {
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
		'cordis.patch.yml': '- insert: []',
	}
	return stub[path] === undefined ? undefined : Buffer.from(stub[path])
}

/* ---------------- 注入版本不该升级成整包 ---------------- */

test('a release that only differs by the injected client version stays a runtime overlay', () => {
	const result = classifyRelease(release(), installed)
	assert.equal(result.mode, 'overlay', 'a bump of the injected client version alone must not force a bundle update')
})

test('the injected version, whatever its shape, normalizes to the same bootstrap text', () => {
	const placeholder = Buffer.from(CLIENT)
	for (const version of ['0.6.6', '0.10.0-rc.1', '1.0.0']) {
		assert.equal(normalizeBootstrap('client.js', Buffer.from(packedClient(version))).equals(normalizeBootstrap('client.js', Buffer.from(packedClient('0.6.5')))), true, version)
	}
	/*
	 * 两边都是**打包产物**（npm 归档里的和磁盘上已装的），所以只需要「打包形态彼此等价」。
	 * 源码形态只在仓库里出现，而源码安装属于开发/私有构建，根本不允许 overlay。
	 */
	/* 别的文件一律原样返回：归一化只针对 client.js 的注入行。 */
	assert.equal(normalizeBootstrap('index.js', placeholder).equals(placeholder), true)
})

test('a real client.js change still forces a whole-package update', () => {
	const files = release({ client: `${packedClient('0.6.6')}export const extra = true\n` })
	assert.equal(classifyRelease(files, installed).mode, 'bundle', 'actual client code changes are not overlays')
})

/* ---------------- 归档版本核对 ---------------- */

test('an archive whose manifest version is not the requested version is refused', () => {
	const files = release()
	files.set('package.json', Buffer.from(manifest({ version: '0.6.5' })))
	assert.throws(() => classifyRelease(files, installed, '0.6.6'), /version mismatch/)
	/* 不核对版本时仍按原逻辑工作（内部/测试调用）。 */
	assert.equal(classifyRelease(files, installed).mode, 'overlay')
})

/* ---------------- 缓存 overlay 的加载契约 ---------------- */

test('a cached overlay is rejected when the installed bootstrap no longer agrees on the contract', async t => {
	const dir = await tempDir(t)
	const version = '0.6.6'
	const hash = 'd'.repeat(128)
	const releaseDir = join(dir, `${version}-${hash}`)
	await mkdir(releaseDir, { recursive: true })
	/* 这条 overlay 是为旧契约（少一个依赖）打的，装进当前引导会缺能力。 */
	await writeFile(join(releaseDir, 'package.json'), manifest({
		version, dependencies: { ws: '8.22.0' }, narwalRuntime: { format: RUNTIME_FORMAT, files: ['impl.js'] },
	}))
	await writeFile(join(releaseDir, 'impl.js'), 'export async function start() {}')
	await writeFile(join(dir, 'active.json'), JSON.stringify({ releases: [{ version, hash }] }))

	const { createRuntimeUpdates } = await import('../runtime-updates.js')
	const updates = createRuntimeUpdates(dir, '0.6.5', async () => new Response(''))
	assert.deepEqual(updates.installed().releases, [])
})

test('a cached overlay missing a declared runtime file is rejected', async t => {
	const dir = await tempDir(t)
	const version = '0.6.6'
	const hash = 'e'.repeat(128)
	const releaseDir = join(dir, `${version}-${hash}`)
	await mkdir(releaseDir, { recursive: true })
	/* 契约与当前安装一致，但申报的 impl.js 没落盘：加载它等于加载一个空运行时。 */
	await writeFile(join(releaseDir, 'package.json'), manifest({ version, narwalRuntime: { format: RUNTIME_FORMAT, files: ['impl.js'] } }))
	await writeFile(join(dir, 'active.json'), JSON.stringify({ releases: [{ version, hash }] }))

	const { createRuntimeUpdates } = await import('../runtime-updates.js')
	const updates = createRuntimeUpdates(dir, '0.6.5', async () => new Response(''))
	assert.deepEqual(updates.installed().releases, [])
})

test('a cached overlay that agrees with the installed contract is still loaded', async t => {
	const dir = await tempDir(t)
	const version = '0.6.6'
	const hash = 'f'.repeat(128)
	const releaseDir = join(dir, `${version}-${hash}`)
	await mkdir(releaseDir, { recursive: true })
	/* 用仓库真实的 manifest 建这条 overlay：加载契约必须与当前安装逐字段一致。 */
	const repoManifest = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const files = repoManifest.narwalRuntime.files
	await writeFile(join(releaseDir, 'package.json'), JSON.stringify({ ...repoManifest, version }))
	for (const file of files) {
		await mkdir(join(releaseDir, file, '..'), { recursive: true })
		await writeFile(join(releaseDir, file), await repoFile(file))
	}
	const { createRuntimeUpdates } = await import('../runtime-updates.js')
	const updates = createRuntimeUpdates(dir, '0.6.5', async () => new Response(''))
	/* 记录时带上当前引导指纹：这份 overlay 确实是为此引导壳打的。 */
	updates.remember({ version, hash })
	const releases = updates.installed().releases
	assert.equal(releases.length, 1)
	assert.equal(releases[0].version, version)
	/* 落盘文件是真的：入口存在才谈得上加载。 */
	const { stat } = await import('node:fs/promises')
	assert.equal((await stat(releases[0].entry)).isFile(), true)
})

/* ---------------- 与仓库真实文件保持一致 ---------------- */

test('every declared bootstrap file exists in the repository and in package.json files', async () => {
	const { BOOTSTRAP_FILES } = await import('../runtime-updates.js')
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	for (const name of BOOTSTRAP_FILES) {
		assert.ok((await repoFile(name)).length > 0, `${name} must exist`)
		/* package.json 由 npm 本身发布，其余都要显式列进 files。 */
		if (name !== 'package.json') assert.ok(pkg.files.includes(name), `${name} must be published`)
	}
	for (const name of pkg.narwalRuntime.files) {
		assert.equal(BOOTSTRAP_FILES.includes(name), false, `${name} is a bootstrap file and must not be overlayable`)
	}
})
