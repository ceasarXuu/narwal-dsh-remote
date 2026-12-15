import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
	detectImageMediaType,
	isOriginalImageMediaType,
	mediaTypeMatchesImage,
	normalizeImageFileName,
} from './image-file-types.js'
import { beginUploadReservation } from './relay-billing-transfer.js'

const ID = /^[A-Za-z0-9._:-]{1,128}$/
const CHUNK_BYTES = 11_250
const FILE_LIMIT = 32 * 1024 * 1024
const PAIR_BYTES = 64 * 1024 * 1024
const TOTAL_BYTES = 256 * 1024 * 1024
const PAIR_IN_PROGRESS = 4
const TOTAL_IN_PROGRESS = 32
const PAIR_RECORDS = 32
const TOTAL_RECORDS = 128
const TTL_MS = 10 * 60_000
const RUN_DIR = /^run-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/
const HEAD_BYTES = 64 * 1024

function uploadError(reason, message) {
	return Object.assign(new Error(message), { code: `narwal/upload-${reason}` })
}

function badRequest() {
	return uploadError('bad-request', '附件上传请求无效。')
}

function conflict() {
	return uploadError('conflict', '附件上传内容或进度已变化。请重新读取上传进度。')
}

function unavailable() {
	return uploadError('unavailable', '桌面暂时无法上传此附件。')
}

function missing() {
	return uploadError('missing', '附件暂存已失效。请重新开始上传。')
}

function details({ name, size, mediaType, preserveOriginal }) {
	if (typeof name !== 'string' || !name.trim() || name.length > 4096 || /[\u0000-\u001f\u007f]/u.test(name) ||
		!Number.isSafeInteger(size) || size < 0) throw badRequest()
	if (preserveOriginal !== undefined && typeof preserveOriginal !== 'boolean') throw badRequest()
	if (preserveOriginal === true) {
		if (!isOriginalImageMediaType(mediaType)) throw badRequest()
	} else if (mediaType !== undefined && mediaType !== 'image/jpeg') throw badRequest()
	if (size > FILE_LIMIT) throw uploadError('limit', '单个附件不能超过 32 MiB。')
	return { name, size, mediaType, preserveOriginal: preserveOriginal === true }
}

function decodeChunk({ offset, data }) {
	if (!Number.isSafeInteger(offset) || offset < 0 || !data?.length) throw badRequest()
	if (Buffer.isBuffer(data)) {
		if (data.length > CHUNK_BYTES) throw badRequest()
		return data
	}
	if (typeof data !== 'string' || data.length > CHUNK_BYTES * 4 / 3) {
		throw badRequest()
	}
	const bytes = Buffer.from(data, 'base64')
	if (!bytes.length || bytes.toString('base64') !== data) throw badRequest()
	return bytes
}

function position(upload) {
	const { offset, receiptId } = upload
	return receiptId ? { offset, receiptId } : { offset }
}

async function verifyPrivateDirectory(path) {
	const info = await lstat(path)
	// Windows 无 POSIX 权限位与 uid，私有性由 ACL 保证，只校验类型。
	if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0) || (process.getuid && info.uid !== process.getuid())) throw unavailable()
}

async function removeAbandonedRuns(root) {
	try { await verifyPrivateDirectory(root) }
	catch (error) {
		if (error.code === 'ENOENT') return
		throw error
	}
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const match = entry.isDirectory() && RUN_DIR.exec(entry.name)
		if (!match) continue
		try { process.kill(Number(match[1]), 0) }
		catch (error) {
			if (error.code === 'ESRCH') await rm(join(root, entry.name), { recursive: true, force: true })
		}
	}
}

export class AttachmentUploads {
	constructor(bridge) {
		this.bridge = bridge
		this.entries = new Map()
		this.root = join(bridge.store.dir, 'attachment-uploads')
		this.startupCleanup = removeAbandonedRuns(this.root).catch(() => this.reportCleanupFailure())
		this.sweep = setInterval(() => {
			for (const upload of this.entries.values()) {
				if (upload.expiresAt <= Date.now()) this.discard(upload)
			}
		}, 60_000).unref()
	}

	get service() {
		const service = this.bridge.ctx.get('fileUploads')
		return typeof service?.uploadStream === 'function' && typeof service.uploadImageStream === 'function' ? service : undefined
	}

	get available() { return Boolean(this.service) }

	async invoke(device, args) {
		if (this.closed || device.disposed || !device.active || !device.transport || !device.peer ||
			!this.bridge.relayV2?.pairings.paired(device.tokenId) || !this.available) throw unavailable()
		const { action, sessionId, uploadId } = args
		if (typeof sessionId !== 'string' || !ID.test(sessionId) || typeof uploadId !== 'string' || !ID.test(uploadId) ||
			!['open', 'append', 'finish', 'cancel'].includes(action)) throw badRequest()
		const pairId = device.tokenId
		const key = JSON.stringify([pairId, sessionId, uploadId])
		let upload = this.entries.get(key)
		let created = false
		if (action === 'cancel') {
			if (upload) await this.discard(upload)
			return { offset: 0 }
		}
		if (upload?.expiresAt <= Date.now()) {
			await this.discard(upload)
			if (this.closed || !this.bridge.relayV2?.pairings.paired(pairId)) throw unavailable()
			upload = this.entries.get(key)
		}
		if (action === 'open') {
			const meta = details(args)
			if (!upload) {
				upload = this.reserve(key, pairId, sessionId, meta)
				created = true
			}
			if (upload.requestName !== meta.name || upload.size !== meta.size || upload.mediaType !== meta.mediaType ||
				upload.preserveOriginal !== meta.preserveOriginal) throw conflict()
		}
		if (!upload || upload.controller.signal.aborted) throw missing()
		if (upload.queued >= 4) throw uploadError('limit', '附件当前有过多未完成的请求。')
		upload.queued++
		const result = upload.pending.then(async () => {
			if (upload.controller.signal.aborted) throw missing()
			/* 每次 open/恢复续传都按当前传输路径重新确认预约；并发 append 也先过这道门禁。 */
			await this.ensureMeter(upload, device)
			let value
			if (action === 'open') value = position(upload)
			else if (action === 'append') value = await this.append(upload, args, decodeChunk(args))
			else value = await this.finish(upload)
			upload.expiresAt = Date.now() + TTL_MS
			return value
		}).finally(() => { upload.queued-- })
		void result.catch(async () => {
			// 首次预约失败（满额/账本不可用）不留下无计量器的新暂存；已有进度必须保留可续传。
			if (created && !upload.receiptId) await this.discard(upload).catch(() => {})
		})
		upload.pending = result.catch(() => {})
		return result
	}

	/**
	 * 计量器跟随当前传输路径：直连转 Relay 补建，Relay 转直连停用，换路/换代后
	 * 先 final 归还旧预约再按剩余字节建立新预约。调用点已在 upload.pending 串行链内。
	 */
	async ensureMeter(upload, device) {
		const relay = device?.transport === 'relay'
		const connection = relay ? this.bridge.billing?.connection?.(upload.pairId) : null
		if (!relay) {
			const old = upload.meter
			upload.meter = undefined
			await old?.release()
			return
		}
		const remaining = upload.size - upload.offset
		const reusable = upload.meter && upload.meter.routeId === connection?.routeId &&
			upload.meter.connectionGen === connection?.connectionGen &&
			upload.meter.offset <= upload.offset && upload.meter.limit - (upload.offset - upload.meter.offset) >= remaining
		if (reusable || remaining <= 0) return
		const old = upload.meter
		upload.meter = undefined
		await old?.release()
		const meter = await beginUploadReservation(this.bridge, device, { size: upload.size, offset: upload.offset })
		if (upload.controller.signal.aborted) {
			upload.meter = meter
			let released = false
			try { released = (await meter?.release()) !== false } catch { released = false }
			if (released) upload.meter = undefined
			else this.entries.set(upload.key, upload)
			throw missing()
		}
		upload.meter = meter
	}

	reserve(key, pairId, sessionId, meta) {
		const records = [...this.entries.values()]
		const ownRecords = records.filter(upload => upload.pairId === pairId)
		const partial = records.filter(upload => !upload.receiptId || upload.path)
		const ownPartial = partial.filter(upload => upload.pairId === pairId)
		const bytes = uploads => uploads.reduce((total, upload) => total + upload.size, meta.size)
		if (records.length >= TOTAL_RECORDS || ownRecords.length >= PAIR_RECORDS ||
			partial.length >= TOTAL_IN_PROGRESS || ownPartial.length >= PAIR_IN_PROGRESS ||
			bytes(partial) > TOTAL_BYTES || bytes(ownPartial) > PAIR_BYTES) {
			throw uploadError('limit', '桌面附件暂存已满。请取消未完成的附件上传或稍后重试。')
		}
		const upload = {
			key, pairId, sessionId, ...meta, requestName: meta.name, offset: 0, queued: 0,
			pending: Promise.resolve(), controller: new AbortController(), expiresAt: Date.now() + TTL_MS,
		}
		this.entries.set(key, upload)
		return upload
	}

	async stage(upload) {
		if (upload.handle) return upload.handle
		this.directory ??= this.createDirectory().catch(error => {
			this.directory = undefined
			throw error
		})
		const directory = await this.directory
		upload.controller.signal.throwIfAborted()
		const path = join(directory, randomUUID())
		const handle = await open(path, 'wx+', 0o600)
		upload.path = path
		upload.handle = handle
		return handle
	}

	async createDirectory() {
		await this.startupCleanup
		await mkdir(this.root, { recursive: true, mode: 0o700 })
		await verifyPrivateDirectory(this.root)
		return mkdtemp(join(this.root, `run-${process.pid}-`))
	}

	async append(upload, { offset }, bytes) {
		const end = offset + bytes.length
		if (upload.receiptId || offset > upload.offset || end > upload.size) throw conflict()
		/* 只对真正新增的字节推进水位；续传重放同一区间不重复扣量。 */
		if (offset === upload.offset && end > offset) await upload.meter?.advance(end)
		const handle = await this.stage(upload)
		if (offset < upload.offset) {
			if (end > upload.offset) throw conflict()
			const saved = Buffer.alloc(bytes.length)
			for (let done = 0; done < saved.length;) {
				const { bytesRead } = await handle.read(saved, done, saved.length - done, offset + done)
				if (!bytesRead) throw conflict()
				done += bytesRead
			}
			if (!saved.equals(bytes)) throw conflict()
			return position(upload)
		}
		for (let done = 0; done < bytes.length;) {
			const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, offset + done)
			if (!bytesWritten) throw unavailable()
			done += bytesWritten
		}
		upload.offset = end
		return position(upload)
	}

	async readHead(upload, length) {
		if (!length) return Buffer.alloc(0)
		const handle = await this.stage(upload)
		const head = Buffer.alloc(length)
		let read = 0
		while (read < length) {
			const { bytesRead } = await handle.read(head, read, length - read, read)
			if (!bytesRead) break
			read += bytesRead
		}
		return head.subarray(0, read)
	}

	async verifyOriginal(upload) {
		const prefix = await this.readHead(upload, Math.min(upload.size, 16))
		let length = prefix.length
		if (prefix.length >= 16 && prefix.toString('latin1', 4, 8) === 'ftyp') {
			const declared = prefix.readUInt32BE(0)
			if (declared >= 16) length = Math.min(upload.size, declared, HEAD_BYTES)
		}
		const head = length > prefix.length ? await this.readHead(upload, length) : prefix
		const detected = detectImageMediaType(head)
		if (!detected || !mediaTypeMatchesImage(upload.mediaType, detected)) {
			throw uploadError('media-type', '文件内容与声明的图片类型不一致。')
		}
		const corrected = normalizeImageFileName(upload.name, detected)
		if (Buffer.byteLength(corrected, 'utf8') > 255) throw badRequest()
		upload.name = corrected
	}

	async finish(upload) {
		if (upload.receiptId) return position(upload)
		if (upload.offset !== upload.size) throw conflict()
		const service = this.service
		if (!service) throw unavailable()
		await this.stage(upload)
		if (upload.preserveOriginal) await this.verifyOriginal(upload)
		const { sessionId, name, mediaType, controller: { signal } } = upload
		const data = createReadStream(upload.path, { signal })
		// An abort before DSH starts iterating still belongs to this request.
		data.on('error', () => {})
		try {
			const result = upload.preserveOriginal
				? await service.uploadStream({ sessionId, data, name, mediaType, signal })
				: mediaType
					? await service.uploadImageStream({ sessionId, data, name, mediaType, signal })
					: await service.uploadStream({ sessionId, data, name, signal })
			if (typeof result?.receiptId !== 'string' || !result.receiptId) throw unavailable()
			upload.receiptId = result.receiptId
		} finally { data.destroy() }
		// 文件已经交付给宿主：强制推清末尾批次水位并归还预约余量；结算失败不能吞掉已完成的附件（R7-05）。
		try { await upload.meter?.advance(upload.offset, { force: true }) } catch { /* retried by the next settle */ }
		await upload.meter?.release()
		upload.meter = undefined
		await this.releaseFile(upload).catch(() => this.reportCleanupFailure())
		return position(upload)
	}

	async releaseFile(upload) {
		if (upload.handle) {
			await upload.handle.close()
			upload.handle = undefined
		}
		if (upload.path) {
			await rm(upload.path, { force: true })
			upload.path = undefined
		}
	}

	discard(upload) {
		upload.controller.abort()
		upload.discarding ??= upload.pending.then(async () => {
			await this.releaseFile(upload)
			const released = upload.meter ? await upload.meter.release() : true
			if (!released) {
				// 归还预约失败时保留清理记录，后续 cancel/sweep 还能再次发出 final:true。
				upload.discarding = undefined
				this.reportCleanupFailure()
				return
			}
			upload.meter = undefined
			this.entries.delete(upload.key)
		}).catch(() => {
			upload.discarding = undefined
			this.reportCleanupFailure()
		})
		return upload.discarding
	}

	revoke(pairId) {
		for (const upload of this.entries.values()) {
			if (upload.pairId === pairId) this.discard(upload)
		}
	}

	async close() {
		this.closed = true
		clearInterval(this.sweep)
		await Promise.all([...this.entries.values()].map(upload => this.discard(upload)))
		await this.startupCleanup
		const directory = await this.directory?.catch(() => undefined)
		if (directory) await rm(directory, { recursive: true, force: true }).catch(() => this.reportCleanupFailure())
	}

	reportCleanupFailure() {
		this.bridge.log.warn('attachment upload staging cleanup failed')
	}
}
