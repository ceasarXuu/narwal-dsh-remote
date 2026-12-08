// Issue #11 Phase 2 D2: 本地网页预览的二进制记录编解码（Noise flag 6/7）。
//
// 记录格式：`[flag][u16 BE 头长][UTF-8 JSON 头][原始字节]`。本模块只处理 flag 之后的
// 载荷；flag 本身由 RelaySecureSocket 的分帧层加上。为保证一条记录恰好落在一个 16 KiB
// 安全分块里，载荷上限比 16 KiB 少 1 字节（加上 flag 正好 16 KiB）。
export const WIRE_DOWN_FLAG = 6
export const WIRE_UP_FLAG = 7
export const MAX_WIRE_BYTES = 16 * 1024
export const MAX_WIRE_PAYLOAD = MAX_WIRE_BYTES - 1
export const MAX_WIRE_HEADER = 8 * 1024
export const HTTP_FIRST_BYTES = 6 * 1024
export const HTTP_DATA_BYTES = 15 * 1024
export const RPC_ID = /^i[1-9]\d{0,15}$/

const DOWN_KINDS = new Set(['localWebRequest', 'localWebRead', 'localWebSocketRead'])
const UP_KINDS = new Set(['localWebSocketWrite'])

function invalid(reason) {
	return Object.assign(new Error(reason), { code: 'narwal/local-web-wire' })
}

/** 编码 flag 之后的载荷；flag 由发送方单独写入首字节。 */
export function encodeLocalWebRecord(flag, header, body = Buffer.alloc(0)) {
	if (flag !== WIRE_DOWN_FLAG && flag !== WIRE_UP_FLAG) throw invalid('invalid wire flag')
	if (!header || typeof header !== 'object' || Array.isArray(header)) throw invalid('invalid wire header')
	if (!Buffer.isBuffer(body)) body = Buffer.from(body)
	const json = Buffer.from(JSON.stringify(header))
	if (!json.length || json.length > MAX_WIRE_HEADER) throw invalid('wire header too large')
	/* 正文与头一起必须落在一个 16 KiB 明文记录里；正文本身不超过 15 KiB。 */
	if (body.length > HTTP_DATA_BYTES) throw invalid('wire body too large')
	const total = 2 + json.length + body.length
	if (total > MAX_WIRE_PAYLOAD) throw invalid('wire record too large')
	const packet = Buffer.allocUnsafe(total)
	packet.writeUInt16BE(json.length, 0)
	json.copy(packet, 2)
	body.copy(packet, 2 + json.length)
	return packet
}

/** 解码 flag 之后的载荷；只接受协议内已知的 kind 与合法 RPC/grant 标识。 */
export function decodeLocalWebRecord(flag, payload) {
	if (flag !== WIRE_DOWN_FLAG && flag !== WIRE_UP_FLAG) throw invalid('invalid wire flag')
	if (!Buffer.isBuffer(payload)) payload = Buffer.from(payload ?? [])
	if (payload.length < 3 || payload.length > MAX_WIRE_PAYLOAD) throw invalid('invalid wire record length')
	const headerLength = payload.readUInt16BE(0)
	if (!headerLength || headerLength > MAX_WIRE_HEADER || 2 + headerLength > payload.length) {
		throw invalid('invalid wire header length')
	}
	let header
	try {
		header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(2, 2 + headerLength)))
	} catch {
		throw invalid('invalid wire header')
	}
	if (!header || typeof header !== 'object' || Array.isArray(header)) throw invalid('invalid wire header')
	if (!RPC_ID.test(typeof header.rid === 'string' ? header.rid : '')) throw invalid('invalid wire rpc id')
	if (flag === WIRE_DOWN_FLAG) {
		if (!DOWN_KINDS.has(header.kind)) throw invalid('invalid wire kind')
	} else {
		if (!UP_KINDS.has(header.kind)) throw invalid('invalid wire kind')
		if (typeof header.id !== 'string' || !header.id || typeof header.socketId !== 'string' || !header.socketId) {
			throw invalid('invalid wire socket identity')
		}
	}
	const body = payload.subarray(2 + headerLength)
	/* flag 6/7 的正文都不得超过 15 KiB；首块 6 KiB 由发送端另行限制。 */
	if (body.length > HTTP_DATA_BYTES) throw invalid('wire body too large')
	return { flag, header, body }
}