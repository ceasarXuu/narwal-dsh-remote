// **stage 之后的 overlay 必须能被真实 import**（终审 #19）。
//
// 这条是唯一能抓住「分类器放行、运行时却缺模块」的用例：真实 stage → 真实文件路径 →
// 真实动态 import。`pack-contract` 只证明 classify 的判定，`impl-smoke` 从完整仓库文件
// 树 import，两者都不会发现「overlay 目录里少了 `impl.js` 静态 import 的模块」。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import test from 'node:test'

import { createRuntimeUpdates } from '../runtime-updates.js'
import { jsonResponse, repoFile, sha512Integrity, tarGz, tempDir } from './helpers/updates-fixtures.mjs'
import { maidHostFixture } from './helpers/maid-host-fixture.mjs'

const VERSION = '0.6.6'

/** 相对导入的静态依赖（含 `?query` 形式）；裸模块不算，它们由宿主提供。 */
function relativeImports(source) {
	const found = new Set()
	const pattern = /(?:^|[\s;}])(?:import|export)[^;\n]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g
	let match
	while ((match = pattern.exec(source))) found.add((match[1] ?? match[2]).split('?')[0])
	return [...found]
}

/** 从入口出发的可达相对导入闭包（path → 源码）。 */
async function importClosure(entries, read) {
	const seen = new Map()
	const queue = [...entries]
	while (queue.length) {
		const name = queue.pop()
		if (seen.has(name)) continue
		const source = await read(name)
		if (source === undefined || source === null) continue
		seen.set(name, source)
		for (const dependency of relativeImports(source)) queue.push(posix.join(posix.dirname(name), dependency))
	}
	return seen
}

/** 一份「真实发布形态」的归档：引导文件与仓库一致，运行时按仓库当前副本整份打包。 */
async function repoRelease(version) {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	pkg.version = version
	const bootstrap = ['index.js', 'runtime-updates.js', 'bootstrap-runtime.js', 'plugin-compat.js',
		'plugin-updates.js', 'update-policy.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js', 'client.js', 'cordis.patch.yml']
	const files = []
	for (const name of new Set([...bootstrap, ...pkg.narwalRuntime.files, ...(pkg.files ?? [])])) {
		if (name === 'package.json') continue
		files.push([name, await repoFile(name)])
	}
	files.push(['package.json', Buffer.from(JSON.stringify(pkg, null, 2))])
	return { archive: tarGz(files), pkg }
}

/**
 * 一份「已安装副本」：目录结构与真实安装相同，`impl.js` 的运行时闭包全部补齐。
 * 用真实仓库字节，所以 overlay 的引导文件确实等价、分类结果真的是 overlay。
 */
async function installedCopy(t, pkg) {
	const tree = await tempDir(t, 'narwal-installed-')
	const { mkdir } = await import('node:fs/promises')
	const { copyFile } = await import('node:fs/promises')
	const rootFile = name => fileURLToPath(new URL(name, new URL('../', import.meta.url)))
	for (const name of new Set([...pkg.narwalRuntime.files, ...(pkg.files ?? [])])) {
		if (name === 'package.json') continue
		await mkdir(join(tree, name, '..'), { recursive: true })
		await copyFile(rootFile(name), join(tree, name))
	}
	for (const name of ['index.js', 'runtime-updates.js', 'bootstrap-runtime.js', 'plugin-compat.js',
		'plugin-updates.js', 'update-policy.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js', 'cordis.patch.yml']) {
		await mkdir(join(tree, name, '..'), { recursive: true })
		await copyFile(rootFile(name), join(tree, name))
	}
	await copyFile(rootFile('client.js'), join(tree, 'client.js'))
	await writeFile(join(tree, 'package.json'), JSON.stringify(pkg, null, 2))
	return tree
}

async function stageInto(t, { tree, version = VERSION }) {
	const { archive } = await repoRelease(version)
	const integrity = await sha512Integrity(archive)
	const tarball = `https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-${version}.tgz`
	const fetcher = async (url) => (String(url).endsWith(`/${version}`)
		? jsonResponse({ name: 'narwal-dsh-remote', version, dist: { tarball, integrity } })
		: new Response(archive, { status: 200 }))
	const directory = await tempDir(t, 'narwal-runtime-')
	const updates = createRuntimeUpdates(directory, '0.6.5', fetcher, { root: tree })
	const staged = await updates.stage(version)
	return { staged, directory, archive }
}

/* ---------------- 分类契约：运行时闭包必须全部在 narwalRuntime.files 里 ---------------- */

test('every relative import reachable from impl.js is shipped in narwalRuntime.files', async () => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const declared = new Set(pkg.narwalRuntime.files)
	const read = async (name) => {
		try { return (await repoFile(name)).toString('utf8') } catch { return undefined }
	}
	const closure = await importClosure(['impl.js'], read)
	assert.ok(closure.size > 10, 'the closure must really be walked')
	const missing = [...closure.keys()].filter(name => !declared.has(name))
	assert.deepEqual(missing, [], 'a module imported by impl.js but not declared would break the staged overlay')
})

test('no module imported by impl.js is classified as a bootstrap file', async () => {
	const { BOOTSTRAP_FILES } = await import('../runtime-updates.js')
	const read = async (name) => {
		try { return (await repoFile(name)).toString('utf8') } catch { return undefined }
	}
	const closure = await importClosure(['impl.js'], read)
	const wrong = [...closure.keys()].filter(name => BOOTSTRAP_FILES.includes(name))
	/* 引导文件不在 overlay 的拷贝范围里，被 impl.js import 就必然 ERR_MODULE_NOT_FOUND。 */
	assert.deepEqual(wrong, [], 'a bootstrap file imported by impl.js can never exist inside an overlay')
})

/* ---------------- 真实 stage → 真实 import ---------------- */

test('a staged overlay really imports: its entry resolves every static dependency from disk', async t => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const tree = await installedCopy(t, pkg)
	const { staged } = await stageInto(t, { tree })
	assert.equal(staged?.mode, 'overlay', 'this fixture must be an overlay, not a bundle')

	/* 1) 归档闭包里的每个文件都必须真的落到了 overlay 目录。 */
	const stagingRoot = staged.entry.slice(0, -'impl.js'.length)
	const read = async (name) => {
		try { return (await repoFile(name)).toString('utf8') } catch { return undefined }
	}
	const closure = await importClosure(['impl.js'], read)
	const landed = await readdir(stagingRoot)
	for (const name of closure.keys()) {
		if (name === 'impl.js') continue
		const onDisk = await readFile(join(stagingRoot, name), 'utf8').catch(() => undefined)
		assert.ok(onDisk, `${name} is imported by impl.js but missing from the staged overlay (files: ${landed.join(', ')})`)
	}

	/* 2) 最硬的判据：真的 import 它。缺模块在这里就是 ERR_MODULE_NOT_FOUND。 */
	const module = await import(pathToFileURL(staged.entry).href)
	assert.equal(typeof module.start, 'function', 'the staged overlay must expose a start function')
})

test('the staged overlay can actually listen and stop (real socket)', async t => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const tree = await installedCopy(t, pkg)
	const { staged } = await stageInto(t, { tree })
	assert.equal(staged?.mode, 'overlay')

	/* overlay 目录里只有运行时文件：`ws` 必须从宿主解析（和真实加载路径一致）。 */
	const ws = await import('ws')
	const { createServer, request } = await import('node:http')
	const probe = createServer()
	await new Promise(done => probe.listen(0, '127.0.0.1', done))
	const { port } = probe.address()
	await new Promise(done => probe.close(done))

	/* impl.js 按 NARWAL_PROFILE_HOME 落状态：指到临时目录，别碰真实 profile。 */
	const previous = process.env.NARWAL_PROFILE_HOME
	process.env.NARWAL_PROFILE_HOME = await tempDir(t, 'narwal-overlay-profile-')
	t.after(() => { if (previous === undefined) delete process.env.NARWAL_PROFILE_HOME; else process.env.NARWAL_PROFILE_HOME = previous })

	const module = await import(pathToFileURL(staged.entry).href)
	const maid = await maidHostFixture(t)
	const handle = await module.start(maid.ctx, { ...maid.config, port }, { ...maid.runtime, ws, version: VERSION })
	t.after(() => handle?.stop?.())
	assert.ok(maid.ctx.get('maidConversation'), 'the overlay must also start Maid from the staged closure')

	const status = await new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: '/stats', method: 'GET' }, (res) => {
			res.resume()
			res.on('end', () => resolve(res.statusCode))
		})
		req.on('error', reject)
		req.end()
	})
	assert.equal(status, 200, 'the overlay runtime must really serve requests')
	await handle.stop()
	/* 卸载后端口必须真的放掉：否则下一次热切换会撞端口。 */
	await assert.rejects(new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: '/stats', method: 'GET' }, res => { res.resume(); resolve(res.statusCode) })
		req.on('error', reject)
		req.end()
	}))
})

test('staging refuses to write a runtime file that is missing from the archive', async t => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const tree = await installedCopy(t, pkg)
	assert.deepEqual(pkg.narwalRuntime.files.filter(name => !name.endsWith('.js')).sort(), [
		'shell-integration/bash.rc',
		'shell-integration/completion.zsh',
		'shell-integration/vendor/zsh-autosuggestions/zsh-autosuggestions.zsh',
		'shell-integration/zsh/.zshenv',
		'vendor/relay-access.mjs',
		'vendor/toqr.mjs',
	])
	const { archive } = await repoRelease(VERSION)
	/* 归档里少了 vendor/toqr.mjs：必须整包拒绝，不能留一个加载时才炸的 overlay。 */
	const truncated = await (async () => {
		const files = []
		const seen = new Set(['vendor/toqr.mjs', 'package.json'])
		for (const name of [...pkg.narwalRuntime.files, ...(pkg.files ?? []), 'index.js', 'runtime-updates.js', 'bootstrap-runtime.js', 'plugin-compat.js', 'plugin-updates.js', 'update-policy.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js', 'client.js', 'cordis.patch.yml']) {
			if (seen.has(name)) continue
			seen.add(name)
			files.push([name, await repoFile(name)])
		}
		files.push(['package.json', Buffer.from(JSON.stringify({ ...pkg, version: VERSION }, null, 2))])
		return tarGz(files)
	})()
	const integrity = await sha512Integrity(truncated)
	const tarball = `https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-${VERSION}.tgz`
	const fetcher = async (url) => (String(url).endsWith(`/${VERSION}`)
		? jsonResponse({ name: 'narwal-dsh-remote', version: VERSION, dist: { tarball, integrity } })
		: new Response(truncated, { status: 200 }))
	const directory = await tempDir(t, 'narwal-runtime-')
	const updates = createRuntimeUpdates(directory, '0.6.5', fetcher, { root: tree })
	await assert.rejects(updates.stage(VERSION), /Incomplete/)
	void archive
})
