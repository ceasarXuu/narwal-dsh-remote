import { isMethodNotFoundError } from './dsh-compat.js'

export const READ_ALOUD_METHODS = new Set([
	'getReadAloudStatus',
	'getReadAloudPlan',
	'configureReadAloud',
])
export const READ_ALOUD_STREAM_METHOD = 'synthesizeReadAloud'

export const DEFAULT_SAMPLE_RATE = 24_000
export const DEFAULT_CHANNELS = 1
export const DEFAULT_BIT_DEPTH = 16
export const MAX_ID_LENGTH = 512
export const MAX_VOICE_LENGTH = 64
export const MAX_SEGMENT_CHARS = 5_000
export const MAX_SEGMENT_COUNT = 512
export const MAX_SEGMENT_PCM_BYTES = 16 * 1024 * 1024
export const MAX_STREAM_CHUNK_BYTES = 192 * 1024
export const MAX_UNARY_WAV_BYTES = 1_200_000
export const READ_ALOUD_STATUS_TIMEOUT_MS = 5_000
export const MIN_SAMPLE_RATE = 8_000
export const MAX_SAMPLE_RATE = 96_000

const KNOWN_DSH_READ_ALOUD_CODES = new Set([
	'readAloud/message-not-found',
	'readAloud/stale-plan',
	'readAloud/synthesis-failed',
])

const VALID_STATES = new Set(['ready', 'sign-in-required', 'unavailable'])
const VOICE_RE = /^[a-zA-Z0-9._-]+$/

function makeError(code, message, details = {}) {
	return Object.assign(new Error(message), { code, details })
}

function safeService(ctx, key) {
	if (!ctx) return undefined
	if (typeof ctx.get === 'function') {
		try {
			return ctx.get(key)
		} catch {
			return undefined
		}
	}
	try {
		return ctx[key]
	} catch {
		return undefined
	}
}

function hasGatewayMethod(gateway, names) {
	if (!gateway || typeof gateway.invoke !== 'function') return false
	if (typeof gateway.hasMethod === 'function') return names.some(name => Boolean(gateway.hasMethod(name)))
	if (gateway.methods instanceof Set) return names.some(name => gateway.methods.has(name))
	if (Array.isArray(gateway.methods)) return names.some(name => gateway.methods.includes(name))
	return false
}

/**
 * 探测宿主是否已启用可选插件 `@deepseek-ai/dsh-read-aloud-bundle`。
 * 不会因插件默认关闭而抛出，也不强依赖写死版本号。
 */
export function supportsReadAloud(ctx) {
	const gateway = safeService(ctx, 'typertGateway')
	if (hasGatewayMethod(gateway, ['readAloud/plan', 'readAloud/synthesize', 'readAloud/follow'])) {
		return true
	}
	return Boolean(safeService(ctx, 'textToSpeech') && safeService(ctx, 'readAloud'))
}

function sanitizeSampleRate(value) {
	if (typeof value === 'number' && Number.isInteger(value) && value >= MIN_SAMPLE_RATE && value <= MAX_SAMPLE_RATE) {
		return value
	}
	return DEFAULT_SAMPLE_RATE
}

/** 生成 44 字节 RIFF/WAVE PCM-S16LE 标准头。 */
export function encodeWavHeader(
	pcmByteLength,
	sampleRate = DEFAULT_SAMPLE_RATE,
	channels = DEFAULT_CHANNELS,
	bitDepth = DEFAULT_BIT_DEPTH,
) {
	const safeLength = Number.isSafeInteger(pcmByteLength) && pcmByteLength >= 0 ? pcmByteLength : 0
	const safeRate = sanitizeSampleRate(sampleRate)
	const safeChannels = Number.isInteger(channels) && channels >= 1 && channels <= 2 ? channels : DEFAULT_CHANNELS
	const safeDepth = bitDepth === 16 ? 16 : DEFAULT_BIT_DEPTH
	const blockAlign = safeChannels * (safeDepth / 8)
	const byteRate = safeRate * blockAlign
	const header = Buffer.alloc(44)
	header.write('RIFF', 0, 'ascii')
	header.writeUInt32LE(Math.min(0xffffffff, 36 + safeLength), 4)
	header.write('WAVE', 8, 'ascii')
	header.write('fmt ', 12, 'ascii')
	header.writeUInt32LE(16, 16) // PCM fmt chunk size
	header.writeUInt16LE(1, 20) // Linear PCM format
	header.writeUInt16LE(safeChannels, 22)
	header.writeUInt32LE(safeRate, 24)
	header.writeUInt32LE(byteRate, 28)
	header.writeUInt16LE(blockAlign, 32)
	header.writeUInt16LE(safeDepth, 34)
	header.write('data', 36, 'ascii')
	header.writeUInt32LE(Math.min(0xffffffff, safeLength), 40)
	return header
}

/** 将裸 headerless PCM-S16LE 单声道数据封装为合法 WAV Buffer（自动截齐至 2 字节采样边界）。 */
export function encodePcm16LeToWav(
	pcmBuffer,
	sampleRate = DEFAULT_SAMPLE_RATE,
	channels = DEFAULT_CHANNELS,
) {
	const raw = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer ?? [])
	const frameBytes = (channels === 2 ? 2 : 1) * 2
	const alignedLength = raw.length - (raw.length % frameBytes)
	const payload = alignedLength === raw.length ? raw : raw.subarray(0, alignedLength)
	const header = encodeWavHeader(payload.length, sampleRate, channels, DEFAULT_BIT_DEPTH)
	return Buffer.concat([header, payload])
}

export function pcmDurationMs(pcmByteLength, sampleRate = DEFAULT_SAMPLE_RATE, channels = DEFAULT_CHANNELS) {
	const safeRate = sanitizeSampleRate(sampleRate)
	const bytesPerSecond = safeRate * (channels === 2 ? 2 : 1) * 2
	if (bytesPerSecond <= 0 || !Number.isFinite(pcmByteLength) || pcmByteLength <= 0) return 0
	return Math.round((pcmByteLength / bytesPerSecond) * 1000)
}

function requireNonEmptyString(value, field, maxLen = MAX_ID_LENGTH) {
	if (typeof value !== 'string') {
		throw makeError('narwal/read-aloud-invalid-args', `${field} must be a non-empty string`, { field })
	}
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > maxLen) {
		throw makeError('narwal/read-aloud-invalid-args', `${field} is invalid or too long`, { field })
	}
	return trimmed
}

function requireVoice(value) {
	const voice = requireNonEmptyString(value, 'voice', MAX_VOICE_LENGTH)
	if (!VOICE_RE.test(voice)) {
		throw makeError('narwal/read-aloud-invalid-args', 'voice contains invalid characters', { field: 'voice' })
	}
	return voice
}

export function validatePlanArgs(args) {
	const sessionId = requireNonEmptyString(args?.sessionId, 'sessionId')
	const messageId = requireNonEmptyString(args?.messageId, 'messageId')
	return { sessionId, messageId }
}

export function validateConfigureArgs(args) {
	return { voice: requireVoice(args?.voice) }
}

export function validateSynthesizeArgs(args) {
	const sessionId = requireNonEmptyString(args?.sessionId, 'sessionId')
	const messageId = requireNonEmptyString(args?.messageId, 'messageId')
	const voice = requireVoice(args?.voice)
	const seq = args?.seq
	const start = args?.start
	const end = args?.end
	if (!Number.isSafeInteger(seq) || seq < 0) {
		throw makeError('narwal/read-aloud-invalid-args', 'seq must be a non-negative integer', { field: 'seq' })
	}
	if (!Number.isSafeInteger(start) || start < 0) {
		throw makeError('narwal/read-aloud-invalid-args', 'start must be a non-negative integer', { field: 'start' })
	}
	if (!Number.isSafeInteger(end) || end <= start) {
		throw makeError('narwal/read-aloud-invalid-args', 'end must be an integer greater than start', { field: 'end' })
	}
	if (end - start > MAX_SEGMENT_CHARS) {
		throw makeError('narwal/read-aloud-invalid-args', 'segment exceeds maximum character length', { field: 'end', maxChars: MAX_SEGMENT_CHARS })
	}
	const sampleRate = args?.sampleRate !== undefined ? sanitizeSampleRate(args.sampleRate) : DEFAULT_SAMPLE_RATE
	return { sessionId, messageId, seq, voice, start, end, sampleRate }
}

export function normalizeReadAloudStatus(raw) {
	const rawState = typeof raw?.state === 'string' && VALID_STATES.has(raw.state) ? raw.state : 'unavailable'
	if (rawState !== 'ready' && !raw?.synthesis) {
		return { state: rawState }
	}
	const rawSynth = raw?.synthesis
	if (!rawSynth || typeof rawSynth !== 'object') {
		return { state: rawState === 'ready' ? 'unavailable' : rawState }
	}
	const voices = Array.isArray(rawSynth.voices)
		? rawSynth.voices.filter(v => typeof v === 'string' && v.trim() && v.length <= MAX_VOICE_LENGTH && VOICE_RE.test(v))
		: []
	const voice = typeof rawSynth.voice === 'string' && voices.includes(rawSynth.voice)
		? rawSynth.voice
		: (voices[0] ?? '')
	const sampleRate = sanitizeSampleRate(rawSynth.sampleRate)
	if (!voice || voices.length === 0) {
		return { state: rawState === 'ready' ? 'unavailable' : rawState }
	}
	return {
		state: rawState,
		synthesis: { voices, voice, sampleRate },
	}
}

export function normalizeReadingPlan(raw) {
	if (!raw || typeof raw !== 'object') {
		throw makeError('narwal/read-aloud-invalid-response', 'ReadingPlan response is missing')
	}
	const seq = raw.seq
	if (!Number.isSafeInteger(seq) || seq < 0) {
		throw makeError('narwal/read-aloud-invalid-response', 'ReadingPlan seq is invalid')
	}
	const rawSegments = Array.isArray(raw.segments) ? raw.segments : []
	if (rawSegments.length > MAX_SEGMENT_COUNT) {
		throw makeError('narwal/read-aloud-invalid-response', 'ReadingPlan has too many segments')
	}
	const segments = []
	for (const seg of rawSegments) {
		if (!seg || !Number.isSafeInteger(seg.start) || !Number.isSafeInteger(seg.end) || seg.start < 0 || seg.end <= seg.start) {
			throw makeError('narwal/read-aloud-invalid-response', 'ReadingPlan contains invalid segment bounds')
		}
		segments.push({ start: seg.start, end: seg.end })
	}
	const dispatchBelowMs = typeof raw.dispatchBelowMs === 'number' && Number.isFinite(raw.dispatchBelowMs) && raw.dispatchBelowMs > 0
		? Math.round(raw.dispatchBelowMs)
		: 15_000
	const sampleRate = sanitizeSampleRate(raw.sampleRate)
	const voice = typeof raw.voice === 'string' && raw.voice.trim() && raw.voice.length <= MAX_VOICE_LENGTH
		? raw.voice.trim()
		: ''
	return { seq, segments, dispatchBelowMs, sampleRate, voice }
}

/** 保留 DSH 标准错误码；缺失可选插件的方法错误映射为 `narwal/read-aloud-unavailable`。 */
export function mapReadAloudError(error) {
	const code = typeof error?.code === 'string' ? error.code : ''
	if (code.startsWith('narwal/read-aloud-') || KNOWN_DSH_READ_ALOUD_CODES.has(code)) {
		return {
			code,
			message: typeof error?.message === 'string' && error.message ? error.message : code,
			details: error?.details && typeof error.details === 'object' ? error.details : {},
		}
	}
	if (isMethodNotFoundError(error)) {
		return {
			code: 'narwal/read-aloud-unavailable',
			message: '当前桌面端未启用语音朗读插件（@deepseek-ai/dsh-read-aloud-bundle）。',
			details: { reason: 'not-installed' },
		}
	}
	return {
		code: 'narwal/read-aloud-failed',
		message: typeof error?.message === 'string' && error.message ? error.message : '语音朗读请求失败。',
		details: error?.details && typeof error.details === 'object' ? error.details : {},
	}
}

function disposeHandle(handle, iterator) {
	try { handle?.dispose?.() } catch { /* ignore */ }
	try {
		const res = iterator?.return?.()
		if (res && typeof res.catch === 'function') res.catch(() => {})
	} catch { /* ignore */ }
}

async function readFirstStreamSnapshot(bridge, device, ns, method, args, timeoutMs = READ_ALOUD_STATUS_TIMEOUT_MS) {
	if (typeof bridge?.deps?.stream !== 'function') {
		throw makeError('narwal/read-aloud-unavailable', 'stream() bridge not wired', { reason: 'not-wired' })
	}
	const handle = await bridge.deps.stream({ namespace: ns, method, args, peer: device.peer })
	const iterator = handle?.[Symbol.asyncIterator]?.()
	if (!iterator) {
		disposeHandle(handle, null)
		throw makeError('narwal/read-aloud-invalid-response', `${ns}/${method} returned no async iterator`)
	}
	let timer
	try {
		const result = await Promise.race([
			iterator.next(),
			new Promise((_, reject) => {
				timer = setTimeout(() => {
					reject(makeError('narwal/read-aloud-timeout', `${ns}/${method} timed out`))
				}, timeoutMs)
				if (typeof timer.unref === 'function') timer.unref()
			}),
		])
		if (result?.done) return null
		return result?.value ?? null
	} finally {
		if (timer) clearTimeout(timer)
		disposeHandle(handle, iterator)
	}
}

/** 处理 unary 朗读控制方法：`getReadAloudStatus` / `getReadAloudPlan` / `configureReadAloud`。 */
export async function invokeReadAloud(bridge, device, method, args = {}, opts = {}) {
	if (method === 'getReadAloudStatus') {
		try {
			const timeoutMs = typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
				? opts.timeoutMs
				: READ_ALOUD_STATUS_TIMEOUT_MS
			const snapshot = await readFirstStreamSnapshot(bridge, device, 'readAloud', 'follow', {}, timeoutMs)
			if (!snapshot) return { state: 'unavailable', reason: 'no-status' }
			return normalizeReadAloudStatus(snapshot)
		} catch (error) {
			if (isMethodNotFoundError(error)) {
				return { state: 'unavailable', reason: 'not-installed' }
			}
			const mapped = mapReadAloudError(error)
			throw makeError(mapped.code, mapped.message, mapped.details)
		}
	}
	if (method === 'getReadAloudPlan') {
		const target = validatePlanArgs(args)
		try {
			const raw = await bridge.deps.invoke({
				namespace: 'readAloud',
				method: 'plan',
				args: { target },
				peer: device.peer,
			})
			return normalizeReadingPlan(raw)
		} catch (error) {
			const mapped = mapReadAloudError(error)
			throw makeError(mapped.code, mapped.message, mapped.details)
		}
	}
	if (method === 'configureReadAloud') {
		const selection = validateConfigureArgs(args)
		try {
			await bridge.deps.invoke({
				namespace: 'readAloud',
				method: 'configure',
				args: { selection },
				peer: device.peer,
			})
			return { ok: true, voice: selection.voice }
		} catch (error) {
			const mapped = mapReadAloudError(error)
			throw makeError(mapped.code, mapped.message, mapped.details)
		}
	}
	throw makeError('narwal/read-aloud-invalid-args', `Unsupported read-aloud method: ${method}`)
}

function decodePcmChunkBase64(frame) {
	if (!frame || typeof frame.pcm !== 'string' || !frame.pcm.length) return Buffer.alloc(0)
	return Buffer.from(frame.pcm, 'base64')
}

/**
 * 打开单段按需语音合成流：
 * - 代理 DSH `readAloud/synthesize` (`request: { sessionId, messageId, seq, voice, start, end }`)
 * - 首帧下发 44 字节 RIFF/WAVE 头模板（`wav-start`）
 * - 后续帧按 <= MAX_STREAM_CHUNK_BYTES（192 KB，base64 ~256 KB，远低于 2 MB 帧上限）下发 2 字节对齐的 PCM-S16LE 数据块
 * - 末帧下发 `done`（含总字节数与毫秒时长）
 * - 一旦手机取消订阅或调用 `dispose()`，立即终止上游 DSH 合成流，避免浪费配额与流量
 */
export async function openReadAloudStream(bridge, device, args = {}, opts = {}) {
	const validated = validateSynthesizeArgs(args)
	const { sessionId, messageId, seq, voice, start, end, sampleRate } = validated
	const isCancelled = () => Boolean(opts?.isCancelled?.())
	const maxPcmBytes = typeof opts?.maxPcmBytes === 'number' && opts.maxPcmBytes > 0
		? opts.maxPcmBytes
		: MAX_SEGMENT_PCM_BYTES
	const maxChunkBytes = typeof opts?.maxChunkBytes === 'number' && opts.maxChunkBytes >= 2
		? opts.maxChunkBytes - (opts.maxChunkBytes % 2)
		: MAX_STREAM_CHUNK_BYTES

	if (isCancelled()) {
		throw makeError('narwal/read-aloud-cancelled', 'Read-aloud synthesis cancelled before start')
	}
	if (typeof bridge?.deps?.stream !== 'function') {
		throw makeError('narwal/read-aloud-unavailable', 'stream() bridge not wired', { reason: 'not-wired' })
	}

	let upstreamHandle
	try {
		upstreamHandle = await bridge.deps.stream({
			namespace: 'readAloud',
			method: 'synthesize',
			args: { request: { sessionId, messageId, seq, voice, start, end } },
			peer: device.peer,
		})
	} catch (error) {
		const mapped = mapReadAloudError(error)
		throw makeError(mapped.code, mapped.message, mapped.details)
	}

	const upstreamIterator = upstreamHandle?.[Symbol.asyncIterator]?.()
	if (!upstreamIterator) {
		disposeHandle(upstreamHandle, null)
		throw makeError('narwal/read-aloud-invalid-response', 'readAloud/synthesize returned no async iterator')
	}

	let disposed = false
	const dispose = () => {
		if (disposed) return
		disposed = true
		disposeHandle(upstreamHandle, upstreamIterator)
	}

	async function* generate() {
		let chunkSeq = 0
		let totalPcmBytes = 0
		let pendingByte = null
		try {
			yield {
				type: 'wav-start',
				format: 'wav',
				mimeType: 'audio/wav',
				sampleRate,
				channels: DEFAULT_CHANNELS,
				bitDepth: DEFAULT_BIT_DEPTH,
				headerBase64: encodeWavHeader(0, sampleRate, DEFAULT_CHANNELS, DEFAULT_BIT_DEPTH).toString('base64'),
			}
			while (!disposed && !isCancelled()) {
				const step = await upstreamIterator.next()
				if (disposed || isCancelled()) return
				if (step?.done) break
				let pcm = decodePcmChunkBase64(step?.value)
				if (pcm.length === 0) continue
				if (pendingByte !== null) {
					pcm = Buffer.concat([Buffer.from([pendingByte]), pcm])
					pendingByte = null
				}
				if (pcm.length % 2 !== 0) {
					pendingByte = pcm[pcm.length - 1]
					pcm = pcm.subarray(0, pcm.length - 1)
				}
				if (pcm.length === 0) continue
				if (totalPcmBytes + pcm.length > maxPcmBytes) {
					throw makeError('readAloud/synthesis-failed', 'Synthesized audio segment exceeded maximum allowed size', {
						reason: 'segment-too-large',
						code: 'segment-too-large',
						maxPcmBytes,
					})
				}
				for (let offset = 0; offset < pcm.length; offset += maxChunkBytes) {
					if (disposed || isCancelled()) return
					const slice = pcm.subarray(offset, Math.min(offset + maxChunkBytes, pcm.length))
					totalPcmBytes += slice.length
					if (typeof opts?.onBytes === 'function') {
						await opts.onBytes(slice.length)
					}
					yield {
						type: 'audio',
						seq: chunkSeq++,
						bytes: slice.length,
						pcmBase64: slice.toString('base64'),
					}
				}
			}
			if (disposed || isCancelled()) return
			yield {
				type: 'done',
				totalPcmBytes,
				wavBytes: 44 + totalPcmBytes,
				durationMs: pcmDurationMs(totalPcmBytes, sampleRate, DEFAULT_CHANNELS),
				sampleRate,
				channels: DEFAULT_CHANNELS,
				bitDepth: DEFAULT_BIT_DEPTH,
			}
		} catch (error) {
			const mapped = mapReadAloudError(error)
			throw makeError(mapped.code, mapped.message, mapped.details)
		} finally {
			dispose()
		}
	}

	const iterator = generate()
	return {
		[Symbol.asyncIterator]() { return iterator },
		next: (...nextArgs) => iterator.next(...nextArgs),
		return: (...returnArgs) => { dispose(); return iterator.return(...returnArgs) },
		throw: (...throwArgs) => { dispose(); return iterator.throw(...throwArgs) },
		dispose,
	}
}

/**
 * Unary 辅助：合成单段并返回完整的合法 WAV Buffer（受 MAX_UNARY_WAV_BYTES 限制以保护 2 MB 加密帧上限）。
 */
export async function synthesizeReadAloudSegmentWav(bridge, device, args = {}, opts = {}) {
	const maxWavBytes = typeof opts?.maxWavBytes === 'number' && opts.maxWavBytes > 44
		? opts.maxWavBytes
		: MAX_UNARY_WAV_BYTES
	const maxPcmBytes = maxWavBytes - 44
	const stream = await openReadAloudStream(bridge, device, args, { ...opts, maxPcmBytes })
	const parts = []
	let sampleRate = sanitizeSampleRate(args?.sampleRate)
	try {
		for await (const frame of stream) {
			if (frame.type === 'wav-start') {
				sampleRate = sanitizeSampleRate(frame.sampleRate)
			} else if (frame.type === 'audio' && frame.pcmBase64) {
				parts.push(Buffer.from(frame.pcmBase64, 'base64'))
			}
		}
	} finally {
		stream.dispose()
	}
	const wavBuffer = encodePcm16LeToWav(Buffer.concat(parts), sampleRate, DEFAULT_CHANNELS)
	const pcmBytes = wavBuffer.length - 44
	return {
		format: 'wav',
		mimeType: 'audio/wav',
		sampleRate,
		channels: DEFAULT_CHANNELS,
		bitDepth: DEFAULT_BIT_DEPTH,
		durationMs: pcmDurationMs(pcmBytes, sampleRate, DEFAULT_CHANNELS),
		bytes: wavBuffer.length,
		wavBuffer,
		audioBase64: wavBuffer.toString('base64'),
	}
}
