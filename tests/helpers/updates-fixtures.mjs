// 自更新测试共用的桩与小工具。
//
// 这个文件不匹配 `*.test.mjs`，所以不会被 test runner 当成用例执行。
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

export async function tempDir(t, prefix = 'narwal-plugin-updates-') {
	const dir = await mkdtemp(join(tmpdir(), prefix))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** 一张合法兼容表响应：`plugins` 是 name → { latest, compatible }。 */
export function tableResponse(plugins, { etag } = {}) {
	return jsonResponse({ format: 1, plugins }, { headers: etag ? { etag } : {} })
}

/** 只含本插件一张条目的兼容表响应。 */
export function table(entry, options) {
	return tableResponse({ 'narwal-dsh-remote': entry }, options)
}

/** 按顺序消费脚本的 fetch 桩：`calls` 记录真实发出的请求。 */
export function scriptedFetch(script) {
	const calls = []
	let index = 0
	const fetcher = async (url, options) => {
		calls.push({ url: String(url), options })
		const step = script[Math.min(index++, script.length - 1)]
		return typeof step === 'function' ? step(String(url), options) : step
	}
	return { fetcher, calls }
}

/* ---------------- tar 归档构造 ---------------- */

function tarEntry(name, content) {
	const header = Buffer.alloc(512)
	header.write(name, 0, 100, 'utf8')
	header.write('0000644\0', 100, 8, 'ascii')
	header.write('0000000\0', 108, 8, 'ascii')
	header.write('0000000\0', 116, 8, 'ascii')
	header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
	header.write('00000000000\0', 136, 12, 'ascii')
	header.write('        ', 148, 8, 'ascii')
	header.write('0', 156, 1, 'ascii')
	header.write('ustar\0', 257, 6, 'ascii')
	header.write('00', 263, 2, 'ascii')
	const body = Buffer.alloc(Math.ceil(content.length / 512) * 512)
	content.copy(body)
	return Buffer.concat([header, body])
}

/** 造一个 npm 风格（`package/` 前缀）的 .tgz。 */
export function tarGz(files) {
	return gzipSync(Buffer.concat([
		...files.map(([name, content]) => tarEntry(`package/${name}`, Buffer.from(content))),
		Buffer.alloc(1024),
	]))
}

export const sha512Integrity = async (bytes) =>
	`sha512-${createHash('sha512').update(bytes).digest('base64')}`

export const sha512Hex = (bytes) => createHash('sha512').update(bytes).digest('hex')

/* ---------------- 真仓库副本（分类与 stage 用） ---------------- */

const REPO = new URL('../../', import.meta.url)

export const repoFile = (path) => readFile(new URL(path, REPO))

/* 与 runtime-updates.js 的 BOOTSTRAP_FILES 保持一致：引导文件逐字节照抄。 */
export const BOOTSTRAP_COPY = [
	'index.js', 'runtime-updates.js', 'bootstrap-runtime.js', 'plugin-updates.js', 'plugin-compat.js',
	'update-policy.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js', 'http-teardown.js', 'desktop-account.js',
	'client.js', 'cordis.patch.yml',
]

/**
 * 造一版「与仓库当前副本一致」的发行归档：引导文件逐字节照抄，运行时文件可替换，
 * 这样分类判定只取决于被测差异。
 */
export async function buildRepoRelease({ version = '0.6.6', impl = 'export async function start() {}\n', runtime = {} } = {}) {
	const manifest = JSON.parse(await repoFile('package.json'))
	manifest.version = version
	const files = []
	for (const path of BOOTSTRAP_COPY) files.push([path, await repoFile(path)])
	files.push(['package.json', Buffer.from(JSON.stringify(manifest, null, 2))])
	files.push(['impl.js', Buffer.from(impl)])
	files.push(['bridge-panel.js', runtime['bridge-panel.js'] ?? await repoFile('bridge-panel.js')])
	for (const path of [...manifest.narwalRuntime.files, ...(manifest.files ?? [])]) {
		if (files.some(([name]) => name === path)) continue
		files.push([path, await repoFile(path)])
	}
	return { archive: tarGz(files), manifest, files }
}

/* ---------------- 控制器桩 ---------------- */

/**
 * 只需要「换运行时」的发行版桩：`stage()` 直接返回 overlay 结果，不下载归档。
 * 集成用例（classify/stage/import）用真仓库文件，这里只关心控制器怎么用它。
 */
export function overlayStage({ version = '0.6.5', mode = 'overlay' } = {}) {
	const calls = []
	return {
		calls,
		installed: () => ({ releases: [] }),
		remember: () => {},
		async stage(requested, rejected) {
			calls.push({ version: requested, rejected })
			if (rejected === requested) return null
			if (mode === 'bundle') return { mode: 'bundle', version: requested }
			return { mode: 'overlay', version: requested, hash: 'a'.repeat(128), entry: '/tmp/impl.js' }
		},
	}
}
