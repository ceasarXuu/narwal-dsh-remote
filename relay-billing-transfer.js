// 真实传输层的商业计量接线（#10 D）。
//
// 所有入口都先问同一个问题：这是不是 Relay？`device.transport !== 'relay'` 的
// Wi-Fi/Tailscale 直连不创建预约、不结算、不拦截，商业流量恒为零。这里只处理
// 「如何把一次已确认的传输换算成匿名字节数」，账本与快照校验仍由 `relay-billing.js` 负责。
import { randomBytes } from 'node:crypto'
import { BILLING_CODES, billingUnavailable, businessQuotaExhausted, isBillingError } from './relay-billing.js'
import { deliverTerminalOutputWithPump, flushTerminalOutputLeases, reclaimOutputLeaseForAccount, reclaimOutputLeaseIfTight, shouldReclaimAndRetryCharge } from './relay-billing-route.js'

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

/** 冷启动 Relay 激活后若尚未拉回首份权益快照，等待进行中的 sync 收敛。 */
export async function ensureBillingSynced(bridge, device) {
	const raw = bridge?.billing
	if (!raw || !isRelayTransport(device) || !device?.tokenId) return null
	if (!raw.snapshot?.(device.tokenId) && !raw.isLegacy?.(device.tokenId)) {
		await raw.waitSync?.(device.tokenId)
	}
	return billingOf(bridge, device)
}

export function assertBusinessAccess(bridge, device) {
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device)) return null
	billing.assertBusiness(device.tokenId); return billing
}
export async function assertBusinessAccessAsync(bridge, device, { requireCommercial = false } = {}) {
	const billing = await ensureBillingSynced(bridge, device)
	if (requireCommercial && isRelayTransport(device) && bridge?.billing && bridge.billing.isLegacy?.(device.tokenId) === true) {
		throw billingUnavailable('route-unattached')
	}
	if (!billing || !isRelayTransport(device)) return null
	billing.assertBusiness(device.tokenId); return billing
}
export function assertLocalWebAccess(bridge, device) {
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device)) return null
	billing.assertLocalWeb(device.tokenId); return billing
}
export async function assertLocalWebAccessAsync(bridge, device) {
	const billing = await ensureBillingSynced(bridge, device)
	if (!billing || !isRelayTransport(device)) return null
	billing.assertLocalWeb(device.tokenId); return billing
}

const UPLOAD_SETTLE_BATCH_BYTES = 256 * 1024
const UPLOAD_SETTLE_INTERVAL_MS = 500

class UploadMeter {
	constructor(billing, pairId, reservation, offset = 0) {
		const conn = billing.connection?.(pairId)
		Object.assign(this, {
			billing, pairId, reservation, operationId: reservation.operationId, offset,
			limit: reservation.limitBytes, routeId: conn?.routeId, connectionGen: conn?.connectionGen,
			pendingWatermark: 0, settledWatermark: 0, lastSettleAt: 0,
		})
	}
	/** 手机已送到的累计字节；首片/恢复立即结算，连续高速分片按 256KiB / 250ms 合并结算，避免 429 限流（R7-05）。 */
	async advance(bytes, { force = false } = {}) {
		const pending = bytes - this.offset
		if (pending > this.limit) throw businessQuotaExhausted(this.billing.snapshot(this.pairId))
		const nextWatermark = Math.max(this.pendingWatermark, Math.max(0, Math.min(pending, this.limit)))
		this.pendingWatermark = nextWatermark
		const due = force || nextWatermark >= this.limit || (nextWatermark > this.settledWatermark && this.settledWatermark === 0)
			|| (nextWatermark - this.settledWatermark) >= UPLOAD_SETTLE_BATCH_BYTES
			|| (nextWatermark > this.settledWatermark && Date.now() - this.lastSettleAt >= UPLOAD_SETTLE_INTERVAL_MS)
		if (!due) return
		await this.billing.settle({ pairId: this.pairId, operationId: this.operationId, bytes: nextWatermark })
		this.settledWatermark = Math.max(this.settledWatermark, nextWatermark)
		this.lastSettleAt = Date.now()
	}
	async release() {
		try {
			if (this.pendingWatermark > this.settledWatermark) {
				await this.billing.settle({ pairId: this.pairId, operationId: this.operationId, bytes: this.pendingWatermark, final: true })
				this.settledWatermark = this.pendingWatermark
				this.lastSettleAt = Date.now()
			} else {
				await this.billing.release({ pairId: this.pairId, operationId: this.operationId })
			}
			return true
		} catch { return false }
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
				const id = reservation.operationId; reservation = null
				await billing.release({ pairId, operationId: id }).catch(() => {})
				throw businessQuotaExhausted(billing.snapshot(pairId))
			}
			return reservation
		},
		async settle(bytes) {
			if (!reservation) return 0
			const id = reservation.operationId; reservation = null
			try { await billing.settle({ pairId, operationId: id, bytes, final: true }) }
			catch (error) { await billing.release({ pairId, operationId: id }).catch(() => {}); throw error }
			return bytes
		},
		async release() {
			if (!reservation) return
			const id = reservation.operationId; reservation = null
			await billing.release({ pairId, operationId: id }).catch(() => {})
		},
	}
}

export function legacyAttachmentMeter(bridge, device) {
	const billing = assertBusinessAccess(bridge, device)
	if (!billing) return null
	billing.assertQuota(device.tokenId, 1)
	return {
		pairId: device.tokenId, billing,
		async charge(value) {
			const bytes = contentBytes(value)
			if (bytes > 0) await billing.charge({ pairId: device.tokenId, direction: 'down', bytes, kind: 'artifactOriginal' })
			return bytes
		},
	}
}

export const contentBytes = value => (Buffer.isBuffer(value?.data) ? value.data.length : typeof value?.data === 'string' ? Buffer.from(value.data, 'base64').length : 0)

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

const TERMINAL_RELAY_BATCH_BYTES = 16 * 1024
const TERMINAL_RELAY_FLUSH_MS = 2500
const TERMINAL_RELAY_MAX_RETRY_BYTES = 4 * 1024 * 1024

function terminalBucketKey(billing, pairId, direction) {
	const conn = billing.connection?.(pairId)
	const routeId = conn?.routeId ?? 'none'
	const gen = conn?.connectionGen ?? 0
	return { key: `${pairId}:${routeId}:${gen}:${direction}`, routeId, connectionGen: gen }
}

function getOrCreateTerminalBucket(bridge, billing, pairId, direction) {
	const store = bridge._terminalRelayMeters ??= new Map()
	const { key, routeId, connectionGen } = terminalBucketKey(billing, pairId, direction)
	let bucket = store.get(key)
	if (!bucket) {
		bucket = { billing, pairId, routeId, connectionGen, direction, bytes: 0, inflightBytes: 0, pendingBatches: [], timer: null, inflight: null, exhausted: false }
		store.set(key, bucket)
	}
	return { store, key, bucket }
}

function strictPool(bridge, pairId) {
	const map = bridge._strictRelayInflight ??= new Map()
	let entry = map.get(pairId)
	if (!entry) { entry = { bytes: 0, tasks: new Set() }; map.set(pairId, entry) }
	return entry
}

function outstandingBytesForPair(bridge, pairId) {
	let total = bridge?._strictRelayInflight?.get(pairId)?.bytes ?? 0
	for (const b of bridge?._terminalRelayMeters?.values() ?? []) {
		if (b.pairId !== pairId) continue
		total += b.bytes + b.inflightBytes
		for (const batch of b.pendingBatches) total += batch.bytes
	}
	return total
}

function scheduleTerminalRetry(bridge, store, key, bucket) {
	if (bucket.timer || bridge?.stopping || bucket.draining || (bucket.bytes <= 0 && bucket.pendingBatches.length === 0)) return
	bucket.timer = setTimeout(() => { void flushTerminalBucket(bridge, store, key, bucket) }, TERMINAL_RELAY_FLUSH_MS)
	bucket.timer.unref?.()
}

function freezeNewBatch(bucket) {
	if (bucket.bytes <= 0) return
	bucket.pendingBatches.push({ opId: randomBytes(16).toString('hex'), bytes: bucket.bytes, routeId: bucket.routeId, connectionGen: bucket.connectionGen })
	bucket.bytes = 0
}

function flushTerminalBucket(bridge, store, key, bucket) {
	if (bucket.timer) { clearTimeout(bucket.timer); bucket.timer = null }
	freezeNewBatch(bucket)
	if (bucket.inflight) return bucket.inflight
	const batch = bucket.pendingBatches[0]
	if (!batch) {
		if (!bucket.exhausted && bucket.inflightBytes <= 0) store.delete(key)
		return Promise.resolve()
	}
	const conn = bucket.billing.connection?.(bucket.pairId)
	// 路由或连接代际已切换时，绝不把旧连接的延迟批次记账到新路由。
	if (conn && (conn.routeId !== batch.routeId || conn.connectionGen !== batch.connectionGen)) {
		bucket.pendingBatches.shift()
		if (bucket.pendingBatches.length > 0 || bucket.bytes > 0) return flushTerminalBucket(bridge, store, key, bucket)
		if (bucket.inflightBytes <= 0 && !bucket.exhausted) store.delete(key)
		return Promise.resolve()
	}
	bucket.pendingBatches.shift()
	bucket.inflightBytes += batch.bytes
	const task = bucket.billing.charge({
		pairId: bucket.pairId, direction: bucket.direction, bytes: batch.bytes, kind: 'remoteTerminal', operationId: batch.opId,
	}).then(() => {
		bucket.exhausted = false
	}).catch(error => {
		if (error?.code === BILLING_CODES.BUSINESS_QUOTA_EXHAUSTED) { bucket.exhausted = true; return }
		if (error?.code === BILLING_CODES.STALE) return
		// 瞬时错误原样保留不可变批次（opId + bytes 绝不与新到达字节合并），并排程退避补报。
		const queued = bucket.pendingBatches.reduce((sum, item) => sum + item.bytes, 0)
		if (queued + batch.bytes <= TERMINAL_RELAY_MAX_RETRY_BYTES) bucket.pendingBatches.unshift(batch)
		scheduleTerminalRetry(bridge, store, key, bucket)
	}).finally(() => {
		bucket.inflightBytes = Math.max(0, bucket.inflightBytes - batch.bytes)
		if (bucket.inflight === task) bucket.inflight = null
		if (!bucket.draining && !bridge?.stopping && (bucket.bytes > 0 || (bucket.pendingBatches.length > 0 && !bucket.timer))) {
			void flushTerminalBucket(bridge, store, key, bucket)
			return
		}
		if (bucket.bytes <= 0 && bucket.pendingBatches.length === 0 && bucket.inflightBytes <= 0 && !bucket.timer && !bucket.exhausted) {
			store.delete(key)
		}
	})
	bucket.inflight = task
	return task
}

/** 批量终端门禁与计量（按 pairId 全代际/双向共享配额，不可变批次重试）。 */
export function chargeTerminalRelay(bridge, device, direction, bytes) {
	const billing = billingOf(bridge, device)
	if (!billing || !isRelayTransport(device) || !Number.isSafeInteger(bytes) || bytes <= 0) return true
	const pairId = device.tokenId
	try { billing.assertBusiness(pairId); billing.assertQuota(pairId, bytes) } catch { return false }
	const { store, key, bucket } = getOrCreateTerminalBucket(bridge, billing, pairId, direction)
	const usage = billing.usage?.(pairId)
	const outstanding = outstandingBytesForPair(bridge, pairId)
	if (bucket.exhausted) {
		if (usage && (usage.limitBytes === null || usage.effectiveUsedBytes + outstanding + bytes <= usage.limitBytes)) bucket.exhausted = false
		else return false
	}
	if (usage && usage.limitBytes !== null && usage.effectiveUsedBytes + outstanding + bytes > usage.limitBytes) {
		bucket.exhausted = true
		void flushTerminalBucket(bridge, store, key, bucket)
		return false
	}
	bucket.bytes += bytes
	if (bucket.bytes >= TERMINAL_RELAY_BATCH_BYTES) void flushTerminalBucket(bridge, store, key, bucket)
	else scheduleTerminalRetry(bridge, store, key, bucket)
	return true
}

/** 严格先预约结算后放行计费（供终端 RPC、实时 PTY Relay 输出与头像传输共享统一配额池）。 */
export async function chargeTerminalRelayStrict(bridge, device, direction, bytes, { kind = 'remoteTerminal', isCancelled = null, forwardCancel = false, requireCommercial = false } = {}) {
	const billing = await ensureBillingSynced(bridge, device)
	if (isCancelled?.() || !isRelayTransport(device)) return null
	if (requireCommercial && (!billing || bridge?.billing?.isLegacy?.(device.tokenId) === true)) {
		throw billingUnavailable(bridge?.billing?.isLegacy?.(device.tokenId) === true ? 'route-unattached' : 'billing-unconfigured')
	}
	if (!billing || !Number.isSafeInteger(bytes) || bytes <= 0) return null
	const pairId = device.tokenId
	billing.assertBusiness(pairId)
	billing.assertQuota(pairId, bytes)
	await reclaimOutputLeaseIfTight(bridge, billing, pairId, outstandingBytesForPair(bridge, pairId) + bytes)
	if (isCancelled?.()) return null
	const usage = billing.usage?.(pairId)
	const outstanding = outstandingBytesForPair(bridge, pairId)
	if (usage && usage.limitBytes !== null && usage.effectiveUsedBytes + outstanding + bytes > usage.limitBytes) {
		throw businessQuotaExhausted(billing.snapshot?.(pairId), usage.effectiveUsedBytes + outstanding)
	}
	const pool = strictPool(bridge, pairId)
	pool.bytes += bytes
	const cancelOpt = forwardCancel && typeof isCancelled === 'function' ? { isCancelled } : {}
	const task = Promise.resolve().then(async () => {
		if (isCancelled?.()) return null
		try { return await billing.charge({ pairId, direction, bytes, kind, ...cancelOpt }) } catch (err) {
			if (isCancelled?.()) return null
			if (!shouldReclaimAndRetryCharge(err, billing, pairId, bytes)) throw err
			if (!await reclaimOutputLeaseForAccount(bridge, billing, pairId)) throw err
			return isCancelled?.() ? null : billing.charge({ pairId, direction, bytes, kind, ...cancelOpt })
		}
	})
	pool.tasks.add(task)
	try {
		return await task
	} finally {
		pool.bytes = Math.max(0, pool.bytes - bytes)
		pool.tasks.delete(task)
		if (pool.bytes <= 0 && pool.tasks.size === 0) bridge._strictRelayInflight?.delete(pairId)
	}
}

/** 实时 PTY 输出走 Relay 时先合并小分片并检测共享 Socket 水位背压，避免丢帧或撑爆 2MB 断连。 */
export function deliverTerminalOutputOverRelay(bridge, device, payload, bytes) {
	return deliverTerminalOutputWithPump({
		bridge, device, payload, bytes,
		chargeStrict: chargeTerminalRelayStrict,
		assertAccess: assertBusinessAccessAsync,
	})
}

export async function flushTerminalRelayMeters(bridge, pairId = null) {
	await flushTerminalOutputLeases(bridge, pairId)
	const store = bridge?._terminalRelayMeters
	for (const [, bucket] of [...(store?.entries() ?? [])]) {
		if (pairId !== null && bucket.pairId !== pairId) continue
		bucket.draining = true
		if (bucket.timer) { clearTimeout(bucket.timer); bucket.timer = null }
	}
	for (let pass = 0; pass < 8; pass += 1) {
		const tasks = []
		for (const [key, bucket] of [...(store?.entries() ?? [])]) {
			if (pairId !== null && bucket.pairId !== pairId) continue
			if (bucket.timer) { clearTimeout(bucket.timer); bucket.timer = null }
			if (bucket.inflight) tasks.push(bucket.inflight)
			else if (pass === 0 && (bucket.bytes > 0 || bucket.pendingBatches.length > 0)) tasks.push(flushTerminalBucket(bridge, store, key, bucket))
			else if (bucket.inflightBytes <= 0) store.delete(key)
		}
		for (const [id, entry] of [...(bridge?._strictRelayInflight?.entries() ?? [])]) {
			if (pairId !== null && id !== pairId) continue
			for (const task of entry.tasks) tasks.push(task)
		}
		if (tasks.length === 0) break
		await Promise.allSettled(tasks)
	}
}

/** Maid 头像在 Relay 通道下的商业流量计量（与终端共享在途配额池，直连完全免费）。 */
export async function chargeMaidAvatarRelay(bridge, device, direction, bytes, opts = {}) {
	return chargeTerminalRelayStrict(bridge, device, direction, bytes, { ...opts, kind: 'maidAvatar' })
}

/** 语音朗读音频在 Relay 通道下的商业流量计量（强制商业计费，与文件/终端/原图共享月度业务配额池，直连完全免费）。 */
export async function chargeReadAloudRelay(bridge, device, bytes, opts = {}) {
	return chargeTerminalRelayStrict(bridge, device, 'down', bytes, {
		...opts,
		kind: 'readAloud',
		forwardCancel: true,
		requireCommercial: true,
	})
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
