// 兼容表客户端：命中 / 漏项 / 损坏 / 超时 / ETag 304 / 6h TTL，以及「有效表无候选绝不回退 npm」。
//
// 发布渠道的封闭性（技术经理约束 10）在这里被逐条钉住。
//
// 运行：node --test 'tests/**/*.test.mjs'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { canonicalVersion, createCompatClient, parseCompatTable } from '../plugin-compat.js'
import { jsonResponse, scriptedFetch, table, tableResponse, tempDir } from './helpers/updates-fixtures.mjs'

/* ---------------- 兼容表解析 ---------------- */

test('canonicalVersion accepts only plain X.Y.Z', () => {
	assert.equal(canonicalVersion('0.6.5'), '0.6.5')
	for (const bad of ['v0.6.5', '0.6', '0.6.5-beta.1', '^0.6.5', '00.6.5', ' 0.6.5', '0.6.5\n', 6.5, null]) {
		assert.equal(canonicalVersion(bad), null, `accepted ${String(bad)}`)
	}
})

test('parseCompatTable requires format 1, canonical versions, and latest as the highest compatible', () => {
	const ok = parseCompatTable(JSON.stringify({
		format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['0.6.4', '0.6.5'] } },
	}))
	assert.equal(ok.get('narwal-dsh-remote').latest, '0.6.5')

	const rejected = [
		{ format: 2, plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['0.6.5'] } } },
		{ format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['0.6.4'] } } },
		{ format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.4', compatible: ['0.6.4', '0.6.5'] } } },
		{ format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['0.6.5', 'bad'] } } },
		{ format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: [] } } },
		{ format: 1, plugins: { 'narwal-dsh-remote': { compatible: ['0.6.5'] } } },
		{ format: 1, plugins: [] },
		{ format: 1 },
		[],
	]
	for (const value of rejected) assert.equal(parseCompatTable(JSON.stringify(value)), null)
	assert.equal(parseCompatTable('not json'), null)
	assert.equal(parseCompatTable(''), null)
})
/* ---------------- 兼容表客户端 ---------------- */

function compatFor(t, directory, fetcher, extra = {}) {
	return createCompatClient({ directory, fetcher, log: () => {}, ...extra })
}

test('a fresh table yields its latest compatible version and is cached as 0600', async t => {
	const dir = await tempDir(t)
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	const client = compatFor(t, dir, fetcher)
	const answer = await client.resolve('0.6.4')
	assert.deepEqual(answer, { source: 'compat-table', status: 'available', version: '0.6.5' })
	assert.equal(calls.length, 1)
	assert.equal(calls[0].options.redirect, 'error')
	const cache = JSON.parse(await readFile(client.file, 'utf8'))
	assert.equal(cache.plugins['narwal-dsh-remote'].latest, '0.6.5')
	if (process.platform !== 'win32') {
		assert.equal((await stat(client.file)).mode & 0o077, 0, 'cache must be 0600')
	} else {
		assert.ok((await stat(client.file)).isFile())
	}
})

test('a valid table without this plugin never falls back to npm', async t => {
	const dir = await tempDir(t)
	const { fetcher, calls } = scriptedFetch([tableResponse({ 'dsh-maid': { latest: '0.1.16', compatible: ['0.1.16'] } })])
	const client = compatFor(t, dir, fetcher)
	assert.deepEqual(await client.resolve('0.6.4'), { source: 'compat-table', status: 'not-listed', version: null })
	assert.equal(calls.filter(c => c.url.includes('registry.npmjs.org')).length, 0, 'must not query npm')
})

test('a valid table whose latest is not newer reports up-to-date and never queries npm', async t => {
	const dir = await tempDir(t)
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.3', compatible: ['0.6.3'] })])
	const client = compatFor(t, dir, fetcher)
	const answer = await client.resolve('0.6.3')
	assert.equal(answer.status, 'up-to-date')
	assert.equal(calls.filter(c => c.url.includes('registry.npmjs.org')).length, 0)
})

test('a corrupt table is refused, and with no cache the client falls back to stable npm latest only', async t => {
	const dir = await tempDir(t)
	const { fetcher, calls } = scriptedFetch([
		new Response('<html>oops</html>', { status: 200 }),
		jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.6', dist: {} }),
	])
	const client = compatFor(t, dir, fetcher)
	assert.deepEqual(await client.resolve('0.6.5'), { source: 'npm-latest', status: 'available', version: '0.6.6' })
	assert.equal(calls[1].url, 'https://registry.npmjs.org/narwal-dsh-remote/latest')
})

test('npm fallback still refuses prereleases and older versions', async t => {
	const dir = await tempDir(t)
	const { fetcher } = scriptedFetch([
		new Response('', { status: 500 }),
		jsonResponse({ name: 'narwal-dsh-remote', version: '0.7.0-rc.1' }),
	])
	assert.deepEqual(await compatFor(t, dir, fetcher).resolve('0.6.5'), { source: 'npm-latest', status: 'unavailable', version: null })

	/*
	 * npm 的 `latest` 等于或落后于当前版本时，只能说明「npm 上没有更高的」。
	 * 表本身是失效的，所以这**不是**兼容表证实的「已是最新」：给 `unverified`，
	 * 由控制器按「未能确认」处理，不许洗掉一条仍在等待用户处置的指引。
	 */
	const older = await tempDir(t)
	const second = scriptedFetch([
		new Response('', { status: 500 }),
		jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.5' }),
	])
	assert.equal((await compatFor(t, older, second.fetcher).resolve('0.6.5')).status, 'unverified')

	const behind = await tempDir(t)
	const third = scriptedFetch([
		new Response('', { status: 500 }),
		jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.4' }),
	])
	assert.equal((await compatFor(t, behind, third.fetcher).resolve('0.6.5')).status, 'unverified', 'an older npm latest is not a confirmed "no update"')
})

test('a cache with a filtered-out compatible entry is refused exactly like the online table', async t => {
	/*
	 * 复核问题：缓存读取另写了一份 `.filter(Boolean)` 校验，同一份 `["0.6.6","bad"]`
	 * 在线 parse 得到 null（整张表作废），缓存却还能给出 available 0.6.6。
	 */
	const dir = await tempDir(t)
	await writeFile(join(dir, 'compat-cache.json'), JSON.stringify({
		version: 1, fetchedAt: Date.now(),
		plugins: { 'narwal-dsh-remote': { latest: '0.6.6', compatible: ['0.6.6', 'bad'] } },
	}))
	assert.equal(parseCompatTable(JSON.stringify({
		format: 1, plugins: { 'narwal-dsh-remote': { latest: '0.6.6', compatible: ['0.6.6', 'bad'] } },
	})), null, 'the online parser refuses this entry')

	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	const answer = await compatFor(t, dir, fetcher).resolve('0.6.4')
	assert.equal(answer.version, '0.6.5', 'the broken cache must not answer with 0.6.6')
	assert.equal(calls.length, 1, 'the broken cache must be re-fetched, not trusted')
})

test('a cache that exceeds the entry limit is refused instead of being trusted', async t => {
	const dir = await tempDir(t)
	const compatible = Array.from({ length: 201 }, (_, index) => `0.6.${index}`)
	await writeFile(join(dir, 'compat-cache.json'), JSON.stringify({
		version: 1, fetchedAt: Date.now(),
		plugins: { 'narwal-dsh-remote': { latest: '0.6.200', compatible } },
	}))
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	const answer = await compatFor(t, dir, fetcher).resolve('0.6.4')
	assert.equal(answer.version, '0.6.5', 'an oversized compatible list must not be honoured')
	assert.equal(calls.length, 1)
})

test('a timeout is a network failure, not an empty result', async t => {
	const dir = await tempDir(t)
	const { fetcher } = scriptedFetch([
		async () => { throw new DOMException('The operation was aborted', 'TimeoutError') },
		async () => { throw new DOMException('The operation was aborted', 'TimeoutError') },
	])
	assert.deepEqual(await compatFor(t, dir, fetcher).resolve('0.6.4'), { source: 'npm-latest', status: 'unavailable', version: null })
})

test('the table request is bounded: 8s timeout, redirects refused, 64 KiB limit', async t => {
	const dir = await tempDir(t)
	const seen = []
	const { fetcher } = scriptedFetch([(url, options) => {
		seen.push(options)
		return new Response('x'.repeat(70 * 1024), { status: 200, headers: { 'content-type': 'application/json' } })
	}, new Response('', { status: 500 })])
	const client = compatFor(t, dir, fetcher)
	await client.resolve('0.6.4')
	assert.equal(seen[0].redirect, 'error')
	assert.ok(seen[0].signal, 'the table fetch must carry an abort signal')
	/* 超限的表作废：已经写了缓存就说明没有按大小截断。 */
	await assert.rejects(readFile(client.file, 'utf8'))
})

test('ETag revalidation: 304 keeps the cached table and refreshes its timestamp', async t => {
	const dir = await tempDir(t)
	let clock = 1_000_000
	const { fetcher, calls } = scriptedFetch([
		table({ latest: '0.6.5', compatible: ['0.6.5'] }, { etag: '"v1"' }),
		new Response(null, { status: 304 }),
	])
	const client = compatFor(t, dir, fetcher, { now: () => clock })
	assert.equal((await client.resolve('0.6.4')).version, '0.6.5')
	/* 6 小时后重新验证，带 if-none-match。 */
	clock += 6 * 60 * 60_000 + 1
	assert.equal((await client.resolve('0.6.4')).version, '0.6.5')
	assert.equal(calls[1].options.headers['if-none-match'], '"v1"')
	const cache = JSON.parse(await readFile(client.file, 'utf8'))
	assert.equal(cache.fetchedAt, clock, 'a 304 must refresh the verification time')
})

test('within the TTL the cache answers without touching the network', async t => {
	const dir = await tempDir(t)
	let clock = 1_000_000
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	const client = compatFor(t, dir, fetcher, { now: () => clock })
	await client.resolve('0.6.4')
	clock += 60 * 60_000
	await client.resolve('0.6.4')
	assert.equal(calls.length, 1)
})

test('an unreachable table still uses the last valid cache instead of npm', async t => {
	const dir = await tempDir(t)
	let clock = 1_000_000
	const { fetcher, calls } = scriptedFetch([
		table({ latest: '0.6.5', compatible: ['0.6.5'] }),
		async () => { throw new Error('offline') },
	])
	const client = compatFor(t, dir, fetcher, { now: () => clock })
	await client.resolve('0.6.4')
	clock += 7 * 60 * 60_000
	assert.equal((await client.resolve('0.6.4')).version, '0.6.5')
	assert.equal(calls.filter(c => c.url.includes('registry.npmjs.org')).length, 0)
})

test('a corrupt cache file is ignored, not trusted', async t => {
	const dir = await tempDir(t)
	await writeFile(join(dir, 'compat-cache.json'), '{"version":1,"fetchedAt":1,"plugins":{"x":{"latest":"9.9.9"}}}')
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	const answer = await compatFor(t, dir, fetcher).resolve('0.6.4')
	assert.equal(answer.version, '0.6.5')
	assert.equal(calls.length, 1, 'the broken cache must not satisfy the lookup')
})

/* ---------------- 缓存与线上表使用同一套校验 ---------------- */

test('a cache whose latest is not the highest compatible entry is not trusted', async t => {
	const dir = await tempDir(t)
	/* 被改坏的缓存：compatible 里有一个比 latest 更高的版本。 */
	await writeFile(join(dir, 'compat-cache.json'), JSON.stringify({
		version: 1, fetchedAt: Date.now(),
		plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['0.6.5', '0.6.9'] } },
	}))
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	const answer = await compatFor(t, dir, fetcher).resolve('0.6.4')
	assert.equal(answer.version, '0.6.5')
	assert.equal(calls.length, 1, 'an invalid cache must not satisfy the lookup')
})

test('a cache whose latest is absent from compatible is refused', async t => {
	const dir = await tempDir(t)
	await writeFile(join(dir, 'compat-cache.json'), JSON.stringify({
		version: 1, fetchedAt: Date.now(),
		plugins: { 'narwal-dsh-remote': { latest: '0.6.9', compatible: ['0.6.5'] } },
	}))
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	assert.equal((await compatFor(t, dir, fetcher).resolve('0.6.4')).version, '0.6.5')
	assert.equal(calls.length, 1)
})

test('a cache whose compatible list loses its latest after canonicalisation is refused', async t => {
	const dir = await tempDir(t)
	/* `v0.6.5` 不是规范版本，过滤后 compatible 为空：这份缓存不再能支撑任何结论。 */
	await writeFile(join(dir, 'compat-cache.json'), JSON.stringify({
		version: 1, fetchedAt: Date.now(),
		plugins: { 'narwal-dsh-remote': { latest: '0.6.5', compatible: ['v0.6.5'] } },
	}))
	const { fetcher, calls } = scriptedFetch([table({ latest: '0.6.5', compatible: ['0.6.5'] })])
	assert.equal((await compatFor(t, dir, fetcher).resolve('0.6.4')).version, '0.6.5')
	assert.equal(calls.length, 1, 'a cache with no valid compatible entry must be ignored')
})

test('npmLatest falls back to registry.npmmirror.com on network, HTTP, timeout, and invalid JSON errors', async t => {
	const cases = [
		{ name: 'network', fail: async () => { throw new TypeError('fetch failed') } },
		{ name: 'http-502', fail: new Response('', { status: 502 }) },
		{ name: 'timeout', fail: async () => { throw new DOMException('The operation was aborted', 'TimeoutError') } },
		{ name: 'invalid-json', fail: new Response('{bad json', { status: 200, headers: { 'content-type': 'application/json' } }) },
	]
	for (const { name, fail } of cases) {
		const dir = await tempDir(t)
		const { fetcher, calls } = scriptedFetch([
			new Response('', { status: 503 }),
			fail,
			jsonResponse({ name: 'narwal-dsh-remote', version: '0.6.7' }),
		])
		const answer = await compatFor(t, dir, fetcher).resolve('0.6.5')
		assert.deepEqual(answer, { source: 'npm-latest', status: 'available', version: '0.6.7' }, name)
		assert.equal(calls[1].url, 'https://registry.npmjs.org/narwal-dsh-remote/latest', name)
		assert.equal(calls[2].url, 'https://registry.npmmirror.com/narwal-dsh-remote/latest', name)
		assert.equal(calls[2].options.redirect, 'error', name)
	}
})

test('npmLatest still enforces package name and canonical version on npmmirror fallback', async t => {
	const dir = await tempDir(t)
	const { fetcher } = scriptedFetch([
		new Response('', { status: 503 }),
		async () => { throw new TypeError('fetch failed') },
		jsonResponse({ name: 'other-pkg', version: '0.6.7' }),
	])
	assert.deepEqual(await compatFor(t, dir, fetcher).resolve('0.6.5'), { source: 'npm-latest', status: 'unavailable', version: null })

	const preDir = await tempDir(t)
	const pre = scriptedFetch([
		new Response('', { status: 503 }),
		async () => { throw new TypeError('fetch failed') },
		jsonResponse({ name: 'narwal-dsh-remote', version: '0.7.0-alpha.1' }),
	])
	assert.deepEqual(await compatFor(t, preDir, pre.fetcher).resolve('0.6.5'), { source: 'npm-latest', status: 'unavailable', version: null })
})
