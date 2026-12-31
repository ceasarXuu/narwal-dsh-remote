import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const PACKAGE = 'narwal-dsh-remote'
const REGISTRIES = Object.freeze([
	'https://registry.npmjs.org',
	'https://registry.npmmirror.com',
])
const NPMMIRROR_REGISTRY = 'https://registry.npmmirror.com'
const NPMMIRROR_CDN = 'https://cdn.npmmirror.com'
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NON_FALLBACK_CODES = new Set(['integrity', 'too-large', 'untrusted-archive'])
/** 格式 3 以桥与 Maid 一同起停为契约，格式 1/2 的缓存必须经整包引导替换。 */
export const RUNTIME_FORMAT = 3
const ENTRY = 'impl.js'
const ARCHIVE_LIMIT = 16 * 1024 * 1024
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const DIGEST = /^[0-9a-f]{128}$/
/** 引导指纹：`bootstrapFingerprint()` 的 sha256 hex。 */
const FINGERPRINT = /^[0-9a-f]{64}$/
const INTEGRITY = /^sha512-([A-Za-z0-9+/]{86}==)$/
const FILE_SEGMENT = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
const FILE_BASENAME = /^(?:\.zshenv|[a-z0-9]+(?:[-_.][a-z0-9]+)*\.(?:m?js|json|rc|zsh|sh|node))$/
const isSafeRuntimeFile = (file) => {
	if (typeof file !== 'string' || !file || file.length >= 128) return false
	const parts = file.split('/')
	if (parts.length > 8) return false
	const base = parts.pop()
	if (!FILE_BASENAME.test(base)) return false
	return parts.every(seg => FILE_SEGMENT.test(seg))
}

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

/**
 * 引导文件：决定「下一版怎么加载、怎么更新、装到哪」的入口。
 *
 * 它们一旦变化就只能走整包更新（在 DSH 插件管理里安装并重启），因为 overlay 只换
 * `narwalRuntime.files` 里的运行时代码，引导文件仍然是磁盘上旧的那一份。插件自己
 * 不调用任何安装 API：这类候选只会让面板提示目标版本。
 *
 * 边界只有一条：**引导壳自己不 import 的模块就不是引导文件**。`http-teardown.js` 与
 * `desktop-account.js` 只被运行时入口 `impl.js` 静态 import，一旦算作引导文件，overlay
 * 就永远不会拷贝它们（stage 只拷 `classified.paths`），换下来的运行时启动时必然
 * `ERR_MODULE_NOT_FOUND`。所以它们必须留在 `narwalRuntime.files` 里随运行时一起换。
 *
 * 反过来同样成立：`update-policy.js` 只被引导文件 `plugin-updates.js` 静态 import。
 * 若把它算作运行时文件，只改它的发布会判成 overlay，而 overlay 里的那一份永远不会被
 * 加载（引导壳按自己的位置解析 `./update-policy.js`），新逻辑静默失效。所以它必须是
 * 引导文件。`index.js` 还负责从稳定包根解析第三方依赖；`maid/host/` 则只由运行时
 * 入口加载，因此全部留在 overlay 闭包中。
 */
export const BOOTSTRAP_FILES = [
	'index.js', 'runtime-updates.js', 'bootstrap-runtime.js', 'plugin-compat.js', 'plugin-updates.js',
	'update-policy.js', 'update-state.js', 'update-scheduler.js', 'update-transaction.js', 'update-gate.js',
	'client.js', 'cordis.patch.yml', 'package.json',
]

/**
 * 不影响加载的随包文件：文档、许可证、图标。它们变化不该把一次运行时热更升格成整包更新。
 */
const INERT_FILES = new Set([
	'README.md',
	'README.zh-CN.md',
	'LICENSE',
	'icon.svg',
	'vendor/LICENSE-toqr.md',
	'shell-integration/vendor/zsh-autosuggestions/LICENSE',
	'shell-integration/vendor/zsh-autosuggestions/README.md',
])

const inert = (path) => INERT_FILES.has(path) || path.startsWith('docs/')

/**
 * 打包时由 `scripts/pack.mjs` 注入的常量。它随发布版本变化，但**不影响加载语义**：
 * 浏览器只用它和 Host 报告的 `installedVersion` 比对来决定「要不要刷新界面」。
 *
 * 如果把它当普通引导文件逐字节比对，那么任何一次跨版本发布（哪怕只改了运行时）
 * 都会因为这一行不同而被判成整包更新，overlay 就永远没机会发生，热更新形同虚设。
 * 所以这里把注入行归一化掉再比；其余内容仍然逐字节相等。
 */
/** 打包注入的版本字面量随版本变化，靠这个保留注释把它认出来（terser `--comments some` 会保住 `/*!`）。 */
const CLIENT_VERSION_MARK = 'narwal-client-version'
/**
 * 打包形态：`<标识符>="0.6.5"/*!@narwal-client-version*\/`。
 * terser 会把 `clientVersion` 改名（实测 `const clientVersion = "0.6.5"` → `W="0.6.5"`），
 * 所以**不能**按变量名匹配，只能按这个注释标记认。
 */
const PACKED_CLIENT_VERSION = new RegExp(`(=\\s*)"(?:[^"\\\\]|\\\\.)*"(\\s*/\\*!@${CLIENT_VERSION_MARK}\\*/)`, 'g')
/** 源码形态（仓库里那一份，未打包）：整行三元式。 */
const SOURCE_CLIENT_VERSION = /const clientVersion = typeof __NARWAL_CLIENT_VERSION__ === 'string' \? __NARWAL_CLIENT_VERSION__ : ''/g

/**
 * 把 `client.js` 里**注入的版本**归一化掉，其余内容保持逐字节可比。
 *
 * 这一行随发布版本变化，但不影响加载语义（浏览器只用它和 Host 的 `installedVersion`
 * 比对来决定要不要刷新界面）。若把它当普通引导文件逐字节比对，任何一次跨版本发布
 * ——哪怕只改了运行时——都会因为这一行不同被判成整包更新，overlay 永远没机会发生。
 */
export function normalizeBootstrap(name, bytes) {
	if (name !== 'client.js' || !bytes) return bytes
	const text = bytes.toString('utf8')
	/*
	 * 两种形态都把版本字面量归一成 `0.0.0`，其余结构保持不变：打包后的代码把版本号
	 * 并进了别的声明行（`const L=...,W="0.6.5"`），源码里则是独立一行三元式，直接删掉
	 * 会留下残缺表达式。
	 */
	const normalized = text
		.replace(PACKED_CLIENT_VERSION, (_, assign, marker) => `${assign}"0.0.0"${marker}`)
		.replace(SOURCE_CLIENT_VERSION, 'const clientVersion = "0.0.0"')
	return normalized === text ? bytes : Buffer.from(normalized, 'utf8')
}

/** 两个引导文件副本在「忽略客户端版本注入」之后是否等价。 */
function sameBootstrap(name, archived, local) {
	if (!archived || !local) return false
	return normalizeBootstrap(name, archived).equals(normalizeBootstrap(name, local))
}

/**
 * 当前安装副本的**引导指纹**：引导文件（归一化后）+ 加载契约的 sha256。
 *
 * overlay 目录里只有它自己那一版申报的运行时文件，加载它的却是磁盘上现在这一份引导壳。
 * 缓存是否还能用，取决于「这条 overlay 是为哪一套引导壳打的」——把指纹连同 release
 * 一起记住，启动时重新算一遍并比对，才能在引导被换过之后拒绝一条旧 overlay。
 * @param readFile 同步读取已装副本；返回 undefined 表示读不到。
 */
export function bootstrapFingerprint(readFile) {
	const digest = createHash('sha256')
	for (const name of [...BOOTSTRAP_FILES].sort()) {
		if (name === 'package.json') continue
		const bytes = readFile(name)
		if (!bytes) return null
		digest.update(`${name}\0`).update(normalizeBootstrap(name, bytes)).update('\0')
	}
	const manifest = parseManifest(readFile('package.json'))
	if (!manifest) return null
	digest.update('contract\0').update(contract(manifest))
	return digest.digest('hex')
}

/** 影响加载行为的 manifest 字段；只有这些字段全等时 overlay 才成立。 */
const CONTRACT_FIELDS = [
	'type', 'main', 'exports', 'dependencies', 'peerDependencies', 'peerDependenciesMeta', 'optionalDependencies',
	'engines', 'os', 'cpu', 'dsh', 'narwalRuntime',
]

export function newerVersion(candidate, current) {
	const next = typeof candidate === 'string' && candidate.match(VERSION)
	const active = typeof current === 'string' && current.match(VERSION)
	if (!next || !active) return false
	for (let index = 1; index <= 3; index++) {
		const difference = Number(next[index]) - Number(active[index])
		if (difference !== 0) return difference > 0
	}
	return false
}

async function download(fetcher, url, limit, timeout, options = {}) {
	const allowedRedirectUrl = typeof options.allowedRedirectUrl === 'string' ? options.allowedRedirectUrl : null
	let response = await fetcher(url, {
		redirect: allowedRedirectUrl ? 'manual' : 'error',
		signal: AbortSignal.timeout(timeout),
	})
	if (allowedRedirectUrl && REDIRECT_STATUSES.has(response?.status)) {
		const location = response.headers?.get?.('location')
		void response.body?.cancel?.().catch(() => {})
		let target
		try {
			target = location ? new URL(location, url).toString() : null
		} catch {
			target = null
		}
		if (target !== allowedRedirectUrl) {
			throw Object.assign(new Error('Untrusted Narwal runtime package redirect'), { code: 'untrusted-archive' })
		}
		response = await fetcher(target, { redirect: 'error', signal: AbortSignal.timeout(timeout) })
		if (REDIRECT_STATUSES.has(response?.status)) {
			void response.body?.cancel?.().catch(() => {})
			throw Object.assign(new Error('Untrusted Narwal runtime package redirect'), { code: 'untrusted-archive' })
		}
	}
	if (!response?.ok || !response.body) {
		void response?.body?.cancel?.().catch(() => {})
		throw new Error(`Runtime download failed (${response?.status ?? 'no-response'})`)
	}
	let size = 0
	const chunks = []
	const reader = response.body.getReader()
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) return Buffer.concat(chunks, size)
			size += value.length
			if (size > limit) throw Object.assign(new Error('Narwal runtime download exceeds size limit'), { code: 'too-large' })
			chunks.push(value)
		}
	} finally {
		void reader.cancel().catch(() => {})
	}
}

/** 可 overlay 的运行时文件清单；格式不符或混入引导文件时返回 null（只能整包）。 */
function runtimeFiles(manifest) {
	const { format, files } = manifest?.narwalRuntime ?? {}
	if (format !== RUNTIME_FORMAT || !Array.isArray(files) || files.length > 200 || !files.includes(ENTRY)) return null
	if (!files.every(isSafeRuntimeFile)) return null
	if (files.some(file => BOOTSTRAP_FILES.includes(file))) return null
	return new Set(['package.json', ...files])
}

function parseManifest(value) {
	try {
		return JSON.parse(value?.toString('utf8') ?? 'null')
	} catch {
		return null
	}
}

/** 稳定序列化：对象键排序，数组保持顺序。 */
function stable(value) {
	if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
	if (value && typeof value === 'object') {
		return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
			.map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
	}
	return JSON.stringify(value ?? null)
}

function contract(manifest) {
	const view = {}
	for (const field of CONTRACT_FIELDS) {
		if (manifest?.[field] !== undefined) view[field] = manifest[field]
	}
	return stable(view)
}

/** tar 成员名的安全边界：相对、有界、不含穿越段。 */
function safePath(path) {
	if (typeof path !== 'string' || !path || path.length > 200) return null
	if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return null
	if (path.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return null
	return path
}

function readArchive(archive) {
	const tar = gunzipSync(archive, { maxOutputLength: ARCHIVE_LIMIT * 2 })
	const files = new Map()
	let offset = 0
	while (offset + 512 <= tar.length && tar[offset] !== 0) {
		const header = tar.subarray(offset, offset + 512)
		const name = header.toString('utf8', 0, 100).split('\0', 1)[0]
		const sizeText = header.toString('ascii', 124, 136).split('\0', 1)[0].trim()
		const size = /^[0-7]+$/.test(sizeText) ? Number.parseInt(sizeText, 8) : NaN
		const start = offset + 512
		if (!Number.isSafeInteger(size) || size > tar.length - start) throw new Error('Invalid Narwal runtime archive')
		const path = safePath(name.startsWith('package/') ? name.slice('package/'.length) : '')
		/* 普通文件才收；目录项（结尾 `/`）与符号链接/硬链接（typeflag 1/2）一律跳过。 */
		const typeflag = header[156]
		if (path && !path.endsWith('/') && (typeflag === 0 || typeflag === 48)) {
			if (files.has(path) || header[345] !== 0) throw new Error('Invalid Narwal runtime file')
			files.set(path, tar.subarray(start, start + size))
		}
		offset = start + Math.ceil(size / 512) * 512
	}
	return files
}

/**
 * 把一版发行归档分类成 overlay 或整包更新。
 *
 * 只有「归档里所有引导文件与已装副本逐字节相同、manifest 加载契约相同、格式为 3、
 * 且运行集之外没有文件增删或改动」时才允许 overlay；其余一律整包，由用户在 DSH 插件管理
 * 里安装并重启落实。判定只负责分类，插件不会自己安装整包——绝不让运行中的桥和磁盘上
 * 的版本对不上。
 * @param files 归档内的文件（path → Buffer），必须含 `package.json`。
 * @param readInstalled 读取已装副本的同名文件；返回 undefined 表示读不到。
 */
export function classifyRelease(files, readInstalled, expectedVersion) {
	const manifest = parseManifest(files.get('package.json'))
	if (manifest?.name !== PACKAGE || manifest.type !== 'module') throw new Error('Unexpected Narwal runtime package')
	/*
	 * 归档自述的版本必须就是要装的那一版。registry 元数据说的和包内声明的不一致时，
	 * 谁也不知道落盘的到底是哪一版，直接拒绝，绝不让「装上去的东西」和「记录的版本」分家。
	 */
	if (expectedVersion !== undefined && manifest.version !== expectedVersion) {
		throw new Error('Narwal runtime archive version mismatch')
	}
	const runtime = runtimeFiles(manifest)
	if (!runtime) return { mode: 'bundle' }
	const installedManifest = parseManifest(readInstalled('package.json'))
	if (!installedManifest || contract(installedManifest) !== contract(manifest)) return { mode: 'bundle' }
	for (const name of BOOTSTRAP_FILES) {
		if (name === 'package.json') continue
		if (!sameBootstrap(name, files.get(name), readInstalled(name))) return { mode: 'bundle' }
	}
	// pack.mjs ships an explicit file allowlist, including any bundled native assets.
	const installedFiles = Array.isArray(installedManifest.files) ? installedManifest.files : []
	for (const path of new Set([...files.keys(), ...installedFiles])) {
		if (!safePath(path) || runtime.has(path) || BOOTSTRAP_FILES.includes(path) || inert(path)) continue
		const content = files.get(path)
		const local = readInstalled(path)
		if (!content || !local || !local.equals(content)) return { mode: 'bundle' }
	}
	for (const path of runtime) if (!files.has(path)) throw new Error('Incomplete Narwal runtime archive')
	return { mode: 'overlay', paths: runtime }
}

/**
 * @param directory 缓存 release 的目录（状态目录下的 `runtime/`）。
 * @param bundledVersion 这份引导壳自带的运行时版本。
 * @param fetcher 下载器（测试可替换）。
 * @param options.root 已安装副本的包根；默认就是本文件所在目录。测试用它指向一份
 *   「会被整包换掉」的副本，从而验证缓存身份确实来自磁盘上的引导字节。
 */
export function createRuntimeUpdates(directory, bundledVersion, fetcher = fetch, options = {}) {
	const marker = join(directory, 'active.json')
	const root = options.root ?? fileURLToPath(new URL('./', import.meta.url))
	const releaseDir = (version, hash) => join(directory, `${version}-${hash}`)
	const resolve = (version, hash) => ({ version, hash, entry: join(releaseDir(version, hash), ENTRY) })
	const readInstalled = (path) => {
		try {
			return readFileSync(join(root, path))
		} catch {
			return undefined
		}
	}
	/** 缓存身份：引导指纹每次现算，引导被换过之后旧 overlay 一律不认。 */
	const installedFingerprint = () => bootstrapFingerprint(readInstalled)
	/**
	 * 缓存 overlay 是否仍可加载。
	 *
	 * 只校验「格式 + 入口存在」不够：overlay 目录里只有它自己那一版申报的运行时文件，
	 * 加载它的却是**现在**这一版引导壳。如果当前安装的 manifest 已经改了加载契约
	 * （运行时文件集、依赖、引擎、narwalRuntime 配置…），或者引导文件被换过，这条旧
	 * overlay 就缺文件、或者声明了引导壳不再认的结构，启动会失败。所以：
	 * - 格式必须是当前 `RUNTIME_FORMAT`；
	 * - **引导指纹**必须与记录这条 release 时一致（引导换了就不认旧 overlay）；
	 * - 包内 manifest 自述的版本必须就是这条 release 的版本；
	 * - 包内 manifest 的加载契约必须与当前安装的完全一致；
	 * - 申报的每个运行时文件都必须真的落过盘。
	 */
	const compatible = ({ version, hash, bootstrap } = {}) => {
		if (!newerVersion(version, bundledVersion) || typeof hash !== 'string' || !DIGEST.test(hash)) return false
		/* 没有指纹的老记录无法证明它是为这一套引导打的：按不可用处理，退回随包运行时。 */
		if (typeof bootstrap !== 'string' || !FINGERPRINT.test(bootstrap)) return false
		const current = installedFingerprint()
		if (!current || current !== bootstrap) return false
		try {
			const directory_ = releaseDir(version, hash)
			const manifest = JSON.parse(readFileSync(join(directory_, 'package.json'), 'utf8'))
			if (manifest?.name !== PACKAGE || manifest.version !== version) return false
			if (manifest?.narwalRuntime?.format !== RUNTIME_FORMAT) return false
			const installedManifest = parseManifest(readInstalled('package.json'))
			if (!installedManifest || contract(installedManifest) !== contract(manifest)) return false
			const runtime = runtimeFiles(manifest)
			if (!runtime) return false
			for (const file of runtime) if (!existsSync(join(directory_, file))) return false
			return true
		} catch {
			return false
		}
	}
	return {
		installed() {
			try {
				const { releases, rejected } = JSON.parse(readFileSync(marker, 'utf8'))
				const recorded = Array.isArray(releases) ? releases.slice(0, 2) : []
				const live = recorded.filter(compatible)
				/*
				 * 预过滤必须把**被滤掉的事实**一起交出去。
				 *
				 * 只返回还活着的那几条时，调用方无从知道「这里原本有一条要跑的 overlay、
				 * 但它被拒绝了」：启动会静默回退到随包运行时，`bootRuntime` 什么都没有
				 * 可回报，`update.json` 里上一次成功写下的 `updated / 0.6.6` 就被留了下来。
				 * 于是面板宣称一个根本没在跑的版本。这里只报「比随包运行时更新的、
				 * 却被滤掉的」条目——那是本该生效却没生效的那一版。
				 */
				const dropped = recorded
					.filter(release => !live.includes(release))
					.map(release => release?.version)
					.filter(version => typeof version === 'string' && VERSION.test(version) && newerVersion(version, bundledVersion))
				return {
					releases: live.map(({ version, hash }) => resolve(version, hash)),
					rejected: typeof rejected === 'string' && VERSION.test(rejected) ? rejected : undefined,
					dropped,
				}
			} catch { /* first launch or invalid marker */ }
			return { releases: [], dropped: [] }
		},
		/**
		 * 下载并分类一版发行包。
		 * @returns `{mode:'overlay', version, hash, entry}` 或 `{mode:'bundle', version}`
		 */
		async stage(version, rejectedVersion) {
			if (!VERSION.test(String(version)) || version === rejectedVersion || !newerVersion(version, bundledVersion)) return null
			let primaryError = null
			let archive = null
			let digest = null
			for (const reg of REGISTRIES) {
				const metadataUrl = `${reg}/${PACKAGE}/${version}`
				let metadataText
				try {
					metadataText = await download(fetcher, metadataUrl, 256 * 1024, 10_000)
				} catch (error) {
					if (NON_FALLBACK_CODES.has(error?.code)) throw error
					primaryError ??= error
					continue
				}
				const metadata = JSON.parse(metadataText)
				const url = `${reg}/${PACKAGE}/-/${PACKAGE}-${version}.tgz`
				const integrity = typeof metadata.dist?.integrity === 'string' && metadata.dist.integrity.match(INTEGRITY)
				if (metadata.name !== PACKAGE || metadata.version !== version || metadata.dist?.tarball !== url || !integrity) {
					throw Object.assign(new Error('Untrusted Narwal runtime package metadata'), { code: 'untrusted-archive' })
				}
				const downloadOptions = reg === NPMMIRROR_REGISTRY
					? { allowedRedirectUrl: `${NPMMIRROR_CDN}/packages/${PACKAGE}/${version}/${PACKAGE}-${version}.tgz` }
					: undefined
				let candidate
				try {
					candidate = await download(fetcher, url, ARCHIVE_LIMIT, 20_000, downloadOptions)
				} catch (error) {
					if (NON_FALLBACK_CODES.has(error?.code)) throw error
					primaryError ??= error
					continue
				}
				const candidateDigest = createHash('sha512').update(candidate).digest()
				if (candidateDigest.toString('base64') !== integrity[1]) {
					throw Object.assign(new Error('Narwal runtime integrity check failed'), { code: 'integrity' })
				}
				archive = candidate
				digest = candidateDigest
				break
			}
			if (!archive || !digest) throw primaryError ?? new Error('Runtime download failed')
			const files = readArchive(archive)
			const classified = classifyRelease(files, readInstalled, version)
			if (classified.mode === 'bundle') return { mode: 'bundle', version }
			const hash = digest.toString('hex')
			mkdirSync(directory, { recursive: true, mode: 0o700 })
			const stage = mkdtempSync(join(directory, '.stage-'))
			try {
				for (const [path, content] of files) {
					if (!classified.paths.has(path)) continue
					const file = join(stage, path)
					mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
					writeFileSync(file, content, { mode: 0o600, flag: 'wx' })
				}
				const target = releaseDir(version, hash)
				try {
					renameWithRetry(stage, target)
				} catch (error) {
					if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') {
						// Another process has already staged the same content-addressed release.
					} else if ((error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY') && existsSync(target)) {
						/*
						 * Windows 把「目标目录已存在」报成 EPERM（而非 POSIX 的 ENOTEMPTY/EEXIST）。
						 * 目标在且按内容摘要寻址——同一版已被别的进程 staged 完成，容忍之。
						 */
					} else if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY') {
						/* 目标不存在的锁/权限错误是真失败：明确错误码，别让它冒泡成 download-failed。 */
						throw Object.assign(new Error(`Narwal runtime release could not be stored: ${error.message}`), { code: 'release-unwritable', cause: error })
					} else throw error
				}
			} finally {
				rmSync(stage, { recursive: true, force: true })
			}
			return { mode: 'overlay', ...resolve(version, hash) }
		},
		/**
		 * 记住当前生效的 overlay。`bootstrap` 是这一版 overlay 被 stage 时的引导指纹：
		 * 引导壳换了以后，这条记录会被 `installed()` 拒绝，避免用新引导加载旧 overlay。
		 */
		remember(current, previous, rejected, { bootstrap = installedFingerprint() } = {}) {
			const releases = [current, previous]
				.filter(release => release?.hash)
				.map(({ version, hash }) => ({ version, hash, bootstrap }))
			const temp = join(directory, `.active-${randomUUID()}.json`)
			try {
				writeFileSync(temp, JSON.stringify({ releases, rejected }), { mode: 0o600, flag: 'wx' })
				renameWithRetry(temp, marker)
			} catch (error) {
				/* 写不进去必须明确抛错：静默返回会让下次启动按旧标记加载到错误发行版。 */
				throw Object.assign(new Error(`cannot remember the active Narwal runtime: ${error?.message ?? error}`), { code: 'runtime-marker-unwritable', cause: error })
			} finally {
				rmSync(temp, { force: true })
			}
		},
	}
}
