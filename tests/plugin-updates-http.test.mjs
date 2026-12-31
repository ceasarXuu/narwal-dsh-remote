// HTTP 面板端点与真实归档的 stage()：202 语义、loopback/Host/Origin 边界，以及完整性校验。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import test from 'node:test'

import { createPluginUpdates } from '../plugin-updates.js'
import { createRuntimeUpdates } from '../runtime-updates.js'
import {
	buildRepoRelease, jsonResponse, overlayStage, scriptedFetch,
	sha512Hex, sha512Integrity, table, tempDir,
} from './helpers/updates-fixtures.mjs'

function controller(t, { runtimeUpdates, activate, restore, directory, fetcher, installed = '0.6.4', config = {} } = {}) {
	return createPluginUpdates({
		config, directory, bundledVersion: '0.6.4',
		log: () => {},
		runtimeUpdates: runtimeUpdates ?? null,
		activate: activate ?? (async () => {}),
		restore: restore ?? (async () => {}),
		fetcher,
		/* 正常运行中磁盘上的包与这份代码同版本；需要模拟「已换包」时再覆盖。 */
		readManifest: () => JSON.stringify({ version: installed }),
	})
}

/* ---------------- HTTP 面板端点 ---------------- */

async function panelServer(t, updates) {
	const { createServer } = await import('node:http')
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const panel = {
		stopping: false, updates,
		ctx: { logger: () => ({ info() {}, warn() {} }) },
		log: { info() {}, warn() {} },
		store: { dir: await tempDir(t), list: () => [] },
		devices: new Map(), traffic: { snapshot: () => ({}) },
		hostLabel: () => 'update-panel', findToken: () => null, config: {},
	}
	const server = createServer((req, res) => { void handlePanelRequest(panel, req, res) })
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
	return { panel, origin: `http://127.0.0.1:${server.address().port}` }
}

/** 只用来验证 Host 判定：undici 的 fetch 会把 Host 改写回真实地址。 */
async function hostHeaderStatus(t, origin, host) {
	const { request } = await import('node:http')
	const { port } = new URL(origin)
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: '/plugin-update', method: 'GET', headers: { host, connection: 'close' } }, (res) => {
			res.resume()
			res.on('end', () => resolve(res.statusCode))
		})
		req.on('error', reject)
		req.end()
	})
}

async function panelCall(t, origin, { method = 'GET', path = '/plugin-update', body, headers = {} } = {}) {
	const response = await fetch(new URL(path, origin), {
		method,
		headers: {
			connection: 'close',
			...(body !== undefined && { 'content-type': 'application/json' }),
			...headers,
		},
		...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
	})
	const text = await response.text()
	return { status: response.status, headers: response.headers, text, json: text ? JSON.parse(text) : null }
}

/** 每个控制器都落一个临时状态目录：任何用例都不许往仓库里写文件。 */
async function httpController(t, { fetcher, runtimeUpdates, installed, config, activate } = {}) {
	return controller(t, {
		directory: await tempDir(t),
		runtimeUpdates: runtimeUpdates ?? overlayStage(),
		...(activate !== undefined && { activate }),
		fetcher: fetcher ?? scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })]).fetcher,
		...(installed !== undefined && { installed }),
		...(config !== undefined && { config }),
	})
}

test('GET /plugin-update reports version, switch, and the running runtime without secrets', async t => {
	const updates = await httpController(t)
	const { origin } = await panelServer(t, updates)
	const result = await panelCall(t, origin)
	assert.equal(result.status, 200)
	assert.equal(result.headers.get('cache-control'), 'no-store')
	assert.equal(result.json.bundleVersion, '0.6.4')
	assert.equal(result.json.activeVersion, '0.6.4')
	assert.equal(result.json.autoUpdate, true)
	assert.equal(Object.hasOwn(result.json, 'token'), false)
	assert.equal(Object.hasOwn(result.json, 'secret'), false)
	/* 收敛后不再上报整包能力：插件没有任何安装动作。 */
	assert.equal(Object.hasOwn(result.json, 'capability'), false)
	assert.equal(Object.hasOwn(result.json, 'installSource'), false)
})

test('POST /plugin-update rejects non-JSON and oversized bodies', async t => {
	const dir = await tempDir(t)
	const updates = await httpController(t)
	const { origin } = await panelServer(t, updates)
	const text = await fetch(new URL('/plugin-update', origin), {
		method: 'POST', headers: { connection: 'close', 'content-type': 'text/plain' }, body: 'x',
	})
	assert.equal(text.status, 415)

	const huge = await panelCall(t, origin, { method: 'POST', body: { action: 'check', padding: 'x'.repeat(4096) } })
	assert.equal(huge.status, 413)
})

test('POST /plugin-update answers 202 for an accepted runtime switch and never blocks on it', async t => {
	let release
	const gate = new Promise(done => { release = done })
	const updates = await httpController(t, { activate: async () => { await gate } })
	const { origin } = await panelServer(t, updates)
	const result = await panelCall(t, origin, { method: 'POST', body: { action: 'apply' } })
	assert.equal(result.status, 202)
	assert.equal(result.json.ok, true)
	assert.equal(result.headers.get('cache-control'), 'no-store')
	release()
	await updates.settled()
	assert.equal(updates.snapshot().status, 'updated')
})

test('a whole-package candidate answers 409 with the manual instruction instead of 202', async t => {
	const updates = await httpController(t, { runtimeUpdates: overlayStage({ mode: 'bundle' }) })
	const { origin } = await panelServer(t, updates)
	const result = await panelCall(t, origin, { method: 'POST', body: { action: 'apply' } })
	assert.equal(result.status, 409)
	assert.equal(result.json.ok, false)
	assert.equal(result.json.error, 'manual')
	assert.equal(result.json.state.status, 'manual')
	assert.equal(result.json.state.manualVersion, '0.6.5')
})

test('POST /plugin-update set-auto and check answer the fresh snapshot', async t => {
	const dir = await tempDir(t)
	const updates = await httpController(t)
	const { origin } = await panelServer(t, updates)
	const off = await panelCall(t, origin, { method: 'POST', body: { action: 'set-auto', enabled: false } })
	assert.equal(off.status, 200)
	assert.equal(off.json.state.autoUpdate, false)
	const checked = await panelCall(t, origin, { method: 'POST', body: { action: 'check' } })
	assert.equal(checked.status, 200)
	assert.equal(checked.json.status, 'available')
	assert.equal(checked.json.candidateVersion, '0.6.5')
	const bad = await panelCall(t, origin, { method: 'POST', body: { action: 'nope' } })
	assert.equal(bad.status, 400)
})

test('the update endpoint requires loopback with a legal Host and Origin, and ignores pairing tokens', async t => {
	const updates = await httpController(t)
	const { origin } = await panelServer(t, updates)
	/* 合法 Host 才能进来：否则 DNS rebinding 可以借本机回环地址打这个端点。
	 * fetch（undici）不允许改 Host，这里用 http.request 直接构造。 */
	assert.equal(await hostHeaderStatus(t, origin, 'narwal.example.com'), 403)
	assert.equal(await hostHeaderStatus(t, origin, '127.0.0.1'), 200)
	/* 第三方网页的 Origin 一律拒绝（CSRF）；本机面板与 dsh-app:// 允许。 */
	assert.equal((await panelCall(t, origin, { headers: { origin: 'https://evil.example' } })).status, 403)
	assert.equal((await panelCall(t, origin, { headers: { origin: 'dsh-app://app' } })).status, 200)
	/* 配对令牌不是这个端点的凭据：带上也不会改变判定，更不会从远端放行。 */
	const withToken = await panelCall(t, origin, { path: '/plugin-update?token=abcdef' })
	assert.equal(withToken.status, 200)
	assert.equal(withToken.json.activeVersion, '0.6.4')
})

test('a locked switch keeps the panel switch disabled and explains why', async t => {
	const updates = await httpController(t, { config: { autoUpdate: false } })
	const { origin } = await panelServer(t, updates)
	const state = await panelCall(t, origin)
	assert.equal(state.json.autoUpdate, false)
	assert.equal(state.json.autoUpdateLocked, true)
	const attempt = await panelCall(t, origin, { method: 'POST', body: { action: 'set-auto', enabled: true } })
	assert.equal(attempt.status, 409)
	assert.equal(attempt.json.error, 'locked-by-config')
})
/* ---------------- stage()：真实归档 + 完整性校验 ---------------- */

test('stage() verifies the registry digest and content-addresses the overlay release', async t => {
	const dir = await tempDir(t)
	const release = await buildRepoRelease()
	const integrity = await sha512Integrity(release.archive)
	const { createHash } = await import('node:crypto')
	const hash = createHash('sha512').update(release.archive).digest('hex')
	const tarball = 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.6.tgz'
	const fetcher = async (url) => {
		if (String(url) === 'https://registry.npmjs.org/narwal-dsh-remote/0.6.6') {
			return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball, integrity } })
		}
		return new Response(release.archive, { status: 200 })
	}
	const { createRuntimeUpdates } = await import('../runtime-updates.js')
	const updates = createRuntimeUpdates(dir, '0.6.5', fetcher)
	const staged = await updates.stage('0.6.6')
	assert.equal(staged.mode, 'overlay')
	assert.equal(staged.version, '0.6.6')
	assert.equal(staged.hash, hash)
	assert.equal(basename(staged.entry), 'impl.js')
	const stat = await import('node:fs/promises').then(fs => fs.stat(staged.entry))
	assert.equal(stat.isFile(), true, 'the staged entry must exist on disk')

	/* 记住这一次：下次启动优先用它，并且能读出被拒绝的版本。 */
	updates.remember(staged, undefined, '0.6.7')
	const installed = updates.installed()
	assert.equal(installed.releases.length, 1)
	assert.equal(installed.releases[0].version, '0.6.6')
	assert.equal(installed.rejected, '0.6.7')
})

test('stage() refuses a tampered archive and never writes a release', async t => {
	const dir = await tempDir(t)
	const release = await buildRepoRelease()
	const integrity = await sha512Integrity(Buffer.from('something else'))
	const tarball = 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.6.tgz'
	const fetcher = async (url) => (String(url).endsWith('/0.6.6')
		? jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball, integrity } })
		: new Response(release.archive, { status: 200 }))
	const { createRuntimeUpdates } = await import('../runtime-updates.js')
	const updates = createRuntimeUpdates(dir, '0.6.5', fetcher)
	await assert.rejects(updates.stage('0.6.6'), /integrity/)
	assert.deepEqual(updates.installed().releases, [])
})

test('stage() refuses metadata whose tarball URL or name does not match', async t => {
	const dir = await tempDir(t)
	const release = await buildRepoRelease()
	const integrity = await sha512Integrity(release.archive)
	const fetchFor = (metadata) => async (url) => (String(url).endsWith('/0.6.6')
		? jsonResponse(metadata)
		: new Response(release.archive, { status: 200 }))
	const { createRuntimeUpdates } = await import('../runtime-updates.js')
	const wrongUrl = createRuntimeUpdates(dir, '0.6.5', fetchFor({
		name: 'narwal-dsh-remote', version: '0.6.6',
		dist: { tarball: 'https://evil.example/x.tgz', integrity },
	}))
	await assert.rejects(wrongUrl.stage('0.6.6'), /Untrusted/)
	const wrongName = createRuntimeUpdates(dir, '0.6.5', fetchFor({
		name: 'other-package', version: '0.6.6',
		dist: { tarball: 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.6.tgz', integrity },
	}))
	await assert.rejects(wrongName.stage('0.6.6'), /Untrusted/)
})

test('stage() refuses older, already-rejected, and malformed versions without any download', async t => {
	const dir = await tempDir(t)
	let calls = 0
	const updates = (await import('../runtime-updates.js')).createRuntimeUpdates(dir, '0.6.5', async () => { calls += 1; return new Response('') })
	assert.equal(await updates.stage('0.6.5'), null)
	assert.equal(await updates.stage('0.6.4'), null)
	assert.equal(await updates.stage('0.6.9', '0.6.9'), null)
	assert.equal(await updates.stage('not-a-version'), null)
	assert.equal(calls, 0)
})

test('an overlay release is ignored once the bootstrap format no longer matches', async t => {
	const dir = await tempDir(t)
	const staged = { version: '0.6.6', hash: 'b'.repeat(128) }
	/* 只有真落盘、且 manifest 声明当前格式的发行版才被 existing cache 采纳。 */
	const { mkdir, writeFile } = await import('node:fs/promises')
	await mkdir(`${dir}/${staged.version}-${staged.hash}`, { recursive: true })
	await writeFile(`${dir}/${staged.version}-${staged.hash}/package.json`, JSON.stringify({ narwalRuntime: { format: 1, files: ['impl.js'] } }))
	await writeFile(`${dir}/${staged.version}-${staged.hash}/impl.js`, 'export async function start() {}')
	await writeFile(`${dir}/active.json`, JSON.stringify({ releases: [staged] }))
	const { createRuntimeUpdates } = await import('../runtime-updates.js')
	const updates = createRuntimeUpdates(dir, '0.6.5', async () => new Response(''))
	assert.deepEqual(updates.installed().releases, [], 'a format-1 release must not be loaded by the format-2 bootstrap')
})

test('stage() accepts a 5.2 MiB archive under the 16 MiB limit and rejects > 16 MiB as too-large without fallback', async t => {
	const { randomBytes } = await import('node:crypto')
	const { tarGz } = await import('./helpers/updates-fixtures.mjs')
	const base = await buildRepoRelease({ version: '0.6.6' })
	// Add an incompressible inert docs file so the compressed .tgz is ~5.2 MiB (> 4 MiB, < 16 MiB).
	const bigArchive = tarGz([...base.files, ['docs/fixture-blob.bin', randomBytes(Math.ceil(5.2 * 1024 * 1024))]])
	assert.ok(bigArchive.length > 5 * 1024 * 1024 && bigArchive.length < 16 * 1024 * 1024, `archive size was ${bigArchive.length}`)
	const integrity = await sha512Integrity(bigArchive)
	const tarball = 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.6.tgz'
	const dir = await tempDir(t)
	const updates = createRuntimeUpdates(dir, '0.6.5', async (url) => {
		if (String(url) === 'https://registry.npmjs.org/narwal-dsh-remote/0.6.6') {
			return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball, integrity } })
		}
		return new Response(bigArchive, { status: 200 })
	})
	const staged = await updates.stage('0.6.6')
	assert.equal(staged.mode, 'overlay')
	assert.equal(staged.version, '0.6.6')

	const tooBigCalls = []
	const overLimit = Buffer.alloc(16 * 1024 * 1024 + 1)
	const overDir = await tempDir(t)
	const overUpdates = createRuntimeUpdates(overDir, '0.6.5', async (url) => {
		tooBigCalls.push(String(url))
		if (String(url) === 'https://registry.npmjs.org/narwal-dsh-remote/0.6.6') {
			return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball, integrity } })
		}
		return new Response(overLimit, { status: 200 })
	})
	const { stagingErrorCode } = await import('../update-policy.js')
	await assert.rejects(overUpdates.stage('0.6.6'), (err) => {
		assert.match(err.message, /exceeds size limit/)
		assert.equal(err.code, 'too-large')
		assert.equal(stagingErrorCode(err), 'too-large')
		return true
	})
	assert.equal(tooBigCalls.some(url => url.includes('npmmirror')), false, 'must never fall back on too-large')
})

test('stage() falls back to registry.npmmirror.com with exact 302 cdn.npmmirror.com redirect on primary failure', async t => {
	const release = await buildRepoRelease({ version: '0.6.6' })
	const integrity = await sha512Integrity(release.archive)
	const mirrorMeta = 'https://registry.npmmirror.com/narwal-dsh-remote/0.6.6'
	const mirrorTarball = 'https://registry.npmmirror.com/narwal-dsh-remote/-/narwal-dsh-remote-0.6.6.tgz'
	const cdnTarball = 'https://cdn.npmmirror.com/packages/narwal-dsh-remote/0.6.6/narwal-dsh-remote-0.6.6.tgz'

	for (const primaryFailure of [
		async () => { throw new TypeError('fetch failed') },
		async () => new Response('service unavailable', { status: 503 }),
	]) {
		const calls = []
		const dir = await tempDir(t)
		const updates = createRuntimeUpdates(dir, '0.6.5', async (url, options) => {
			const target = String(url)
			calls.push({ url: target, redirect: options?.redirect })
			if (target.startsWith('https://registry.npmjs.org/')) return primaryFailure()
			if (target === mirrorMeta) {
				return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball: mirrorTarball, integrity } })
			}
			if (target === mirrorTarball) {
				return new Response(null, { status: 302, headers: { location: cdnTarball } })
			}
			if (target === cdnTarball) {
				return new Response(release.archive, { status: 200 })
			}
			throw new Error(`unexpected url ${target}`)
		})
		const staged = await updates.stage('0.6.6')
		assert.equal(staged.mode, 'overlay')
		assert.equal(staged.version, '0.6.6')
		assert.deepEqual(calls, [
			{ url: 'https://registry.npmjs.org/narwal-dsh-remote/0.6.6', redirect: 'error' },
			{ url: mirrorMeta, redirect: 'error' },
			{ url: mirrorTarball, redirect: 'manual' },
			{ url: cdnTarball, redirect: 'error' },
		])
	}
})

test('stage() rejects untrusted 302 redirects and second redirect hops from npmmirror without following', async t => {
	const { stagingErrorCode } = await import('../update-policy.js')
	const release = await buildRepoRelease({ version: '0.6.6' })
	const integrity = await sha512Integrity(release.archive)
	const mirrorMeta = 'https://registry.npmmirror.com/narwal-dsh-remote/0.6.6'
	const mirrorTarball = 'https://registry.npmmirror.com/narwal-dsh-remote/-/narwal-dsh-remote-0.6.6.tgz'
	const cdnTarball = 'https://cdn.npmmirror.com/packages/narwal-dsh-remote/0.6.6/narwal-dsh-remote-0.6.6.tgz'

	for (const location of [
		'https://evil.example/packages/narwal-dsh-remote/0.6.6/narwal-dsh-remote-0.6.6.tgz',
		`${cdnTarball}?extra=1`,
		'http://cdn.npmmirror.com/packages/narwal-dsh-remote/0.6.6/narwal-dsh-remote-0.6.6.tgz',
		'',
	]) {
		const calls = []
		const dir = await tempDir(t)
		const updates = createRuntimeUpdates(dir, '0.6.5', async (url) => {
			const target = String(url)
			calls.push(target)
			if (target.startsWith('https://registry.npmjs.org/')) return new Response('', { status: 503 })
			if (target === mirrorMeta) {
				return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball: mirrorTarball, integrity } })
			}
			if (target === mirrorTarball) {
				return new Response(null, { status: 302, headers: location ? { location } : {} })
			}
			throw new Error(`must not follow untrusted redirect to ${target}`)
		})
		await assert.rejects(updates.stage('0.6.6'), (err) => {
			assert.equal(err.code, 'untrusted-archive')
			assert.equal(stagingErrorCode(err), 'untrusted-archive')
			return true
		})
		assert.deepEqual(calls, [
			'https://registry.npmjs.org/narwal-dsh-remote/0.6.6',
			mirrorMeta,
			mirrorTarball,
		])
	}

	// Second redirect hop on cdn.npmmirror.com must also be rejected as untrusted-archive.
	const dir = await tempDir(t)
	const updates = createRuntimeUpdates(dir, '0.6.5', async (url) => {
		const target = String(url)
		if (target.startsWith('https://registry.npmjs.org/')) return new Response('', { status: 503 })
		if (target === mirrorMeta) {
			return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball: mirrorTarball, integrity } })
		}
		if (target === mirrorTarball) {
			return new Response(null, { status: 302, headers: { location: cdnTarball } })
		}
		if (target === cdnTarball) {
			return new Response(null, { status: 302, headers: { location: 'https://evil.example/second.tgz' } })
		}
		throw new Error(`unexpected ${target}`)
	})
	await assert.rejects(updates.stage('0.6.6'), (err) => {
		assert.equal(err.code, 'untrusted-archive')
		assert.equal(stagingErrorCode(err), 'untrusted-archive')
		return true
	})
})

test('stage() never falls back to npmmirror on integrity mismatch or untrusted metadata', async t => {
	const release = await buildRepoRelease({ version: '0.6.6' })
	const badIntegrity = await sha512Integrity(Buffer.from('wrong'))
	const goodIntegrity = await sha512Integrity(release.archive)
	const tarball = 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.6.tgz'

	const integrityCalls = []
	const integrityUpdates = createRuntimeUpdates(await tempDir(t), '0.6.5', async (url) => {
		integrityCalls.push(String(url))
		if (String(url).endsWith('/0.6.6')) {
			return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball, integrity: badIntegrity } })
		}
		return new Response(release.archive, { status: 200 })
	})
	await assert.rejects(integrityUpdates.stage('0.6.6'), /integrity/)
	assert.equal(integrityCalls.some(url => url.includes('npmmirror')), false)

	const metaCalls = []
	const metaUpdates = createRuntimeUpdates(await tempDir(t), '0.6.5', async (url) => {
		metaCalls.push(String(url))
		return jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: { tarball: 'https://evil.example/x.tgz', integrity: goodIntegrity } })
	})
	await assert.rejects(metaUpdates.stage('0.6.6'), /Untrusted/)
	assert.equal(metaCalls.some(url => url.includes('npmmirror')), false)
})
