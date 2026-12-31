import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { newerVersion } from './runtime-updates.js'

/**
 * 兼容表客户端。
 *
 * 发布渠道的封闭性（技术经理约束 10）：兼容表有效时**只**在 `compatible` 里挑候选，
 * 表里没有本插件、没有更高版本、候选版本不在列表里，都不许绕到 npm `latest`。
 * 只有表既拿不到、本地也没有任何可用缓存时，才退回 npm 的稳定版 `latest`。
 */
export const COMPAT_URL = 'https://astropath.work/plugin-compat.json'
export const COMPAT_FORMAT = 1
/** 表超过 6 小时就重新验证；验证失败时旧表仍然可用，不回退 npm。 */
export const COMPAT_TTL = 6 * 60 * 60_000

const REGISTRIES = Object.freeze([
	'https://registry.npmjs.org',
	'https://registry.npmmirror.com',
])
const CACHE_FILE = 'compat-cache.json'
const CACHE_VERSION = 1
const TABLE_LIMIT = 64 * 1024
const NPM_LIMIT = 256 * 1024
/** 一张表的容量上限：条目数与被改坏的兼容列表都不能无限膨胀。 */
const ENTRY_LIMIT = 200
const TABLE_TIMEOUT = 8_000
const NPM_TIMEOUT = 10_000
/** 规范 X.Y.Z：不接受 `v` 前缀、范围、预发布与构建元数据。 */
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/

/*
 * 与 update-state.js 的 persist() 同一处理：Windows 上目标被任何未带
 * FILE_SHARE_DELETE 的句柄打开时 rename 抛 EPERM（POSIX 不会）。只对这组瞬时
 * 锁错误在 win32 上同步有限重试（5/20/60/100ms，共 185ms），最后一次失败按原样抛出。
 */
const RENAME_RETRY_DELAYS = [5, 20, 60, 100]
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const sleepTarget = new Int32Array(new SharedArrayBuffer(4))
function renameWithRetry(from, to) {
	for (let attempt = 0; ; attempt += 1) {
		try {
			renameSync(from, to)
			return
		} catch (error) {
			if (process.platform !== 'win32' || attempt >= RENAME_RETRY_DELAYS.length || !RENAME_RETRY_CODES.has(error?.code)) throw error
			Atomics.wait(sleepTarget, 0, 0, RENAME_RETRY_DELAYS[attempt])
		}
	}
}

export function canonicalVersion(value) {
	return typeof value === 'string' && VERSION.test(value) ? value : null
}

async function readBody(response, limit) {
	if (!response?.body) return ''
	const chunks = []
	let size = 0
	const reader = response.body.getReader()
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			size += value.length
			if (size > limit) throw new Error('Narwal response exceeds its size limit')
			chunks.push(value)
		}
	} finally {
		void reader.cancel().catch(() => {})
	}
	return Buffer.concat(chunks, size).toString('utf8')
}

/**
 * 校验并归一化兼容表。
 *
 * 结构或语义不成立（format 不是 1、latest 不是规范版本、latest 不在 compatible、
 * 或 compatible 里还有更高版本）时整张表作废——它是不可信的输入，不能只跳过坏条目。
 * `plugins` 条目数、单个 `compatible` 列表长度都有上限，避免一份被改坏的输入
 * 无限撑大内存或让逐条比较退化成平方级。
 */
export function parseCompatTable(text) {
	let value
	try {
		value = JSON.parse(text)
	} catch { return null }
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null
	if (value.format !== COMPAT_FORMAT) return null
	const plugins = value.plugins
	if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) return null
	const names = Object.keys(plugins)
	if (names.length > ENTRY_LIMIT) return null
	const entries = new Map()
	for (const [name, entry] of Object.entries(plugins)) {
		if (!NAME.test(name)) return null
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
		const latest = canonicalVersion(entry.latest)
		const list = entry.compatible
		if (!latest || !Array.isArray(list) || list.length === 0 || list.length > ENTRY_LIMIT) return null
		const compatible = []
		for (const item of list) {
			const version = canonicalVersion(item)
			if (!version) return null
			if (!compatible.includes(version)) compatible.push(version)
		}
		if (!compatible.includes(latest)) return null
		let highest = compatible[0]
		for (const version of compatible) if (newerVersion(version, highest)) highest = version
		if (highest !== latest) return null
		entries.set(name, { latest, compatible })
	}
	return entries
}

function plain(entries) {
	return Object.fromEntries([...entries].map(([name, entry]) => [name, { latest: entry.latest, compatible: [...entry.compatible] }]))
}

export function createCompatClient(options = {}) {
	const {
		directory, name = 'narwal-dsh-remote', fetcher = fetch, now = Date.now,
		url = COMPAT_URL, ttl = COMPAT_TTL, log = () => {},
	} = options
	const file = join(directory, CACHE_FILE)

	/**
	 * 缓存条目与线上表**同一套**校验。
	 *
	 * 缓存文件是可编辑的本地输入。以前这里另写了一份 `validEntry()`，用
	 * `.filter(Boolean)` 容忍坏元素、也没有 200 条上限：同一份
	 * `["0.6.6","bad"]` 在线 parse 得到 null，缓存却能给出 `available 0.6.6`。
	 * 现在直接把缓存内容交给 `parseCompatTable()`：结构、规范版本、`latest` ∈
	 * `compatible` 且最高、条目数量上限全部共用一条实现，坏缓存与坏表一样作废，
	 * 让客户端重新去问表，绝不凭它下结论。
	 */
	const readCache = () => {
		try {
			const cache = JSON.parse(readFileSync(file, 'utf8'))
			if (!cache || cache.version !== CACHE_VERSION || !Number.isFinite(cache.fetchedAt)) return null
			const plugins = parseCompatTable(JSON.stringify({ format: COMPAT_FORMAT, plugins: cache.plugins }))
			if (!plugins) return null
			return { fetchedAt: cache.fetchedAt, etag: typeof cache.etag === 'string' ? cache.etag : undefined, plugins }
		} catch { /* 首次启动或缓存损坏都按未命中处理 */ }
		return null
	}

	/*
	 * 返回是否真的落盘：失败时 log 并返回 false，本轮已验证的表仍在内存里可用，
	 * 只是下次没有缓存——缓存写失败不作废一次成功的验证，但也不能静默装成功。
	 */
	const writeCache = (entries, etag) => {
		const temp = `${file}.${randomUUID()}`
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 })
			writeFileSync(temp, JSON.stringify({ version: CACHE_VERSION, fetchedAt: now(), etag, plugins: plain(entries) }), { mode: 0o600, flag: 'wx' })
			renameWithRetry(temp, file)
			return true
		} catch (error) {
			log(`cannot cache the Narwal compatibility table: ${error?.message ?? error}`)
			return false
		} finally {
			/* 目录本身不可写时临时文件根本没建出来：清理失败不能盖住上面的判定。 */
			try { rmSync(temp, { force: true }) } catch { /* nothing to clean */ }
		}
	}

	async function fetchTable(etag) {
		let response
		try {
			response = await fetcher(url, {
				redirect: 'error',
				headers: { accept: 'application/json', ...(etag ? { 'if-none-match': etag } : {}) },
				signal: AbortSignal.timeout(TABLE_TIMEOUT),
			})
		} catch { return { kind: 'unavailable', reason: 'unreachable' } }
		if (response.status === 304) return etag ? { kind: 'not-modified' } : { kind: 'unavailable', reason: 'status' }
		if (!response.ok) return { kind: 'unavailable', reason: 'status' }
		let text
		try {
			text = await readBody(response, TABLE_LIMIT)
		} catch { return { kind: 'unavailable', reason: 'too-large' } }
		const plugins = parseCompatTable(text)
		if (!plugins) return { kind: 'unavailable', reason: 'invalid' }
		const header = response.headers?.get?.('etag')
		return { kind: 'table', plugins, etag: typeof header === 'string' && header ? header : undefined }
	}

	async function npmLatest(currentVersion, allowNetwork = () => true) {
		let metadata = null
		for (const registry of REGISTRIES) {
			if (!allowNetwork()) return null
			try {
				const response = await fetcher(`${registry}/${name}/latest`, {
					redirect: 'error', headers: { accept: 'application/json' },
					signal: AbortSignal.timeout(NPM_TIMEOUT),
				})
				if (!response?.ok) {
					void response?.body?.cancel?.().catch(() => {})
					continue
				}
				metadata = JSON.parse(await readBody(response, NPM_LIMIT))
				break
			} catch {
				continue
			}
		}
		if (!metadata) return { source: 'npm-latest', status: 'unavailable', version: null }
		/* 即使走到 npm，也只认稳定版与同名包：不拿 dist-tags 的猜测当候选。 */
		const version = canonicalVersion(metadata?.version)
		if (metadata?.name !== name || !version) return { source: 'npm-latest', status: 'unavailable', version: null }
		if (!newerVersion(version, currentVersion)) {
			/*
			 * 兼容表既拿不到、本地也没有缓存时，npm 的 `latest` 只是一个**旁证**。
			 * 它等于或落后于当前版本，既不能证明「兼容表已证实是最新」，也不能
			 * 证明用户手里的候选已被撤下：表本身是失效的，这条结论没有来源。
			 * 所以给一个独立的 `unverified`，由控制器按「未能确认」处理，
			 * 而不是伪装成 `up-to-date` 去洗掉持久 manual 指引。
			 */
			return { source: 'npm-latest', status: 'unverified', version: null }
		}
		return { source: 'npm-latest', status: 'available', version }
	}

	return {
		file,
		/**
		 * 解析当前版本的下一个候选。
		 * @returns {Promise<{source: 'compat-table'|'npm-latest', status: 'available'|'up-to-date'|'not-listed'|'unverified'|'unavailable', version: string|null}|null>} null when the scheduled check no longer permits network access.
		 */
		async resolve(currentVersion, allowNetwork = () => true) {
			if (!allowNetwork()) return null
			const cache = readCache()
			let entries = null
			let etag = cache?.etag
			if (cache && now() - cache.fetchedAt < ttl) {
				entries = cache.plugins
			} else {
				const answer = await fetchTable(cache?.etag)
				if (answer.kind === 'table') {
					entries = answer.plugins
					etag = answer.etag
					writeCache(entries, etag)
				} else if (answer.kind === 'not-modified' && cache) {
					/* 304：内容没变，刷新验证时间即可。 */
					entries = cache.plugins
					writeCache(entries, etag)
				} else if (cache) {
					/* 表暂时不可用但手上有一张曾经有效的表：继续用它，绝不因此回退 npm。 */
					entries = cache.plugins
				}
			}
			if (entries) {
				const entry = entries.get(name)
				if (!entry) return { source: 'compat-table', status: 'not-listed', version: null }
				if (!newerVersion(entry.latest, currentVersion)) return { source: 'compat-table', status: 'up-to-date', version: null }
				return { source: 'compat-table', status: 'available', version: entry.latest }
			}
			// A scheduled check can be disabled while the table request is in flight.
			return allowNetwork() ? npmLatest(currentVersion, allowNetwork) : null
		},
	}
}
