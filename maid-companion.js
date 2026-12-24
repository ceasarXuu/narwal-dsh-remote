export const MAID_COMPANION_METHODS = new Map([
	['getMaidAvatar', ['readAvatar', 'avatar']],
	['getMaidProfile', ['readProfile', undefined, true]],
	['setMaidName', ['saveName', 'name', true]],
	['setMaidAvatar', ['saveAvatar', 'dataUrl', true]],
	['clearMaidAvatar', ['clearAvatar', undefined, true]],
	['uploadMaidAvatarChunk', ['saveAvatarBytes', 'avatarUpload', true]],
	['getMaidNotebook', ['notebook']],
	['getMaidPersona', ['readPersona']],
	['setMaidPersona', ['savePersona', 'text']],
	['getMaidMemory', ['searchMemory', 'query']],
	['addMaidMemory', ['addMemory', 'memory']],
	['updateMaidMemory', ['updateMemory', 'memory']],
	['deleteMaidMemory', ['deleteMemory', 'id']],
	['upsertMaidTask', ['upsertTask', 'task']],
	['deleteMaidTask', ['deleteTask', 'id']],
])

const AVATAR_CHUNK_SIZE = 192 * 1024 // Align base64 chunks to three-byte groups.
const MAX_AVATAR_SIZE = 4 * 1024 * 1024
const MAX_AVATAR_CHUNK_BASE64 = Math.ceil(AVATAR_CHUNK_SIZE / 3) * 4
const AVATAR_UPLOAD_TTL_MS = 2 * 60 * 1000
const MAX_PENDING_AVATAR_UPLOADS = 4
const MAX_AVATAR_CHUNKS = 64
const AVATAR_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const BASE64_CHUNK_RE = /^[A-Za-z0-9+/]*={0,2}$/
const preparing = new WeakMap()
const avatarUploads = new WeakMap()

// getMaid only prepares the active generation's existing companion; it never manages bundles.
export async function readMaidReadiness(companion) {
	if (typeof companion?.prepare !== 'function') return { kind: 'unavailable' }
	let pending = preparing.get(companion)
	if (!pending) {
		pending = Promise.resolve().then(() => companion.prepare()).finally(() => preparing.delete(companion))
		preparing.set(companion, pending)
	}
	const result = await pending
	if (typeof result?.sessionId !== 'string' || !result.sessionId || result.sessionId.length > 200) {
		throw new Error('Narwal did not return a valid conversation')
	}
	const profile = companion.readProfile?.()
	return {
		kind: 'ready', sessionId: result.sessionId,
		...(profile ? { profile: { name: profile.name, avatarVersion: profile.version } } : {}),
	}
}

function maidError(code, message) {
	return Object.assign(new Error(message), { code })
}

function removeAvatarUpload(uploads, uploadId, expectedEntry = null) {
	const entry = uploads.get(uploadId)
	if (!entry) return
	if (expectedEntry !== null && entry !== expectedEntry) return
	if (entry.timer) clearTimeout(entry.timer)
	uploads.delete(uploadId)
}

function pruneAvatarUploads(uploads, now = Date.now()) {
	for (const [id, entry] of uploads) {
		if (entry.finalizing) continue
		if (now - entry.updatedAt > AVATAR_UPLOAD_TTL_MS) removeAvatarUpload(uploads, id, entry)
	}
}

function touchAvatarUpload(uploads, uploadId, entry, now = Date.now()) {
	entry.updatedAt = now
	if (entry.timer) clearTimeout(entry.timer)
	entry.timer = setTimeout(() => {
		if (uploads.get(uploadId) === entry) uploads.delete(uploadId)
	}, AVATAR_UPLOAD_TTL_MS)
	entry.timer.unref?.()
}

function getAvatarUploads(companion) {
	let uploads = avatarUploads.get(companion)
	if (!uploads) {
		uploads = new Map()
		avatarUploads.set(companion, uploads)
	}
	return uploads
}

async function saveAvatarResult(companion, operation, body, mimeType) {
	try {
		return await operation.call(companion, body, mimeType)
	} catch (error) {
		if (!error?.code && (error?.name === 'InputError' || error?.constructor?.name === 'InputError')) {
			throw maidError('narwal/maid-invalid-input', error.message)
		}
		throw error
	}
}

async function handleAvatarUploadChunk(companion, operation, args, pairId = '') {
	const { uploadId, mimeType, chunk, offset, final } = args ?? {}
	if (typeof uploadId !== 'string' || !uploadId || uploadId.length > 128 || /[\r\n\0]/.test(uploadId)) {
		throw maidError('narwal/maid-invalid-input', '头像上传标识无效。')
	}
	if (typeof mimeType !== 'string' || !AVATAR_MIME_TYPES.has(mimeType)) {
		throw maidError('narwal/maid-invalid-input', '请选择 PNG、JPEG、WebP 或 GIF 图片。')
	}
	if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_AVATAR_SIZE) {
		throw maidError('narwal/maid-invalid-input', '头像上传位置无效。')
	}
	if (typeof final !== 'boolean') {
		throw maidError('narwal/maid-invalid-input', '头像上传结束标记无效。')
	}
	if (typeof chunk !== 'string' || chunk.length > MAX_AVATAR_CHUNK_BASE64
		|| chunk.length % 4 !== 0 || !BASE64_CHUNK_RE.test(chunk)) {
		throw maidError('narwal/maid-invalid-input', '头像分片数据无效。')
	}
	const bytes = chunk.length ? Buffer.from(chunk, 'base64') : Buffer.alloc(0)
	if (bytes.length > AVATAR_CHUNK_SIZE) {
		throw maidError('narwal/maid-invalid-input', '头像分片过大。')
	}
	if (!final && bytes.length === 0) {
		throw maidError('narwal/maid-invalid-input', '头像分片不能为空。')
	}

	const uploads = getAvatarUploads(companion)
	const now = Date.now()
	pruneAvatarUploads(uploads, now)
	// 按已认证配对设备隔离 uploadId 命名空间，防止不同设备互相覆盖或劫持上传会话。
	const scope = typeof pairId === 'string' && pairId ? pairId : 'default'
	const scopedKey = `${scope}\0${uploadId}`

	let entry = uploads.get(scopedKey)
	if (!entry) {
		if (offset !== 0) {
			throw maidError('narwal/maid-invalid-input', '头像上传会话不存在或偏移量无效。')
		}
		if (uploads.size >= MAX_PENDING_AVATAR_UPLOADS) {
			throw maidError('narwal/maid-busy', '同时进行的头像上传过多，请稍后重试。')
		}
		if (final) {
			if (bytes.length === 0) {
				throw maidError('narwal/maid-invalid-input', '头像内容不能为空。')
			}
			// 落盘写入完成前占位计数，避免大量终结写操作在内存中无界排队。
			entry = { mimeType, chunks: [], received: bytes.length, updatedAt: now, timer: null, finalizing: true }
			uploads.set(scopedKey, entry)
			try {
				const result = await saveAvatarResult(companion, operation, bytes, mimeType)
				return { name: result.name, avatarVersion: result.version }
			} finally {
				removeAvatarUpload(uploads, scopedKey, entry)
			}
		}
		entry = { mimeType, chunks: [bytes], received: bytes.length, updatedAt: now, timer: null, finalizing: false }
		uploads.set(scopedKey, entry)
		touchAvatarUpload(uploads, scopedKey, entry, now)
		return { ok: true, received: entry.received }
	}

	if (entry.finalizing) {
		throw maidError('narwal/maid-busy', '头像正在保存，请稍候。')
	}
	if (entry.mimeType !== mimeType) {
		throw maidError('narwal/maid-invalid-input', '头像格式与上传会话不一致。')
	}
	if (offset !== entry.received) {
		throw maidError('narwal/maid-invalid-input', '头像分片偏移量不匹配。')
	}
	const nextLength = entry.received + bytes.length
	if (nextLength > MAX_AVATAR_SIZE) {
		removeAvatarUpload(uploads, scopedKey)
		throw maidError('narwal/maid-invalid-input', '头像不能超过 4 MB。')
	}
	if (bytes.length > 0) {
		if (entry.chunks.length >= MAX_AVATAR_CHUNKS) {
			// 合并小分片避免数百万个微小 Buffer 对象滞留堆内存，同时限制总分片数。
			if (!final && entry.received < AVATAR_CHUNK_SIZE) {
				removeAvatarUpload(uploads, scopedKey)
				throw maidError('narwal/maid-invalid-input', '头像分片数量过多，请使用标准分片大小上传。')
			}
			entry.chunks = [Buffer.concat(entry.chunks, entry.received)]
		}
		entry.chunks.push(bytes)
		entry.received = nextLength
	}
	if (!final) {
		touchAvatarUpload(uploads, scopedKey, entry, now)
		return { ok: true, received: entry.received }
	}

	if (entry.received === 0) {
		removeAvatarUpload(uploads, scopedKey)
		throw maidError('narwal/maid-invalid-input', '头像内容不能为空。')
	}
	entry.finalizing = true
	if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
	const body = entry.chunks.length === 1 ? entry.chunks[0] : Buffer.concat(entry.chunks, entry.received)
	entry.chunks = []
	try {
		const result = await saveAvatarResult(companion, operation, body, mimeType)
		return { name: result.name, avatarVersion: result.version }
	} finally {
		removeAvatarUpload(uploads, scopedKey, entry)
	}
}

export async function invokeMaidCompanion(companion, method, args, options = {}) {
	const [name, parameter, returnsProfile] = MAID_COMPANION_METHODS.get(method)
	const operation = companion?.[name]
	if (typeof operation !== 'function') {
		if (typeof companion?.prepare === 'function') {
			throw maidError('narwal/maid-update-required', '请更新桌面 Narwal 后重试。')
		}
		throw maidError('narwal/maid-unavailable', '桌面 Narwal 暂不可用。')
	}
	if (parameter === 'text' && (typeof args.text !== 'string' || args.text.length > 4000 || (args.text && !args.text.trim()))) {
		throw maidError('narwal/maid-invalid-input', '性格内容应在 4000 字符以内。')
	}
	if (parameter === 'query' && args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 500)) {
		throw maidError('narwal/maid-invalid-input', '搜索内容应在 500 字符以内。')
	}
	if (parameter === 'avatar') {
		const { version, offset } = args
		if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)
			|| !Number.isSafeInteger(offset) || offset < 0 || offset % AVATAR_CHUNK_SIZE !== 0) {
			throw maidError('narwal/maid-invalid-input', '头像版本或读取位置无效。')
		}
		const image = operation.call(companion)
		if (image?.version !== version || offset >= image.body.length) return null
		const end = Math.min(offset + AVATAR_CHUNK_SIZE, image.body.length)
		return {
			mimeType: image.type,
			data: image.body.subarray(offset, end).toString('base64'),
			nextOffset: end === image.body.length ? null : end,
		}
	}
	if (parameter === 'avatarUpload') {
		return handleAvatarUploadChunk(companion, operation, args, options?.pairId)
	}
	if (method === 'setMaidAvatar' && args?.dataUrl === null) {
		if (typeof companion?.clearAvatar !== 'function') {
			throw maidError('narwal/maid-update-required', '请更新桌面 Narwal 后重试。')
		}
		const result = await companion.clearAvatar()
		return { name: result.name, avatarVersion: result.version }
	}
	const argument = parameter === 'memory'
		? { id: args?.id, topic: args?.topic, scope: args?.scope, fact: args?.fact }
		: parameter === 'task'
			? { id: args?.id, title: args?.title, status: args?.status, goal: args?.goal }
			: parameter === 'id'
				? args?.id
				: args?.[parameter]
	let result
	try {
		result = await operation.call(companion, argument)
	} catch (error) {
		if (!error?.code && (error?.name === 'InputError' || error?.constructor?.name === 'InputError')) {
			throw maidError('narwal/maid-invalid-input', error.message)
		}
		throw error
	}
	return returnsProfile ? { name: result.name, avatarVersion: result.version } : result
}
