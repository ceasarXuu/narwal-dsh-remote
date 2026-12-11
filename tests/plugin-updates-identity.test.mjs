// 缓存 overlay 的身份（终审 #22）：引导指纹与缓存 manifest 版本都必须对得上。
//
// 这些都是**真实文件路径**：真落盘一条 overlay、真改一次引导字节，再看 `installed()`
// 还会不会把旧版当成可用运行时。只测 classify 无法覆盖这条路径。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createPluginUpdates } from '../plugin-updates.js'
import { bootstrapFingerprint, createRuntimeUpdates } from '../runtime-updates.js'
import { jsonResponse, repoFile, sha512Integrity, tarGz, tempDir } from './helpers/updates-fixtures.mjs'

const VERSION = '0.6.8'
const HASH = 'aa'.repeat(64)
const rootFile = name => fileURLToPath(new URL(name, new URL('../', import.meta.url)))

/** 打包后的 client.js 形态：版本字面量 + 保留标记。overlay 只存在于这种已发布安装里。 */
const packedClient = version => `const W=${JSON.stringify(version)}/*!@narwal-client-version*/\nexport const inject = []\n`

/** 复刻一份「真实已安装副本」：引导文件齐全，client.js 是打包形态。 */
async function installedTree(t, { client = '0.6.5' } = {}) {
	const tree = await tempDir(t, 'narwal-installed-')
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const bootstrap = ['index.js', 'runtime-updates.js', 'bootstrap-runtime.js', 'plugin-compat.js',
		'plugin-updates.js', 'update-policy.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js', 'cordis.patch.yml']
	for (const name of new Set([...pkg.narwalRuntime.files, ...(pkg.files ?? []), ...bootstrap])) {
		if (name === 'client.js' || name === 'package.json') continue
		await mkdir(join(tree, name, '..'), { recursive: true })
		await copyFile(rootFile(name), join(tree, name))
	}
	await writeFile(join(tree, 'client.js'), packedClient(client))
	await writeFile(join(tree, 'package.json'), JSON.stringify(pkg, null, 2))
	return tree
}

/** 一份可 overlay 的真实归档：引导文件与已安装副本逐字节相同，只有 impl.js 是新的。 */
async function buildRelease(version, { client = '0.6.8' } = {}) {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	pkg.version = version
	const files = []
	const seen = new Set(['client.js', 'package.json'])
	for (const name of [...pkg.narwalRuntime.files, ...(pkg.files ?? []), 'index.js', 'runtime-updates.js', 'bootstrap-runtime.js', 'plugin-compat.js',
		'plugin-updates.js', 'update-policy.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js', 'cordis.patch.yml']) {
		if (seen.has(name)) continue
		seen.add(name)
		files.push([name, name === 'impl.js' ? Buffer.from('export async function start() {}\n') : await repoFile(name)])
	}
	files.push(['client.js', Buffer.from(packedClient(client))])
	files.push(['package.json', Buffer.from(JSON.stringify(pkg, null, 2))])
	return tarGz(files)
}

/** 真跑一次 stage + remember，返回可复用的控制器。 */
async function staged(t, { tree, version = VERSION, client = '0.6.8' } = {}) {
	const release = await buildRelease(version, { client })
	const integrity = await sha512Integrity(release)
	const tarball = `https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-${version}.tgz`
	const fetcher = async (url) => (String(url).endsWith(`/${version}`)
		? jsonResponse({ name: 'narwal-dsh-remote', version, dist: { tarball, integrity } })
		: new Response(release, { status: 200 }))
	const directory = await tempDir(t, 'narwal-runtime-')
	const updates = createRuntimeUpdates(directory, '0.6.5', fetcher, { root: tree })
	const stagedRelease = await updates.stage(version)
	assert.equal(stagedRelease.mode, 'overlay', 'the fixture release must really be an overlay')
	updates.remember(stagedRelease)
	const reopen = () => createRuntimeUpdates(directory, '0.6.5', fetcher, { root: tree })
	return { directory, updates, reopen, stagedRelease }
}

const reader = tree => (name) => {
	try { return readFileSync(join(tree, name)) } catch { return undefined }
}

/* ---------------- 引导指纹 ---------------- */

test('the bootstrap fingerprint is stable, ignores the injected client version, and follows real bootstrap code', async t => {
	const tree = await installedTree(t)
	const first = bootstrapFingerprint(reader(tree))
	assert.match(first, /^[0-9a-f]{64}$/)
	assert.equal(bootstrapFingerprint(reader(tree)), first, 'the same bytes must fingerprint the same')

	/* 注入的客户端版本不影响加载语义：归一化之后指纹必须不变。 */
	await writeFile(join(tree, 'client.js'), packedClient('0.6.99'))
	assert.equal(bootstrapFingerprint(reader(tree)), first, 'the injected client version must not change the identity')

	/* 真正的引导代码变了：指纹必须变。 */
	await writeFile(join(tree, 'index.js'), 'export const apply = () => { /* new bootstrap shell */ }')
	assert.notEqual(bootstrapFingerprint(reader(tree)), first)
})

/* ---------------- 引导换过之后旧 overlay 不再被认 ---------------- */

test('a cached overlay is refused once the installed bootstrap bytes change', async t => {
	const tree = await installedTree(t)
	const { reopen, directory } = await staged(t, { tree })
	assert.equal(reopen().installed().releases.length, 1, 'the freshly staged overlay must be usable')
	const marker = JSON.parse(await readFile(join(directory, 'active.json'), 'utf8'))
	assert.equal(marker.releases[0].bootstrap.length, 64, 'the identity must be recorded with the release')

	/* 模拟一次整包把引导换掉：旧 overlay 缺新引导所需的结构，必须退回随包运行时。 */
	await writeFile(join(tree, 'index.js'), 'export const apply = () => { /* new bootstrap shell */ }')
	assert.deepEqual(reopen().installed().releases, [], 'a cached overlay must not outlive the bootstrap it was built for')
})

test('a different client version alone does not invalidate a cached overlay', async t => {
	const tree = await installedTree(t, { client: '0.6.5' })
	const { reopen } = await staged(t, { tree, client: '0.6.8' })
	assert.equal(reopen().installed().releases.length, 1)

	/* 浏览器注入版本变成下一版：加载语义没变，overlay 仍然有效。 */
	await writeFile(join(tree, 'client.js'), packedClient('0.7.0'))
	assert.equal(reopen().installed().releases.length, 1, 'a normal release bump must not throw the overlay away')
})

/* ---------------- 缓存 manifest 的版本身份 ---------------- */

test('a cached release whose manifest version or name lies is refused', async t => {
	const tree = await installedTree(t)
	const { reopen, directory, stagedRelease } = await staged(t, { tree })
	const releaseDir = join(directory, `${VERSION}-${stagedRelease.hash}`)
	const manifest = JSON.parse(await readFile(join(releaseDir, 'package.json'), 'utf8'))

	/* 自述是另一个版本：谁也不知道落盘的到底是哪一版，必须拒绝。 */
	await writeFile(join(releaseDir, 'package.json'), JSON.stringify({ ...manifest, version: '0.6.9' }))
	assert.deepEqual(reopen().installed().releases, [], 'a cached overlay with a lying version must not be installed')

	/* 包名对不上也一样。 */
	await writeFile(join(releaseDir, 'package.json'), JSON.stringify({ ...manifest, name: 'some-other-package' }))
	assert.deepEqual(reopen().installed().releases, [])

	/* 版本与名字都对回来：仍然可用（拒绝只针对撒谎的记录）。 */
	await writeFile(join(releaseDir, 'package.json'), JSON.stringify(manifest))
	assert.equal(reopen().installed().releases.length, 1)
})

test('a marker written before fingerprints existed is dropped, and a new release can still be remembered', async t => {
	const tree = await installedTree(t)
	/* 先真落一条 overlay，再把记录改回老形态（只有 version + hash）。 */
	const { directory: cacheDir, stagedRelease } = await staged(t, { tree })
	const activePath = join(cacheDir, 'active.json')
	await writeFile(activePath, JSON.stringify({ releases: [{ version: VERSION, hash: stagedRelease.hash }] }))
	const legacy = createRuntimeUpdates(cacheDir, '0.6.5', async () => new Response(''), { root: tree })
	assert.deepEqual(legacy.installed().releases, [], 'an unverifiable legacy record must be dropped')

	/* 丢弃老记录不等于永久失效：重新记一次就能用。 */
	legacy.remember(stagedRelease)
	assert.equal(legacy.installed().releases.length, 1)
})

/* ---------------- 启动预过滤把 overlay 整个滤掉时不得宣称「已更新」 ---------------- */

test('a dropped cached overlay is reported as a rollback even when bootRuntime never saw it', async t => {
	/*
	 * 复核问题（真实索引/HTTP/临时 profile）：缓存 overlay 的 `impl.start()` 抛错时
	 * 主路径已经能报 rolled-back。但只把缓存 manifest 的版本改成 0.6.9（身份对不上，
	 * 预过滤直接丢掉整条 release）时，`bootRuntime` 从头到尾没见过它，
	 * `rejected` 是空的，于是历史 `updated / stagedVersion: 0.6.6` 被原样保留，
	 * 面板又变回 `active=0.6.5, status=updated, staged=0.6.6`。
	 *
	 * 这里用真实文件、真实 `createRuntimeUpdates` 与真实控制器：篡改缓存 manifest，
	 * 再用 `installed()` 的返回值跑一次 index.js 的启动序列（含 reportBoot → reconcile）。
	 */
	const tree = await installedTree(t)
	const { directory, stagedRelease } = await staged(t, { tree })
	const releaseDir = join(directory, `${VERSION}-${stagedRelease.hash}`)
	const manifest = JSON.parse(await readFile(join(releaseDir, 'package.json'), 'utf8'))
	/* 篡改：缓存自述 0.6.9，与它被 stage 时的 0.6.8 不符 → 预过滤拒绝整条记录。 */
	await writeFile(join(releaseDir, 'package.json'), JSON.stringify({ ...manifest, version: '0.6.9' }))

	const cached = createRuntimeUpdates(directory, '0.6.5', async () => new Response(''), { root: tree }).installed()
	assert.deepEqual(cached.releases, [], 'the tampered overlay must be filtered out before boot')
	assert.deepEqual(cached.dropped, [VERSION], 'the filtered-out version must be reported, not silently swallowed')

	const updates = createPluginUpdates({
		config: {}, directory: await tempDir(t, 'narwal-runtime-state-'), bundledVersion: '0.6.5', log: () => {},
		runtimeUpdates: null,
		fetcher: async () => new Response('', { status: 503 }),
		readManifest: () => JSON.stringify({ version: '0.6.5' }),
		currentVersion: '0.6.5',
	})
	/* 生产里留下的历史状态：上次 overlay 成功过。 */
	updates.store.write({ status: 'updated', stagedVersion: VERSION })

	/*
	 * index.js 的真实序列：bootRuntime 没有可加载的 release（cached.releases 为空）、
	 * 也没有失败可回报（rejected 为空），因此只能靠 `dropped` 把事实带进来。
	 */
	updates.reportBoot({ rejected: undefined, dropped: cached.dropped, rolledBack: cached.releases.length === 0 && cached.dropped.length > 0 })
	const state = updates.reconcile()
	assert.equal(state.status, 'rolled-back', 'a tampered cache must not leave the panel claiming 0.6.8 is running')
	assert.equal(state.errorCode, 'rollback')
	const view = updates.snapshot()
	assert.equal(view.activeVersion, '0.6.5')
	assert.equal(view.stagedVersion, VERSION, 'the version that failed stays visible for diagnosis')
})
