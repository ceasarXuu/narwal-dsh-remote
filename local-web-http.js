// Issue #11 Phase 2 D2: 本地网页预览的 HTTP 代理、分块与异步 gzip。
//
// 这里只处理“如何取到一个上游响应、按什么字节数分块、是否值得压缩”。grant 归属、
// 设备校验、空闲超时与 RPC 编解码仍由 `local-web.js` 负责。
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { createConnection as netCreateConnection } from 'node:net'
import { promisify } from 'node:util'
import { gzip as gzipCallback } from 'node:zlib'

import { HTTP_DATA_BYTES, HTTP_FIRST_BYTES } from './local-web-wire.js'

const gzip = promisify(gzipCallback)
export const LEGACY_CHUNK_BYTES = 32 * 1024
export const MAX_RESOURCE_BYTES = 8 * 1024 * 1024
export const MAX_HEADER_BYTES = 8 * 1024
const STREAM_FLUSH_MS = 50
const FLUSH_TOKEN = Symbol('stream-flush')
const RETRY_CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EACCES'])
const MAX_DESKTOP_COMPRESSIONS = 4
const GZIP_LEVEL = 3
const GZIP_MIN_BYTES = 1024
const GZIP_MAX_BYTES = 1024 * 1024
const CONDITIONAL_HEADERS = ['if-match', 'if-modified-since', 'if-none-match', 'if-unmodified-since', 'if-range']
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const REQUEST_HEADERS = new Set([
	'accept', 'accept-language', 'authorization', 'content-type', 'cookie', 'if-match', 'if-modified-since',
	'if-none-match', 'if-range', 'if-unmodified-since', 'range', 'x-csrf-token', 'x-xsrf-token', 'x-requested-with',
])
const RESPONSE_HEADERS = new Set([
	'allow', 'cache-control', 'content-disposition', 'content-encoding', 'content-language', 'content-length', 'content-range',
	'content-security-policy', 'content-type', 'etag', 'expires', 'last-modified', 'vary', 'www-authenticate',
	'x-content-type-options',
])
const WEBSOCKET_REQUEST_HEADERS = new Set([
	'cookie', 'authorization', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions',
])
const BASE64 = /^(?:[a-z\d+/]{4})*(?:[a-z\d+/]{2}==|[a-z\d+/]{3}=)?$/i
const CONTROL = /[\u0000-\u001f\u007f]/u
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])

export function invalid() {
	return Object.assign(new Error('只支持本机 HTTP 服务和有效的网页请求。'), { code: 'narwal/local-web-invalid' })
}

export function tooLarge() {
	return Object.assign(new Error('网页请求或资源超过大小限制。'), { code: 'narwal/local-web-too-large' })
}

export function unavailable() {
	return Object.assign(new Error('桌面本机网页暂时无法访问。'), { code: 'narwal/local-web-unavailable' })
}

export function safePath(path) {
	if (typeof path !== 'string' || path.length > 4096 || !path.startsWith('/') || path.startsWith('//') ||
		path.includes('\\') || path.includes('#') || CONTROL.test(path)) throw invalid()
	return path
}

export function decodeBlock(encoded) {
	if (typeof encoded !== 'string') throw invalid()
	if (encoded.length > Math.ceil(LEGACY_CHUNK_BYTES / 3) * 4) throw tooLarge()
	if (!BASE64.test(encoded)) throw invalid()
	const body = Buffer.from(encoded, 'base64')
	if (body.length > LEGACY_CHUNK_BYTES) throw tooLarge()
	return body
}

function requestBody(method, encoded) {
	if (encoded === undefined || encoded === '') return undefined
	if (method === 'GET' || method === 'HEAD') throw invalid()
	return decodeBlock(encoded)
}

export function requestHeaders(grant, raw, body, allowed = REQUEST_HEADERS) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid()
	const headers = { host: new URL(grant.origin).host, 'accept-encoding': 'identity' }
	let size = 0
	for (const [key, value] of Object.entries(raw)) {
		const name = key.toLowerCase()
		if (typeof value !== 'string' || CONTROL.test(value)) throw invalid()
		size += Buffer.byteLength(key) + Buffer.byteLength(value)
		if (size > MAX_HEADER_BYTES) throw tooLarge()
		if (allowed.has(name)) headers[name] = value
		if (name === 'origin') headers.origin = grant.origin
		if (name === 'referer') {
			try {
				const ref = new URL(value)
				if (ref.protocol === 'http:' && (ref.hostname === '127.0.0.1' || ref.hostname === 'localhost' || ref.hostname === '[::1]' || ref.hostname === '::1')) {
					headers.referer = grant.origin + safePath(ref.pathname + ref.search)
				}
			} catch { /* Ignore referers that cannot belong to the app viewer. */ }
		}
	}
	if (body) headers['content-length'] = String(body.length)
	return headers
}

export function websocketHeaders(grant, raw) {
	return requestHeaders(grant, raw, undefined, WEBSOCKET_REQUEST_HEADERS)
}

/** 校验一次 HTTP 预览请求；返回可直接交给 upstream 的只读描述。 */
export function prepareHttpRequest(grant, args) {
	const path = safePath(args.path)
	const method = args.method
	if (!METHODS.has(method)) throw invalid()
	const body = requestBody(method, args.body)
	const headers = requestHeaders(grant, args.headers, body)
	// 上行按手机实际经 RPC 发送的正文计：base64/JSON 文本长度绝不低于解码后的字节。
	const wireBytes = typeof args.body === 'string' ? Buffer.byteLength(args.body, 'utf8') : body?.length ?? 0
	return { path, method, body, headers, wireBytes }
}

function redirectPath(grant, path, location) {
	try {
		const target = new URL(location, grant.origin + path)
		const { origin, username, password, pathname, search, hash } = target
		if (origin === grant.origin && !username && !password) return safePath(pathname + search) + hash
	} catch { /* The app never leaves this service in a private preview. */ }
	throw Object.assign(new Error('网页试图跳转到未共享的地址。'), { code: 'narwal/local-web-redirect' })
}

function sameHostCookie(cookie, hostname) {
	const [value, ...attributes] = cookie.split(';')
	if (/^__narwal_web\s*=/i.test(value.trim())) return undefined
	const removeDomain = /^\s*domain\s*=/i
	for (const attribute of attributes) {
		if (removeDomain.test(attribute) && attribute.replace(removeDomain, '').trim().replace(/^\./, '').toLowerCase() !== hostname) {
			return undefined
		}
	}
	return [value, ...attributes.filter(attribute => !removeDomain.test(attribute))].join(';')
}

export function responseCookies(grant, response) {
	const hostname = new URL(grant.origin).hostname
	return (response.headers['set-cookie'] ?? []).map(cookie => sameHostCookie(cookie, hostname)).filter(Boolean)
}

export function responseMetadata(grant, path, response) {
	const status = response.statusCode
	if (!status || status < 200) throw unavailable()
	const headers = {}
	for (const name of RESPONSE_HEADERS) {
		const value = response.headers[name]
		if (typeof value === 'string') headers[name] = value
	}
	const location = response.headers.location
	if (typeof location === 'string' && REDIRECT_CODES.has(status)) headers.location = redirectPath(grant, path, location)
	const cookies = responseCookies(grant, response)
	if (Buffer.byteLength(JSON.stringify({ headers, cookies })) > MAX_HEADER_BYTES) throw tooLarge()
	return { status, headers, ...(cookies.length ? { cookies } : {}) }
}

function loopbackCandidates(grant) {
	if (grant?.host === '127.0.0.1') return ['127.0.0.1']
	if (grant?.host === '[::1]') return ['::1']
	return grant?.resolvedHost === '::1' ? ['::1', '127.0.0.1'] : ['127.0.0.1', '::1']
}

function loopbackHeaderHost(grant) {
	if (grant?.host === '[::1]') return '::1'
	if (grant?.host === 'localhost') return 'localhost'
	return '127.0.0.1'
}

/** 先按可用环回地址（IPv4/IPv6）建连后再交给 HTTP/WS 写出请求头与正文，避免写后重试重放（R16-06）。 */
export function createLoopbackConnection(grant, port, callback) {
	const candidates = loopbackCandidates(grant)
	let settled = false
	const attempt = index => {
		const host = candidates[index]
		const socket = netCreateConnection({ host, port })
		const onConnect = () => {
			socket.off('error', onError)
			if (settled) { socket.destroy(); return }
			settled = true
			if (grant && typeof grant === 'object') grant.resolvedHost = host
			callback(null, socket)
		}
		const onError = err => {
			socket.off('connect', onConnect)
			socket.destroy()
			if (settled) return
			if (RETRY_CONNECT_ERRORS.has(err?.code) && index + 1 < candidates.length) {
				attempt(index + 1)
				return
			}
			settled = true
			if (grant && typeof grant === 'object' && grant.resolvedHost === host) {
				grant.resolvedHost = undefined
			}
			callback(err)
		}
		socket.once('connect', onConnect)
		socket.once('error', onError)
	}
	attempt(0)
}

export const loopbackAgent = new HttpAgent({ keepAlive: false })
loopbackAgent.createConnection = (options, callback) => createLoopbackConnection(options._narwalGrant, Number(options.port), callback)

export function upstream(grant, record, prepared) {
	return new Promise((resolve, reject) => {
		record.request = httpRequest({
			hostname: loopbackHeaderHost(grant), port: grant.port, path: prepared.path, method: prepared.method,
			headers: prepared.headers, agent: loopbackAgent, _narwalGrant: grant,
		}, resolve)
		record.request.on('error', reject)
		record.request.on('upgrade', (_response, socket) => { socket.destroy(); reject(unavailable()) })
		record.request.end(prepared.body)
	})
}

function nextFromIterator(record) {
	if (!record.nextPromise) {
		record.nextPromise = record.iterator.next()
	}
	return record.nextPromise
}

/** 按线上正文字节分块：首块 6 KiB、后续 15 KiB；流式响应空闲及时冲刷（不返回空非终态块，R16-07）。 */
export async function readHttpChunk(record) {
	const limit = record.wire === 1
		? record.offset === 0 ? HTTP_FIRST_BYTES : HTTP_DATA_BYTES
		: LEGACY_CHUNK_BYTES
	const chunks = []
	let size = 0
	let eof = false
	while (size < limit) {
		let buffer = record.pending
		if (!buffer?.length) {
			if (size === 0) {
				const next = await nextFromIterator(record)
				record.nextPromise = null
				if (next.done) { eof = true; break }
				buffer = next.value
			} else {
				if (record.isEventStream) break
				const pendingNext = nextFromIterator(record)
				let timer
				const winner = await Promise.race([
					pendingNext,
					new Promise(resolve => {
						timer = setTimeout(() => resolve(FLUSH_TOKEN), STREAM_FLUSH_MS)
						timer.unref?.()
					}),
				])
				clearTimeout(timer)
				if (winner === FLUSH_TOKEN) break
				record.nextPromise = null
				if (winner.done) { eof = true; break }
				buffer = winner.value
			}
		}
		if (!buffer?.length) continue
		const count = Math.min(buffer.length, limit - size)
		chunks.push(buffer.subarray(0, count))
		record.pending = buffer.subarray(count)
		size += count
	}
	const offset = record.offset
	record.offset += size
	if (record.offset > MAX_RESOURCE_BYTES) throw tooLarge()
	return { offset, bytes: Buffer.concat(chunks, size), eof }
}

function tokens(value) {
	return new Set(String(value).toLowerCase().split(',').map(token => token.trim()).filter(Boolean))
}

function compressibleType(value) {
	const type = typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : ''
	if (!type) return false
	return type.startsWith('text/') || type === 'application/javascript' || type === 'application/json' || type.endsWith('+json')
}

/** 只有显式接受 gzip、wire v1 已协商、且响应可安全重编码时才进入有界压缩缓冲。 */
export function isGzipCandidate({ args, prepared, metadata, wire }) {
	if (wire !== true) return false
	if (args?.acceptGzip !== true) return false
	if (prepared.method !== 'GET' || prepared.path.includes('?')) return false
	if (metadata.status !== 200) return false
	const headers = metadata.headers ?? {}
	const request = prepared.headers ?? {}
	if (request.cookie !== undefined || request.authorization !== undefined || request.range !== undefined) return false
	if (CONDITIONAL_HEADERS.some(name => request[name] !== undefined)) return false
	const cache = tokens(headers['cache-control'] ?? '')
	if (!cache.has('public') || cache.has('no-transform')) return false
	if (headers['content-encoding'] !== undefined) return false
	/* 只有完全未声明 Vary、或 Vary 的每个 token 都是 Accept-Encoding 时才允许压缩。 */
	if (headers.vary !== undefined) {
		const vary = tokens(headers.vary)
		if (vary.size > 0 && [...vary].some(token => token !== 'accept-encoding')) return false
	}
	if (headers.etag !== undefined && !headers.etag.startsWith('W/')) return false
	if ((metadata.cookies?.length ?? 0) > 0 || headers['set-cookie'] !== undefined) return false
	if (!compressibleType(headers['content-type'])) return false
	const length = Number(headers['content-length'])
	return Number.isSafeInteger(length) && length >= GZIP_MIN_BYTES && length <= GZIP_MAX_BYTES
}

/** 恰好节省 20% 也应发送：`compressed * 5 <= raw * 4`。 */
export function gzipWorthwhile(compressedBytes, rawBytes) {
	return Number.isSafeInteger(compressedBytes) && Number.isSafeInteger(rawBytes)
		&& compressedBytes >= 0 && rawBytes >= 0 && compressedBytes * 5 <= rawBytes * 4
}

/** 每桌面最多四个同时存在的压缩缓冲；满了就继续走原来的流式路径。 */
export function acquireCompression(bridge) {
	const used = bridge?.localWebCompressions ?? 0
	if (!bridge || used >= MAX_DESKTOP_COMPRESSIONS) return false
	bridge.localWebCompressions = used + 1
	return true
}

export function releaseCompression(bridge) {
	if (!bridge) return
	bridge.localWebCompressions = Math.max(0, (bridge.localWebCompressions ?? 1) - 1)
}

/**
 * 在已拿到上游响应后决定是否压缩。返回 `undefined` 表示不干预、原样流式转发；
 * 返回 `{ headers, body, release }` 表示响应已被有界地读完，调用方改用内存迭代器；
 * `release` 必须等到该缓冲响应真正结束（EOF/撤销/断线/超时/出错）再调用。
 */
export async function applyGzip({ bridge, args, prepared, metadata, response, wire }) {
	if (!isGzipCandidate({ args, prepared, metadata, wire })) return undefined
	/* 任何 Set-Cookie（含被预览层过滤掉的名称）都改走原响应路径。 */
	if (response.headers?.['set-cookie']?.length) return undefined
	if (!acquireCompression(bridge)) return undefined
	/* 槽位必须跟随缓冲响应的完整生命周期，且在 EOF/撤销/超时/出错时只释放一次。 */
	let released = false
	const release = () => {
		if (released) return
		released = true
		releaseCompression(bridge)
	}
	try {
		const declared = Number(metadata.headers['content-length'])
		const chunks = []
		let size = 0
		for await (const chunk of response) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
			size += bytes.length
			if (size > declared) {
				response.destroy?.()
				throw tooLarge()
			}
			chunks.push(bytes)
		}
		const raw = Buffer.concat(chunks, size)
		const compressed = await gzip(raw, { level: GZIP_LEVEL })
		/* 实测节省不足 20% 就发原字节；长度以真实读到的字节为准。 */
		if (!gzipWorthwhile(compressed.length, raw.length)) {
			return { headers: { ...metadata.headers, 'content-length': String(raw.length) }, body: raw, release }
		}
		return {
			headers: { ...metadata.headers, 'content-encoding': 'gzip', 'content-length': String(compressed.length) },
			body: compressed,
			release,
		}
	} catch (cause) {
		release()
		throw cause
	}
}
