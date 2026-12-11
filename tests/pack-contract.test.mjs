// `scripts/pack.mjs` 与仓储打包契约：真实文件、真实 staging 目录。
//
// 这里钉住两件复核指出的问题：
// 1. 注入的客户端版本不能把「只改了运行时」的发布升格成整包更新（走真实文件路径核对）；
// 2. 发布包实际包含的引导文件就是 `BOOTSTRAP_FILES` 声称的那些，不会漏发或错发。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { classifyRelease, normalizeBootstrap } from '../runtime-updates.js'
import { buildClient } from '../scripts/build-client.mjs'
import { repoFile } from './helpers/updates-fixtures.mjs'

/** 在一个临时目录里复刻「已装副本」的引导文件，全部取自真实仓库。 */
async function installedCopy(t) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-installed-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const { BOOTSTRAP_FILES } = await import('../runtime-updates.js')
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const write = async (name, bytes) => {
		const path = join(dir, name)
		await mkdir(join(path, '..'), { recursive: true })
		await writeFile(path, bytes)
	}
	const client = await buildClient({ version: '0.6.4', minify: true })
	await write('client.js', client.source)
	for (const name of BOOTSTRAP_FILES) if (name !== 'client.js') await write(name, await repoFile(name))
	await write('package.json', JSON.stringify({ ...pkg, version: '0.6.4' }))
	/* 运行时与随包文件也照抄，否则归档会被判成「缺文件」。 */
	for (const name of new Set([...pkg.narwalRuntime.files, ...(pkg.files ?? [])])) {
		if (name === 'client.js' || name === 'package.json' || BOOTSTRAP_FILES.includes(name)) continue
		await write(name, await repoFile(name))
	}
	/* 分类器是同步的：这里必须是同步读，否则它拿到的是 Promise。 */
	return {
		read: (name) => {
			try { return readFileSync(join(dir, name)) } catch { return undefined }
		},
		dir,
	}
}

/** 造一版归档：引导文件逐字节等于**打包后**仓库内容，运行时文件换新版。 */
async function packedRelease(t, version) {
	const { tarGz } = await import('./helpers/updates-fixtures.mjs')
	const { BOOTSTRAP_FILES } = await import('../runtime-updates.js')
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	pkg.version = version
	const files = []
	for (const name of BOOTSTRAP_FILES) {
		let bytes = await repoFile(name)
		if (name === 'package.json') bytes = Buffer.from(JSON.stringify(pkg, null, 2))
		if (name === 'client.js') bytes = Buffer.from((await buildClient({ version, minify: true })).source)
		files.push([name, bytes])
	}
	/* 只有这一个运行时文件变了。 */
	files.push(['impl.js', Buffer.from('export async function start() { /* shipped */ }')])
	for (const name of new Set([...pkg.narwalRuntime.files, ...(pkg.files ?? [])])) {
		if (name === 'impl.js' || BOOTSTRAP_FILES.includes(name)) continue
		files.push([name, await repoFile(name)])
	}
	return { archive: tarGz(files), pkg }
}

test('a real packed release differing only in the injected client version is still an overlay', async t => {
	const copy = await installedCopy(t)
	const { archive, pkg } = await packedRelease(t, '0.6.5')
	/* 用真实文件的 Map 喂给分类器，读写都走磁盘。 */
	const files = await readTar(archive)
	const result = classifyRelease(files, path => copy.read(path), '0.6.5')
	assert.equal(result.mode, 'overlay', 'shipping a new version must not force a whole-package update by itself')
	assert.equal(pkg.version, '0.6.5')
})

test('the real minified client differs only at the marked literal when the Narwal release version changes', async () => {
	const a = Buffer.from((await buildClient({ version: '0.6.5', minify: true })).source)
	const b = Buffer.from((await buildClient({ version: '0.6.6', minify: true })).source)
	assert.match(a.toString(), /="0\.6\.5"\/\*!@narwal-client-version\*\//)
	assert.match(b.toString(), /="0\.6\.6"\/\*!@narwal-client-version\*\//)
	assert.notDeepEqual(a, b, 'the release version must actually be injected')
	assert.deepEqual(normalizeBootstrap('client.js', a), normalizeBootstrap('client.js', b))
})

/* 只解析 npm 风格 tar.gz，供上面的真实文件用例使用。 */
async function readTar(archive) {
	const { gunzipSync } = await import('node:zlib')
	const tar = gunzipSync(archive)
	const files = new Map()
	let offset = 0
	while (offset + 512 <= tar.length && tar[offset] !== 0) {
		const header = tar.subarray(offset, offset + 512)
		const name = header.toString('utf8', 0, 100).split('\0', 1)[0]
		const sizeText = header.toString('ascii', 124, 136).split('\0', 1)[0].trim()
		const size = Number.parseInt(sizeText, 8)
		const start = offset + 512
		const path = name.startsWith('package/') ? name.slice('package/'.length) : name
		if (path && !path.endsWith('/')) files.set(path, tar.subarray(start, start + size))
		offset = start + Math.ceil(size / 512) * 512
	}
	return files
}

/**
 * 引导文件清单必须涵盖「谁在 import 谁」的真实边界：`impl.js` 静态 import 的模块
 * 一定不能是引导文件（否则 overlay 不会拷它，stage 之后 import 必然失败）。
 */
test('the bootstrap list never contains a module that only the runtime entry imports', async () => {
	const { BOOTSTRAP_FILES } = await import('../runtime-updates.js')
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const overlayable = new Set(pkg.narwalRuntime.files)
	/* `impl.js` 是运行时入口：它自己的静态依赖必须全部可 overlay。 */
	const impl = (await repoFile('impl.js')).toString('utf8')
	const imports = [...impl.matchAll(/from\s*['"]\.\/([^'"?]+)/g)].map(match => match[1])
	assert.ok(imports.length > 10)
	for (const name of imports) {
		assert.equal(BOOTSTRAP_FILES.includes(name), false, `${name} is imported by impl.js and must not be a bootstrap file`)
		assert.ok(overlayable.has(name), `${name} is imported by impl.js and must be shipped with the runtime overlay`)
	}
})

/**
 * 引导壳自己的静态依赖也必须整体随包。`plugin-updates.js` 是引导文件，它静态 import
 * 了 `update-policy.js`：如果后者被列成运行时文件，只改它的发布会判成 overlay，而
 * overlay 里的那一份永远不会被加载（引导壳按自己的位置解析 `./update-policy.js`），
 * 新逻辑会静默失效。
 */
test('every module imported by a bootstrap file is itself a bootstrap file', async () => {
	const { BOOTSTRAP_FILES } = await import('../runtime-updates.js')
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const overlayable = new Set(pkg.narwalRuntime.files)
	for (const name of BOOTSTRAP_FILES) {
		if (!name.endsWith('.js')) continue
		const source = (await repoFile(name)).toString('utf8')
		for (const [, dependency] of source.matchAll(/from\s*['"]\.\/([^'"?]+)/g)) {
			assert.equal(overlayable.has(dependency), false, `${dependency} is imported by bootstrap ${name} and must not be overlayable`)
		}
	}
})

test('every vendored Maid Host module is packaged in the overlay, never the bootstrap', async () => {
	const { BOOTSTRAP_FILES } = await import('../runtime-updates.js')
	const hostDir = new URL('../maid/host/', import.meta.url)
	const host = (await readdir(hostDir)).filter(name => name.endsWith('.js')).map(name => `maid/host/${name}`).sort()
	const pkg = JSON.parse(await repoFile('package.json'))
	const onlyMaidHost = paths => paths.filter(path => path.startsWith('maid/host/')).sort()
	assert.ok(host.includes('maid/host/start.js'))
	assert.deepEqual(onlyMaidHost(pkg.files), host)
	assert.deepEqual(onlyMaidHost(pkg.narwalRuntime.files), host)
	assert.deepEqual(onlyMaidHost(BOOTSTRAP_FILES), [])
})

test('the merged distribution has no embedded Maid installer or nested archives', async () => {
	const pkg = JSON.parse(await repoFile('package.json'))
	for (const name of [...pkg.files, ...pkg.narwalRuntime.files]) {
		assert.doesNotMatch(name, /(?:maid-install\.js|\.tgz)$/)
	}
	for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'devDependencies']) {
		assert.ok(!Object.hasOwn(pkg[section] ?? {}, '@ceasarxuu/dsh-maid'))
		assert.ok(!pkg[section]?.includes?.('@ceasarxuu/dsh-maid'))
	}
})

/* ---------------- 测试自己必须收好自己的临时目录 ---------------- */

test('every test file that creates a temp directory also registers a cleanup', async t => {
	/*
	 * 复核问题：`impl-smoke` 与 `plugin-updates-impl-rejection` 建的临时 profile/state/cache
	 * 都没有 `after` 清理，每跑一次全套就漏 8 个目录。CI 用唯一 TMPDIR 包裹之后，这类
	 * 泄漏会让「跑完的目录树」不再是空。这里静态守一道：建目录的文件必须同时出现清理。
	 */
	const { readdir, readFile } = await import('node:fs/promises')
	const here = new URL('./', import.meta.url)
	const files = (await readdir(here)).filter(name => name.endsWith('.test.mjs'))
	const offenders = []
	for (const name of files) {
		const text = await readFile(new URL(name, here), 'utf8')
		const creates = /\b(mkdtemp|mkdtempSync)\s*\(/.test(text)
		if (!creates) continue
		/* 接受两种写法：用例级 `t.after(...)` 或模块级 `after(...)`。 */
		const cleans = /\bt\.after\s*\(/.test(text) || /(^|[^.\w])after\s*\(/m.test(text)
		if (!cleans) offenders.push(name)
	}
	assert.deepEqual(offenders, [], `these test files create temp dirs without cleanup: ${offenders.join(', ')}`)

	/* 清理必须用自己的路径，不能读可能被同进程其它文件覆盖的环境变量。 */
	const envReaders = []
	for (const name of files) {
		const text = await readFile(new URL(name, here), 'utf8')
		if (/rmSync\s*\(\s*process\.env\./.test(text)) envReaders.push(name)
	}
	assert.deepEqual(envReaders, [], `cleanup must not read process.env: ${envReaders.join(', ')}`)
})

/**
 * #9 D2-A：中继存储与拨号模块必须同时随整包和 overlay 发布。
 *
 * `relay-v2.js` 是运行时入口，它静态 import 的这些模块漏在任一清单里都会让
 * overlay 之后的 `import` 直接失败（引导壳不会替它补齐）。
 */
test('relay access storage and dialer ship in both the tarball and the runtime overlay', async () => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const modules = ['relay-access-store.js', 'relay-access-schema.js', 'relay-pairing-migration.js', 'relay-dialer.js',
		'relay-v2.js', 'relay-origin.js', 'bridge-pairing.js', 'relay-lock.js']
	const missing = modules.flatMap(name => [
		...(pkg.files.includes(name) ? [] : [`files: ${name}`]),
		...(pkg.narwalRuntime.files.includes(name) ? [] : [`narwalRuntime.files: ${name}`]),
	])
	assert.deepEqual(missing, [])
	/* 每个随包文件都必须真实存在，避免清单指向已删除的模块。 */
	for (const name of modules) assert.ok((await repoFile(name)).length > 0, `missing packaged file: ${name}`)
	/* 纯直连契约：运行时入口不再有任何邀请码兑换路径。 */
	const relay = (await repoFile('relay-v2.js')).toString('utf8')
	assert.equal(/NARWAL_RELAY_INVITE/.test(relay), false, 'the env invite entry must stay removed')
	assert.equal(/invites\/redeem/.test(relay), false, 'the redeem client must stay removed')
	assert.equal(/host\.token/.test(relay), false, 'the desktop host credential must stay out of the pairing runtime')
})

/**
 * #9 D2-B：v3 账户/路由客户端、控制器、授权下发与面板模块必须同时随整包和 overlay 发布；
 * 手写模块守住 500 行上限。
 */
test('relay access v3 runtime ships in both manifests and stays reviewable', async () => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const modules = ['relay-access-operations.js', 'relay-access-transactions.js', 'relay-access-http.js',
		'relay-access-controller.js', 'relay-access-session.js', 'relay-access-status.js',
		'relay-access-receipts.js', 'relay-access-revocations.js', 'relay-access-upgrade.js', 'pairing-panel.js', 'vendor/relay-access.mjs']
	const missing = modules.flatMap(name => [
		...(pkg.files.includes(name) ? [] : [`files: ${name}`]),
		...(pkg.narwalRuntime.files.includes(name) ? [] : [`narwalRuntime.files: ${name}`]),
	])
	assert.deepEqual(missing, [])
	for (const name of modules) assert.ok((await repoFile(name)).length > 0, `missing packaged file: ${name}`)
	for (const name of modules.filter(file => file.endsWith('.js'))) {
		const lines = (await repoFile(name)).toString('utf8').replace(/\n$/, '').split('\n').length
		assert.ok(lines <= 500, `${name} exceeds 500 lines: ${lines}`)
	}
})

/**
 * P0 协议产物是金样：`vendor/relay-access.mjs` 的摘要必须与记录一致；有 P0 源码的机器
 * 还要重跑生成器逐字核对，防止手抄协议。
 */
test('the vendored relay access protocol matches its golden metadata', async () => {
	const { createHash } = await import('node:crypto')
	const { existsSync } = await import('node:fs')
	const { join } = await import('node:path')
	const metadata = JSON.parse((await repoFile('vendor/relay-access.sources.json')).toString('utf8'))
	const vendor = await repoFile('vendor/relay-access.mjs')
	assert.equal(metadata.generator, 'scripts/sync-relay-access.mjs')
	assert.equal(metadata.outputSha256, createHash('sha256').update(vendor).digest('hex'))
	for (const [name, digest] of Object.entries(metadata.sources)) assert.match(digest, /^[0-9a-f]{64}$/, name)
	/* P0 源文件全部齐备时才重跑生成器；任一缺失（兄弟仓库已演进）则只依赖已提交的金样摘要（不 skip）。 */
	const { sourceDirectory, check, SOURCE_FILES } = await import('../scripts/sync-relay-access.mjs')
	const directory = sourceDirectory()
	if (SOURCE_FILES.every(name => existsSync(join(directory, name)))) await check({ directory })
})

/**
 * #15 D1：缩略图/图片类型模块必须同时随整包和 overlay 发布。它们被
 * `artifact-downloads.js` / `attachment-uploads.js` 静态 import，漏掉任一份清单
 * 都会让旧手机请求原件或新手机请求缩略图时在 import 阶段直接失败。
 */
test('#15 D1 thumbnail and image-type modules ship in both manifests', async () => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const modules = ['artifact-thumbnails.js', 'artifact-thumbnails-macos.js', 'image-file-types.js']
	const missing = modules.flatMap(name => [
		...(pkg.files.includes(name) ? [] : [`files: ${name}`]),
		...(pkg.narwalRuntime.files.includes(name) ? [] : [`narwalRuntime.files: ${name}`]),
	])
	assert.deepEqual(missing, [])
	for (const name of modules) {
		const text = (await repoFile(name)).toString('utf8')
		assert.ok(text.length > 0, `missing packaged file: ${name}`)
		assert.ok(text.replace(/\n$/, '').split('\n').length <= 500, `${name} exceeds 500 lines`)
	}
})

/**
 * #11 Phase 2 D2：#4 的拆分模块与 #5 的区间模块必须同时随整包和 overlay 发布；
 * 运行时入口与投影模块必须真的接到这些文件，避免清单更新了但代码没接线。
 */
test('#11 D2 local-web wire/gzip and summary-gap modules ship in both manifests', async () => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const modules = ['local-web.js', 'local-web-http.js', 'local-web-wire.js', 'local-web-socket.js',
		'session-summary-gap.js', 'session-transcript.js']
	const missing = modules.flatMap(name => [
		...(pkg.files.includes(name) ? [] : [`files: ${name}`]),
		...(pkg.narwalRuntime.files.includes(name) ? [] : [`narwalRuntime.files: ${name}`]),
	])
	assert.deepEqual(missing, [])
	for (const name of modules) {
		const text = (await repoFile(name)).toString('utf8')
		assert.ok(text.length > 0, `missing packaged file: ${name}`)
		assert.ok(text.replace(/\n$/, '').split('\n').length <= 500, `${name} exceeds 500 lines`)
	}
})

/**
 * #10 D：桌面商业计量模块必须同时随整包和 overlay 发布。它们被 bridge-rpc /
 * relay-v2 / 传输入口静态 import，漏任一份清单都会让 Relay 上的计量在 import 阶段失败。
 */
test('#10 D relay billing modules ship in both manifests and stay reviewable', async () => {
	const pkg = JSON.parse((await repoFile('package.json')).toString('utf8'))
	const modules = ['relay-billing.js', 'relay-billing-snapshot.js', 'relay-billing-http.js',
		'relay-billing-route.js', 'relay-billing-transfer.js', 'relay-billing-sync.js']
	const missing = modules.flatMap(name => [
		...(pkg.files.includes(name) ? [] : [`files: ${name}`]),
		...(pkg.narwalRuntime.files.includes(name) ? [] : [`narwalRuntime.files: ${name}`]),
	])
	assert.deepEqual(missing, [])
	for (const name of modules) {
		const text = (await repoFile(name)).toString('utf8')
		assert.ok(text.length > 0, `missing packaged file: ${name}`)
		assert.ok(text.replace(/\n$/, '').split('\n').length <= 500, `${name} exceeds 500 lines`)
	}
	// 入口真的接线：只改清单没有代码调用时，这里会失败。
	assert.match((await repoFile('bridge-rpc.js')).toString('utf8'), /relay-billing-transfer\.js/)
	assert.match((await repoFile('relay-v2.js')).toString('utf8'), /relay-billing-sync\.js/)
	assert.match((await repoFile('local-web.js')).toString('utf8'), /assertLocalWebAccess/)
})

/**
 * 结果导向：不靠源码正则猜接线，也不只调用辅助函数。解压 `scripts/pack.mjs`
 * 的 tar 包后，从产物里的真实 `bridge-rpc.js` 入口发起 RPC，验证 localWeb wire
 * 与 summary gap 的响应；只要入口接线被移除，这些断言就会失败。
 */
test('the unpacked artifact answers real RPC calls through bridge-rpc.js', { timeout: 120_000 }, async t => {
	const out = await mkdtemp(join(tmpdir(), 'narwal-pack-out-'))
	const cache = await mkdtemp(join(tmpdir(), 'narwal-pack-cache-'))
	t.after(() => rm(out, { recursive: true, force: true }))
	t.after(() => rm(cache, { recursive: true, force: true }))
	const env = { ...process.env, npm_config_cache: cache }
	delete env.NARWAL_NOISE_DIR
	const root = fileURLToPath(new URL('../', import.meta.url))
	execFileSync(process.execPath, [join(root, 'scripts/pack.mjs'), out], { env, stdio: 'ignore' })

	const tarball = (await readdir(out)).find(name => name.endsWith('.tgz'))
	assert.ok(tarball, 'pack must produce a tarball')
	const files = await readTar(await readFile(join(out, tarball)))
	const directory = join(out, 'package')
	for (const [name, bytes] of files) {
		const path = join(directory, name)
		await mkdir(dirname(path), { recursive: true })
		await writeFile(path, bytes)
	}
	const load = name => import(pathToFileURL(join(directory, name)).href)

	/* localWeb 的 RPC 入口：真实 HTTP 上游 + 解包后的 bridge-rpc。 */
	const body = Buffer.from('packed wire body')
	const server = createServer((_request, response) => {
		response.writeHead(200, { 'content-length': String(body.length), 'content-type': 'text/plain' })
		response.end(body)
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => server.close(resolve)))
	const port = server.address().port
	const wire = await load('local-web-wire.js')
	const rpc = await load('bridge-rpc.js')
	assert.equal(typeof rpc.handleDeviceFrame, 'function')

	const sent = []
	const invoked = []
	const grant = {
		port, expiresAt: Date.now() + 60_000, fromLink: false,
		responses: new Map(), sockets: new Map(), wire: 0,
	}
	const bridge = {
		stopping: false, devices: new Map(),
		deps: {
			invoke: async request => {
				invoked.push(request)
				return {
					records: [
						{ type: 'event', event: { type: 'provider/noop', seq: 0, time: 1, data: {} } },
						{ type: 'event', event: { type: 'provider/noop', seq: 1, time: 2, data: {} } },
					],
					hasMore: false,
				}
			},
		},
		send: (_device, frame) => sent.push(frame),
		relayV2: { pairings: { paired: () => true } },
		ctx: { get: () => undefined }, config: {}, localWeb: new Map([['t', grant]]),
	}
	const device = {
		tokenId: 't', sessionId: 'd1', active: true, transport: 'relay', peer: {},
		disposed: false, streams: new Map(), pendingUnsub: new Set(), activityRevision: 0,
	}
	async function call(request) {
		const before = sent.length
		/* 加密传输层已经解析过帧；真实入口按 `device.transport` 直接接收对象。 */
		rpc.handleDeviceFrame(bridge, device, request)
		for (let attempt = 0; attempt < 400; attempt += 1) {
			const frame = sent.slice(before).find(item => item.id === request.id)
			if (frame) return frame
			await new Promise(resolve => setImmediate(resolve))
		}
		assert.fail(`no RPC response for ${request.method}`)
	}

	const opened = await call({
		id: 'i1', ns: 'narwal', method: 'openLocalWeb',
		args: { url: `http://127.0.0.1:${port}/a.txt`, sessionId: 's', wire: 1 },
	})
	assert.equal(opened.ok, true)
	assert.equal(opened.value.wire, 1)
	assert.equal(typeof opened.value.id, 'string')

	const requested = await call({
		id: 'i2', ns: 'narwal', method: 'localWebRequest',
		args: { id: opened.value.id, path: '/a.txt', method: 'GET', headers: {} },
	})
	assert.ok(Buffer.isBuffer(requested.wire), 'the RPC entry must return a wire record')
	const record = wire.decodeLocalWebRecord(6, requested.wire)
	assert.equal(record.header.kind, 'localWebRequest')
	assert.equal(record.header.eof, true)
	assert.deepEqual(record.body, body)

	/* summary gap 的 RPC 入口：私有信封必须被入口消费并投影，不能透传给宿主。 */
	const page = await call({
		id: 'i3', ns: 'session', method: 'page',
		args: {
			request: { address: { kind: 'session', sessionId: 's' }, throughSeq: 10, beforeSeq: 2, maxMessages: 10 },
			narwalTranscript: { mode: 'summary', gapVersion: 1 },
		},
	})
	assert.equal(page.ok, true)
	assert.equal(page.value.gapVersion, 1)
	assert.deepEqual(page.value.records, [{ type: 'gap', fromSeq: 0, toSeq: 1 }])
	assert.ok(invoked.length >= 1)
	assert.equal(JSON.stringify(invoked.at(-1).args).includes('narwalTranscript'), false,
		'the private envelope must not reach the host request')

	/* summary gap 的实时接线：首帧回显 gapVersion 后才创建合并器。 */
	bridge.devices.set(device.sessionId, device)
	let release
	const held = new Promise(resolve => { release = resolve })
	const streamed = [
		{
			type: 'snapshot', header: { id: 'session-1', createdAt: 1_700_000_000_000 },
			cursor: 0, records: [], hasMore: false,
			projections: { asOfSeq: 0, values: { title: 'T', inbox: {} } },
		},
		{ type: 'event', event: { type: 'provider/noop', seq: 1, time: 2, data: {} } },
		{ type: 'event', event: { type: 'provider/noop', seq: 2, time: 3, data: {} } },
	]
	bridge.deps.stream = async () => ({
		[Symbol.asyncIterator]() {
			let index = 0
			return {
				async next() {
					if (index < streamed.length) return { value: streamed[index++], done: false }
					await held
					return { value: undefined, done: true }
				},
				return() { release(); return Promise.resolve({ done: true }) },
			}
		},
		dispose() { release() },
	})
	bridge.disposeStream = (_device, _id, task) => task.handle?.dispose?.()
	const waitForFrame = async (predicate, label) => {
		const deadline = Date.now() + 2000
		while (Date.now() < deadline) {
			const frame = sent.find(predicate)
			if (frame) return frame
			await new Promise(resolve => setTimeout(resolve, 10))
		}
		assert.fail(`no streamed frame: ${label}`)
	}
	rpc.handleDeviceFrame(bridge, device, {
		id: 's2', ns: 'session', method: 'follow', stream: true,
		args: {
			request: { address: { kind: 'session', sessionId: 'session-1' }, activate: true, maxMessages: 10 },
			narwalTranscript: { mode: 'summary', followVersion: 1, gapVersion: 1 },
		},
	})
	const snapshot = await waitForFrame(frame => frame.id === 's2' && frame.item?.type === 'snapshot', 'snapshot')
	assert.equal(snapshot.item.narwalFollow?.gapVersion, 1)
	const gap = await waitForFrame(frame => frame.id === 's2' && frame.item?.type === 'gap', 'realtime gap')
	assert.deepEqual(gap.item, { type: 'gap', fromSeq: 1, toSeq: 2 })
	rpc.handleDeviceFrame(bridge, device, { unsubscribe: true, id: 's2' })
	await new Promise(resolve => setImmediate(resolve))
})
