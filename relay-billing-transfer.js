// 真实传输层的商业计量接线（#10 D）。
//
// 所有入口都先问同一个问题：这是不是 Relay？`device.transport !== 'relay'` 的
// Wi-Fi/Tailscale 直连不创建预约、不结算、不拦截，商业流量恒为零。这里只处理
// 「如何把一次已确认的传输换算成匿名字节数」，账本与快照校验仍由 `relay-billing.js` 负责。
import {
	BILLING_CODES, businessQuotaExhausted, isBillingError,
} from './relay-billing.js'

const PROMPT_NAMESPACES = new Set(['session', 'conversation', 'chat', 'assistant', 'agent', 'turn'])
const PROMPT_METHOD = /^(?:send|submit|prompt|message|turn|create|append|attach|run)/i
const UPLOAD_NAMESPACES = new Set(['fileUploads', 'attachments', 'attachmentUploads', 'upload', 'files'])
const FILE_BLOCK_TYPES = new Set(['image', 'file', 'audio', 'video', 'document'])
const INLINE_KEYS = ['data', 'inlineData', 'fileData', 'file_data', 'inline_data', 'base64Data',
	'inlineFile', 'base64', 'bytes', 'blob', 'content']
const FILE_HINTS = ['receiptId', 'attachmentId', 'attachment', 'mediaType', 'mimeType', 'fileName', 'name', 'source']

export const isRelayTransport = device => device?.transport === 'relay'
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** 未装配计费（例如纯直连 profile / 旧运行时）时不改变既有行为。 */
export function billingOf(bridge, device) {
	const billing = bridge?.billing
	if (!billing || typeof billing.reserve !== 'function' || typeof billing.assertBusiness !== 'function') return null
	if (device?.tokenId && billing.isLegacy?.(device.tokenId) === true) return null
	return billing
}

export function assertBusinessAccess(bridge, device) {
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device)) return null
	billing.assertBusiness(device.tokenId)
	return billing
}

/** 必须在创建 grant、解析上游 URL 或访问端口之前调用。 */
export function assertLocalWebAccess(bridge, device) {
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device)) return null
	billing.assertLocalWeb(device.tokenId)
	return billing
}

class UploadMeter {
	constructor(billing, pairId, reservation, offset = 0) {
		this.billing = billing
		this.pairId = pairId
		this.reservation = reservation
		this.operationId = reservation.operationId
		this.offset = offset
		this.limit = reservation.limitBytes
		const connection = billing.connection?.(pairId)
		this.routeId = connection?.routeId
		this.connectionGen = connection?.connectionGen
	}

	/** 手机已送到的累计字节；同一水位重放不会重复扣量，也绝不放行超过 grantedBytes。 */
	async advance(bytes) {
		const pending = bytes - this.offset
		if (pending > this.limit) throw businessQuotaExhausted(this.billing.snapshot(this.pairId))
		await this.billing.settle({ pairId: this.pairId, operationId: this.operationId,
			bytes: Math.max(0, Math.min(pending, this.limit)) })
	}

	async release() {
		try {
			await this.billing.release({ pairId: this.pairId, operationId: this.operationId })
			return true
		} catch {
			// 归还失败的预约必须保留：调用方据此保留清理记录并重试。
			return false
		}
	}
}

/** 上传按当前路径声明剩余大小；实际扣量随后按该预约内的累计水位推进。 */
export async function beginUploadReservation(bridge, device, { size, offset = 0 }) {
	const raw = bridge?.billing
	if (raw && isRelayTransport(device) && !raw.snapshot?.(device.tokenId) && !raw.isLegacy?.(device.tokenId)) {
		await raw.waitSync?.(device.tokenId)
	}
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device) || !Number.isSafeInteger(size) || size <= offset) return null
	const remaining = size - offset
	const reservation = await billing.reserve({
		pairId: device.tokenId, direction: 'up', bytes: remaining, kind: 'attachmentUpload',
	})
	if (reservation.limitBytes < remaining) {
		await billing.release({ pairId: device.tokenId, operationId: reservation.operationId }).catch(() => {})
		throw businessQuotaExhausted(billing.snapshot(device.tokenId))
	}
	return new UploadMeter(billing, device.tokenId, reservation, offset)
}

/** 原件读取只在拿到真实分段长度后预约；缩略图与缓存命中不经过这里。 */
export function artifactReadMeter(bridge, device, method, args) {
	if (method !== 'readArtifact' || args?.variant === 'thumbnail') return null
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device)) return null
	const pairId = device.tokenId
	let reservation = null
	return {
		pairId, billing,
		async reserve(bytes) {
			if (!billing.snapshot?.(pairId) && !billing.isLegacy?.(pairId)) await billing.waitSync?.(pairId)
			if (billing.isLegacy?.(pairId) === true) return null
			reservation = await billing.reserve({ pairId, direction: 'down', bytes, kind: 'artifactOriginal' })
			if (reservation.limitBytes < bytes) {
				const id = reservation.operationId
				reservation = null
				await billing.release({ pairId, operationId: id }).catch(() => {})
				throw businessQuotaExhausted(billing.snapshot(pairId))
			}
			return reservation
		},
		async settle(bytes) {
			if (!reservation) return 0
			const id = reservation.operationId
			reservation = null
			try { await billing.settle({ pairId, operationId: id, bytes, final: true }) }
			catch (error) {
				await billing.release({ pairId, operationId: id }).catch(() => {})
				throw error
			}
			return bytes
		},
		async release() {
			if (!reservation) return
			const id = reservation.operationId
			reservation = null
			await billing.release({ pairId, operationId: id }).catch(() => {})
		},
	}
}

/** 旧 `session.attachment` 原图入口：先过满额门禁，再按实际回包正文结算。 */
export function legacyAttachmentMeter(bridge, device) {
	const billing = assertBusinessAccess(bridge, device)
	if (!billing) return null
	billing.assertQuota(device.tokenId, 1)
	return {
		pairId: device.tokenId, billing,
		async charge(value) {
			const bytes = contentBytes(value)
			if (bytes > 0) await billing.charge({
				pairId: device.tokenId, direction: 'down', bytes, kind: 'artifactOriginal',
			})
			return bytes
		},
	}
}

export function contentBytes(value) {
	const data = value?.data
	if (Buffer.isBuffer(data)) return data.length
	if (typeof data === 'string') return Buffer.from(data, 'base64').length
	return 0
}

/** wire v1 的正文就是压缩后的字节；旧 JSON 分支按 base64 文本的线上长度计。 */
export function encodedBodyBytes(wire, bytes) {
	if (!bytes?.length) return 0
	return wire === 1 ? bytes.length : Buffer.byteLength(bytes.toString('base64'), 'utf8')
}

export function localWebWriteBytes(args) {
	if (args?.wire === 1) return Buffer.isBuffer(args.data) ? args.data.length : 0
	return typeof args.body === 'string' ? Buffer.byteLength(args.body, 'utf8') : 0
}

export async function chargeLocalWeb(bridge, device, direction, bytes) {
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device) || !Number.isSafeInteger(bytes) || bytes <= 0) return null
	return billing.charge({ pairId: device.tokenId, direction, bytes, kind: 'localWeb' })
}

/**
 * 上行正文先预约、后写入、最后 final 结算。
 * 恰好耗尽额度时，撤销事件必须排在已获准块交付之后，不能先销毁 socket。
 */
export async function beginLocalWebWrite(bridge, device, bytes) {
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device) || !Number.isSafeInteger(bytes) || bytes <= 0) {
		return { commit: async () => null, cancel: async () => {} }
	}
	const reservation = await billing.reserve({ pairId: device.tokenId, direction: 'up', bytes, kind: 'localWeb' })
	if (reservation.limitBytes < bytes) {
		await billing.release({ pairId: device.tokenId, operationId: reservation.operationId }).catch(() => {})
		throw businessQuotaExhausted(billing.snapshot(device.tokenId))
	}
	let state = 'open'
	const cancel = async () => {
		if (state !== 'open') return
		state = 'cancelled'
		await billing.release({ pairId: device.tokenId, operationId: reservation.operationId }).catch(() => {})
	}
	return {
		reservation,
		async commit() {
			if (state !== 'open') return null
			state = 'committed'
			try {
				await billing.settle({ pairId: device.tokenId, operationId: reservation.operationId, bytes, final: true })
			} catch (error) {
				await billing.release({ pairId: device.tokenId, operationId: reservation.operationId }).catch(() => {})
				throw error
			}
			return reservation
		},
		cancel,
	}
}

function bypassError(reason) {
	return {
		code: 'narwal/upload-unavailable',
		message: reason === 'inline-file-data'
			? 'Relay 通道下的附件必须走可计量的续传入口。'
			: 'Relay 通道下请使用可计量的附件上传入口。',
		details: { reason },
	}
}

const isBinary = value => Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer
const hasPayload = value => (typeof value === 'string' && value.length > 0) ||
	(isBinary(value) && value.byteLength > 0)

/** 只按真实附件的内联字段判定；不去递归任意字符串，长 URL/data URL 的纯文本永远放行。 */
function inlinePayload(value) {
	if (!plain(value)) return false
	for (const key of INLINE_KEYS) {
		const payload = value[key]
		if (hasPayload(payload)) return true
		if (plain(payload) && inlinePayload(payload)) return true
	}
	for (const key of ['source', 'attachment', 'file', 'image']) {
		if (plain(value[key]) && inlinePayload(value[key])) return true
	}
	return false
}

function uploaded(block) {
	return (typeof block.receiptId === 'string' && block.receiptId.length > 0) ||
		(typeof block.attachmentId === 'string' && block.attachmentId.length > 0)
}

function inlineAttachment(block, forced = false) {
	if (!plain(block)) return false
	if (uploaded(block)) return false
	const type = typeof block.type === 'string' ? block.type.toLowerCase() : ''
	const looksLikeFile = forced || FILE_BLOCK_TYPES.has(type) || FILE_HINTS.some(key => key in block)
	return looksLikeFile && inlinePayload(block)
}

function promptBlocks(args) {
	const request = plain(args?.request) ? args.request : plain(args) ? args : {}
	const blocks = []
	const content = request.content ?? request.prompt
	if (Array.isArray(content)) for (const block of content) blocks.push({ block, forced: false })
	const messages = request.messages ?? args?.messages
	if (Array.isArray(messages)) {
		for (const message of messages) {
			if (Array.isArray(message?.content)) for (const block of message.content) blocks.push({ block, forced: false })
		}
	}
	for (const key of ['attachments', 'files', 'images']) {
		if (Array.isArray(request[key])) for (const block of request[key]) blocks.push({ block, forced: true })
		if (Array.isArray(args?.[key]) && args !== request) for (const block of args[key]) blocks.push({ block, forced: true })
	}
	return blocks
}

/** prompt 的附件必须已走 attachmentUpload；纯文本（含 data URL）与已上传凭据放行。 */
export function promptHasInlineAttachment(args) {
	return promptBlocks(args).some(({ block, forced }) => inlineAttachment(block, forced))
}

/**
 * 商业 Relay 上绕过续传的入口：直连 `fileUploads.upload*` 与 prompt 内嵌文件数据。
 * 返回结构化错误对象；不返回时交给正常 RPC 路径（文字聊天完全不受影响）。
 */
export function relayBusinessBypass(bridge, device, ns, method, args) {
	if (!isRelayTransport(device) || !billingOf(bridge, device)) return null
	if (UPLOAD_NAMESPACES.has(ns) && /^upload/i.test(method)) return bypassError('metered-upload-required')
	if (!PROMPT_NAMESPACES.has(ns) || !PROMPT_METHOD.test(method)) return null
	return promptHasInlineAttachment(args) ? bypassError('inline-file-data') : null
}

export { BILLING_CODES, isBillingError }
