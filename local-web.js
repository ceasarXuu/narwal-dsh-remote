import { randomUUID } from 'node:crypto'

import {
	applyGzip, decodeBlock, LEGACY_CHUNK_BYTES, MAX_RESOURCE_BYTES, prepareHttpRequest,
	readHttpChunk, responseCookies, responseMetadata, safePath, unavailable as httpUnavailable, upstream, websocketHeaders,
} from './local-web-http.js'
import { LocalWebSocket } from './local-web-socket.js'
import { encodeLocalWebRecord, HTTP_DATA_BYTES, RPC_ID, WIRE_DOWN_FLAG } from './local-web-wire.js'
import { isBillingError } from './relay-billing.js'
import {
	assertBusinessAccessAsync, assertLocalWebAccessAsync, beginLocalWebWrite, chargeLocalWeb, encodedBodyBytes,
	localWebWriteBytes,
} from './relay-billing-transfer.js'

const TTL_MS = 30 * 60_000
export const IDLE_MS = 20_000
const MAX_INFLIGHT = 6
const MAX_DESKTOP_INFLIGHT = 24
const MAX_SOCKETS_PER_PREVIEW = 4
const MAX_DESKTOP_SOCKETS = 12
const MAX_PATH_LENGTH = 4096
const WEBSOCKET_RESPONSE_HEADERS = ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']
const CONTROL = /[\u0000-\u001f\u007f]/u
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(?::(\d{1,5}))?(?=[/?#]|$)/i
const SESSION_ID = /^[\w.:-]{1,512}$/
const LINK_IN_TEXT = /(?:^|[\s([<"'`，。！？、；：])[*_]*(http:\/\/[^\s<>"'`，。！？、；：）】》〉」』〗]+)/gi
const LINK_END = /[).,!?;\]}*_]+$/

const WEBSOCKET_METHODS = new Set(['localWebSocketOpen', 'localWebSocketRead', 'localWebSocketWrite', 'localWebSocketClose'])
export const LOCAL_WEB_METHODS = new Set(['openLocalWeb', 'localWebRequest', 'localWebRead', 'localWebClose', ...WEBSOCKET_METHODS])

const error = (reason, message) => Object.assign(new Error(message), { code: `narwal/local-web-${reason}` })
const invalid = () => error('invalid', '只支持本机 HTTP 服务和有效的网页请求。')
const notShared = () => error('not-shared', '当前设备没有可用的本地网页预览。')
const unavailable = () => error('unavailable', '桌面本机网页暂时无法访问。')

function restricted() {
	return error('restricted', '这个端口属于桌面控制服务，无法共享。')
}

function tooLarge() {
	return error('too-large', '网页请求或资源超过大小限制。')
}

function parsePort(port) {
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw invalid()
	return port
}

function ownPorts(bridge) {
	const web = bridge.ctx.get('webServer')
	let originPort
	try {
		const origin = new URL(web.getOrigin())
		originPort = Number(origin.port || (origin.protocol === 'https:' ? 443 : 80))
	} catch { /* Older Host versions expose their bound port directly. */ }
	return [bridge.server?.address()?.port, Number(bridge.config?.port) || 48317, Number(web?.port), originPort]
}

function ensureUserPort(bridge, port) {
	const blocked = ownPorts(bridge)
	if (blocked.includes(port)) throw restricted()
}

function parseService(url) {
	if (typeof url !== 'string' || url.length > MAX_PATH_LENGTH || CONTROL.test(url) || url.includes('\\')) throw invalid()
	const match = LOOPBACK.exec(url)
	if (!match) throw invalid()
	const port = parsePort(Number(match[2] ?? 80))
	const host = match[1].toLowerCase()
	const { pathname, search, hash } = new URL(url)
	return { port, origin: new URL(`http://${host}:${port}`).origin, path: `${safePath(pathname + search)}${hash}` }
}

function containsServiceLink(text, target) {
	if (typeof text !== 'string') return false
	for (const [match, candidate] of text.matchAll(LINK_IN_TEXT)) {
		try {
			// A Markdown link can display the same URL it opens.
			const separator = match.startsWith('[') ? candidate.indexOf('](') : -1
			const label = separator === -1 ? '' : candidate.slice(0, separator)
			const href = label && candidate.slice(separator + 2).startsWith(`${label})`) ? label : candidate
			const content = href.replace(LINK_END, '')
			const link = parseService(content)
			// Ignore delimiters surrounding the URL while preserving punctuation in the tapped path.
			const ending = href.slice(content.length)
			if (link.origin === target.origin && target.path.startsWith(link.path) &&
				ending.startsWith(target.path.slice(link.path.length))) return true
		} catch { /* Ignore links to anything other than a valid local service. */ }
	}
	return false
}

async function hasPublishedLink(bridge, sessionId, target, signal) {
	if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') return false
	if (sessionId.startsWith('terminal:')) {
		const plain = bridge.remoteTerminal?.getPlainOutput?.(sessionId.slice('terminal:'.length)) ?? ''
		return containsServiceLink(plain, target)
	}
	const query = bridge.ctx.get('sessionQuery')
	if (typeof query?.observeSession !== 'function') throw unavailable()
	const observation = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
	try {
		return observation.events.some(({ type, data }) => {
			const content = data?.message?.content
			return type === 'assistant/message' && Array.isArray(content) &&
				content.some(block => block?.type === 'text' && containsServiceLink(block.text, target))
		})
	} finally {
		observation[Symbol.dispose]()
	}
}

function grantStore(bridge) {
	return bridge.localWeb ??= new Map()
}

function finish(grant, record) {
	clearTimeout(record.idle)
	grant.responses.delete(record.id)
	/* gzip 缓冲槽位只在这里释放：EOF、撤销/断线、空闲超时与出错都会走到 finish。 */
	record.release?.()
	record.release = undefined
	record.request?.destroy()
}

function finishSocket(grant, socket) {
	grant.sockets.delete(socket.id)
	socket.close()
}

function closeExchanges(grant, device) {
	for (const record of grant.responses.values()) {
		if (!device || record.device === device) finish(grant, record)
	}
	for (const socket of grant.sockets.values()) {
		if (!device || socket.device === device) finishSocket(grant, socket)
	}
}

/** 撤销只命中受影响的 Relay `(routeId, connectionGen)`；直连预览与别的连接不受影响。 */
function matchesRevocation(grant, target) {
	if (!target || target.routeId === undefined) return true
	if (!grant.routeId || grant.routeId !== target.routeId) return false
	return target.connectionGen === undefined || grant.connectionGen === target.connectionGen
}

function abortOpenings(bridge, pairId, target) {
	for (const device of bridge.devices?.values?.() ?? []) {
		const opening = device?.tokenId === pairId && device.transport === 'relay' ? device.localWebOpening : null
		if (!opening) continue
		const matches = !target || target.routeId === undefined ? true
			: opening.routeId !== undefined
				? opening.routeId === target.routeId &&
					(target.connectionGen === undefined || opening.connectionGen === target.connectionGen)
				// 手工构造/旧路径的 opening 没有代际：只有明确的当前代际撤销才取消它。
				: target.current === true
		if (matches) { opening.abort(); delete device.localWebOpening }
	}
}

function relayConnectionPresent(bridge, pairId) {
	for (const device of bridge.devices?.values?.() ?? []) {
		if (device?.tokenId === pairId && device.transport === 'relay') return true
	}
	return false
}

export function revokeLocalWeb(bridge, pairId, target) {
	const grant = bridge.localWeb?.get(pairId)
	const matched = Boolean(grant && matchesRevocation(grant, target))
	// 已切到 LAN/Tailscale 的连接没有 Relay 预览可撤销；别把直连预览一起关掉。
	if (target?.routeId !== undefined && !matched && !relayConnectionPresent(bridge, pairId)) return
	abortOpenings(bridge, pairId, target)
	if (!matched) return
	bridge.localWeb.delete(pairId)
	clearTimeout(grant.expiry)
	closeExchanges(grant)
}

export function closeLocalWebDevice(bridge, device) {
	device.localWebOpening?.abort()
	delete device.localWebOpening
	const grant = bridge.localWeb?.get(device.tokenId)
	if (!grant) return
	closeExchanges(grant, device)
	/* 预览 ID 绑定到当前连接：断开/换代后旧 ID 立即失效，只保留端口分享授权。 */
	grant.id = undefined
	grant.origin = undefined
	if (grant.wireDevice === device) {
		grant.wire = 0
		grant.wireDevice = undefined
	}
}

export function closeAllLocalWeb(bridge) {
	if (!bridge.localWeb) return
	for (const pairId of bridge.localWeb.keys()) revokeLocalWeb(bridge, pairId)
}

function currentGrant(bridge, pairId) {
	const grant = bridge.localWeb?.get(pairId)
	if (!grant) return null
	if (grant.expiresAt <= Date.now() || !bridge.relayV2?.pairings.paired(pairId)) {
		revokeLocalWeb(bridge, pairId)
		return null
	}
	return grant
}

export function localWebStatus(bridge, pairId) {
	const grant = currentGrant(bridge, pairId)
	return grant ? { port: grant.port, expiresAt: grant.expiresAt } : null
}

function sharePort(bridge, pairId, port, fromLink) {
	if (!bridge.relayV2?.pairings.paired(pairId)) throw notShared()
	parsePort(port)
	ensureUserPort(bridge, port)
	revokeLocalWeb(bridge, pairId)
	const expiresAt = Date.now() + TTL_MS
	const expiry = setTimeout(() => revokeLocalWeb(bridge, pairId), TTL_MS).unref()
	const grant = { port, expiresAt, expiry, fromLink, responses: new Map(), sockets: new Map(), wire: 0 }
	grantStore(bridge).set(pairId, grant)
	return grant
}

export function grantLocalWeb(bridge, pairId, port) {
	const { expiresAt } = sharePort(bridge, pairId, port, false)
	return { port, expiresAt }
}

/** 预览 grant 记录打开时的传输路径与连接代际，供撤销精确命中。 */
function bindGrantRoute(bridge, grant, device) {
	grant.transport = device.transport
	if (device.transport === 'relay') {
		const connection = bridge.billing?.connection?.(device.tokenId)
		grant.routeId = connection?.routeId
		grant.connectionGen = connection?.connectionGen
	} else {
		grant.routeId = undefined
		grant.connectionGen = undefined
	}
}

function setIdle(grant, record) {
	clearTimeout(record.idle)
	record.idle = setTimeout(() => finish(grant, record), IDLE_MS).unref()
}

async function readChunk(grant, record) {
	try {
		record.busy = true
		setIdle(grant, record)
		const reply = await readHttpChunk(record)
		if (!grant.responses.has(record.id)) throw notShared()
		record.last = reply
		if (reply.eof) finish(grant, record)
		else setIdle(grant, record)
		return reply
	} finally {
		record.busy = false
	}
}

function wireEnabled(grant, device, rid) {
	return grant.wire === 1 && grant.wireDevice === device && RPC_ID.test(typeof rid === 'string' ? rid : '')
}

function wireReply(record, rid, header, bytes) {
	if (record.wire !== 1 || !RPC_ID.test(typeof rid === 'string' ? rid : '')) return
	return { wire: encodeLocalWebRecord(WIRE_DOWN_FLAG, { rid, ...header }, bytes) }
}

/** 预约等待期间预览可能被撤销/换路；写入上游前必须按原 grant 与当前连接再次复核。 */
function grantAlive(bridge, grant, record, device) {
	if (device.disposed || !device.active || bridge.localWeb?.get(device.tokenId) !== grant ||
		!grant.responses.has(record.id)) return false
	if (device.transport !== 'relay' || grant.routeId === undefined) return true
	const connection = bridge.billing?.connection?.(device.tokenId)
	return Boolean(connection && connection.routeId === grant.routeId && connection.connectionGen === grant.connectionGen)
}

function readReply(record, rid, chunk) {
	return wireReply(record, rid, { kind: 'localWebRead', offset: chunk.offset, eof: chunk.eof }, chunk.bytes)
		?? { offset: chunk.offset, body: chunk.bytes.toString('base64'), eof: chunk.eof }
}

/** 同一 offset 的缓存重放是协议幂等重报，不重复扣量；只有新块才计费。 */
async function billChunk(bridge, device, record, chunk) {
	if (!chunk?.bytes?.length || record.billedOffset === chunk.offset) return
	await chargeLocalWeb(bridge, device, 'down', encodedBodyBytes(record.wire, chunk.bytes))
	record.billedOffset = chunk.offset
}

async function start(bridge, grant, device, args, rid) {
	const prepared = prepareHttpRequest(grant, args)
	const total = [...bridge.localWeb.values()].reduce((count, sharing) => count + sharing.responses.size, 0)
	if (grant.responses.size >= MAX_INFLIGHT || total >= MAX_DESKTOP_INFLIGHT) throw error('busy', '当前网页请求太多，请稍后重试。')
	const record = { device, id: randomUUID(), offset: 0, busy: true, billedOffset: -1, wire: wireEnabled(grant, device, rid) ? 1 : 0 }
	grant.responses.set(record.id, record)
	try {
		setIdle(grant, record)
		/* HTTP 上行正文按手机实际发送的 base64/JSON 线上长度预约，再写入上游端口。 */
		const upload = prepared.wireBytes ? await beginLocalWebWrite(bridge, device, prepared.wireBytes) : null
		let response
		try {
			if (!grantAlive(bridge, grant, record, device)) throw notShared()
			response = await upstream(grant, record, prepared)
			await upload?.commit()
		} catch (cause) {
			await upload?.cancel().catch(() => {})
			throw cause
		}
		if (!grant.responses.has(record.id)) throw notShared()
		const metadata = responseMetadata(grant, prepared.path, response)
		if (prepared.method !== 'HEAD' && /^\d+$/.test(response.headers['content-length'] ?? '')
			&& Number(response.headers['content-length']) > MAX_RESOURCE_BYTES) throw tooLarge()
		let iterator = response[Symbol.asyncIterator]()
		const compressed = await applyGzip({
			bridge, args, prepared, metadata, response, wire: record.wire === 1,
		})
		if (compressed) {
			metadata.headers = compressed.headers
			iterator = [compressed.body][Symbol.iterator]()
			/* 缓冲槽位随记录生命周期释放，不能在这里提前归还。 */
			record.release = compressed.release
		}
		record.iterator = iterator
		const chunk = await readChunk(grant, record)
		await billChunk(bridge, device, record, chunk)
		const header = {
			kind: 'localWebRequest', status: metadata.status, headers: metadata.headers, offset: 0, eof: chunk.eof,
			...(metadata.cookies?.length ? { cookies: metadata.cookies } : {}),
			...(chunk.eof ? {} : { responseId: record.id }),
		}
		return wireReply(record, rid, header, chunk.bytes) ?? {
			...metadata, body: chunk.bytes.toString('base64'), ...(chunk.eof ? {} : { responseId: record.id }),
		}
	} catch (cause) {
		finish(grant, record)
		throw cause
	}
}

async function openSocket(bridge, grant, device, args, rid) {
	const path = safePath(args.path)
	const headers = websocketHeaders(grant, args.headers)
	if (!headers.origin || headers['sec-websocket-version'] !== '13' ||
		!/^[A-Za-z\d+/]{22}==$/.test(headers['sec-websocket-key'] ?? '')) throw invalid()
	headers.connection = 'Upgrade'
	headers.upgrade = 'websocket'
	const total = [...bridge.localWeb.values()].reduce((count, sharing) => count + sharing.sockets.size, 0)
	if (grant.sockets.size >= MAX_SOCKETS_PER_PREVIEW || total >= MAX_DESKTOP_SOCKETS) {
		throw error('busy', '当前网页连接太多，请稍后重试。')
	}
	const wire = wireEnabled(grant, device, rid)
	const socket = new LocalWebSocket(device, wire ? HTTP_DATA_BYTES : LEGACY_CHUNK_BYTES, wire)
	grant.sockets.set(socket.id, socket)
	try {
		const response = await socket.open(grant.port, path, headers, 8 * 1024)
		if (!grant.sockets.has(socket.id)) throw notShared()
		if (response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== 'websocket' ||
			typeof response.headers['sec-websocket-accept'] !== 'string') throw httpUnavailable()
		const negotiated = {}
		for (const name of WEBSOCKET_RESPONSE_HEADERS) {
			if (typeof response.headers[name] === 'string') negotiated[name] = response.headers[name]
		}
		const cookies = responseCookies(grant, response)
		if (Buffer.byteLength(JSON.stringify({ headers: negotiated, cookies })) > 8 * 1024) throw tooLarge()
		return { socketId: socket.id, headers: negotiated, cookies }
	} catch (cause) {
		finishSocket(grant, socket)
		throw cause
	}
}

async function invokeWebSocket(bridge, grant, device, method, args, rid) {
	if (method === 'localWebSocketOpen') return openSocket(bridge, grant, device, args, rid)
	const socket = grant.sockets.get(args.socketId)
	if (method === 'localWebSocketClose') {
		if (socket?.device === device) finishSocket(grant, socket)
		return { ok: true }
	}
	if (!socket || socket.device !== device) throw unavailable()
	if (method === 'localWebSocketWrite') {
		let bytes
		if (args.wire === 1) {
			if (!socket.wire || !Buffer.isBuffer(args.data)) throw invalid()
			bytes = args.data
		} else bytes = decodeBlock(args.body)
		const meter = await beginLocalWebWrite(bridge, device, localWebWriteBytes(args))
		try {
			// 先完成已获准块的写入，再 final 结算：额度恰好耗尽时撤销不会抢在交付之前。
			await socket.write(bytes)
			await meter.commit()
		} catch (cause) {
			await meter.cancel().catch(() => {})
			throw cause
		}
		return { ok: true }
	}
	const block = await socket.read()
	if (!grant.sockets.has(socket.id)) throw notShared()
	if (block.eof) finishSocket(grant, socket)
	await chargeLocalWeb(bridge, device, 'down', encodedBodyBytes(socket.wire ? 1 : 0, block.bytes))
	return wireReply({ wire: socket.wire ? 1 : 0 }, rid, { kind: 'localWebSocketRead', eof: block.eof }, block.bytes)
		?? { body: block.bytes.toString('base64'), eof: block.eof }
}

async function openLocalWeb(bridge, device, args, grant) {
	const target = parseService(args.url)
	ensureUserPort(bridge, target.port)
	device.localWebOpening?.abort()
	const opening = new AbortController()
	const connection = device.transport === 'relay' ? bridge.billing?.connection?.(device.tokenId) : null
	opening.routeId = connection?.routeId
	opening.connectionGen = connection?.connectionGen
	device.localWebOpening = opening
	try {
		if (grant?.port !== target.port || grant.fromLink) {
			const signal = AbortSignal.any([opening.signal, AbortSignal.timeout(8000)])
			const published = await hasPublishedLink(bridge, args.sessionId, target, signal)
			if (signal.aborted || device.disposed || !device.active) throw unavailable()
			if (!published) throw error('link-required', '只能直接预览桌面会话提供的本地网页。')
			grant = sharePort(bridge, device.tokenId, target.port, true)
		}
		/* 记录本次打开的实际路径：Relay 撤销不会误关已切到 LAN/Tailscale 的预览。 */
		bindGrantRoute(bridge, grant, device)
		closeExchanges(grant)
		grant.origin = target.origin
		grant.id = randomUUID()
		const wire = args.wire === 1
		grant.wire = wire ? 1 : 0
		grant.wireDevice = wire ? device : undefined
		return { id: grant.id, path: target.path, ...(wire ? { wire: 1 } : {}) }
	} finally {
		if (device.localWebOpening === opening) delete device.localWebOpening
	}
}

export async function invokeLocalWeb(bridge, device, method, args, rid) {
	if (device.disposed || !device.active || !device.transport || !device.peer ||
		!bridge.relayV2?.pairings.paired(device.tokenId)) throw unavailable()
	/* Pro 门禁先于 grant/上游端口：Plus/Free 经 Relay 连端口都不碰，清理入口除外。 */
	if (method !== 'localWebClose') await assertLocalWebAccessAsync(bridge, device)
	const grant = currentGrant(bridge, device.tokenId)
	if (method === 'localWebClose') {
		if (!grant) return { ok: true }
	} else {
		await assertBusinessAccessAsync(bridge, device)
	}
	if (method === 'openLocalWeb') return openLocalWeb(bridge, device, args, grant)
	if (!grant || typeof args.id !== 'string' || grant.id !== args.id || !grant.origin) {
		if (method === 'localWebClose') { closeLocalWebDevice(bridge, device); return { ok: true } }
		throw notShared()
	}
	ensureUserPort(bridge, grant.port)
	try {
		if (WEBSOCKET_METHODS.has(method)) return await invokeWebSocket(bridge, grant, device, method, args, rid)
		if (method === 'localWebRequest') return await start(bridge, grant, device, args, rid)
		if (method === 'localWebClose') {
			if (grant.fromLink) revokeLocalWeb(bridge, device.tokenId)
			else closeLocalWebDevice(bridge, device)
			return { ok: true }
		}
		const record = grant.responses.get(args.responseId)
		if (!record || record.device !== device || record.busy) throw unavailable()
		if (record.last && args.offset === record.last.offset) {
			await billChunk(bridge, device, record, record.last)
			return readReply(record, rid, record.last)
		}
		if (args.offset !== record.offset) throw invalid()
		try {
			const chunk = await readChunk(grant, record)
			await billChunk(bridge, device, record, chunk)
			return readReply(record, rid, chunk)
		}
		catch (cause) { finish(grant, record); throw cause }
	} catch (cause) {
		if (isBillingError(cause)) {
			// 迟到额度错误只撤销发起该请求的 Relay 代际；绝不按 pairId 误关已切到直连的预览。
			if (cause.code === 'narwal/business-quota-exhausted' && grant.routeId !== undefined) {
				revokeLocalWeb(bridge, device.tokenId, {
					routeId: grant.routeId, connectionGen: grant.connectionGen,
				})
			}
			throw cause
		}
		if (typeof cause?.code === 'string' && cause.code.startsWith('narwal/local-web-')) throw cause
		throw unavailable()
	}
}
