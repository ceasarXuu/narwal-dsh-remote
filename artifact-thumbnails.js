/*
 * #15 D1: thumbnail scheduling, limits, in-flight de-duplication and the
 * process-local LRU. The platform engine only turns bytes into bytes; every
 * budget and private temp directory is enforced here so macOS and any future
 * backend share the same contract.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMacThumbnailEngine } from './artifact-thumbnails-macos.js'
import { detectImageMediaType, isImageMediaType, probeImageSize } from './image-file-types.js'

export const THUMBNAIL_MAX_EDGE = 640
export const THUMBNAIL_INPUT_BYTES = 32 * 1024 * 1024
export const THUMBNAIL_INPUT_PIXELS = 64 * 1024 * 1024
export const THUMBNAIL_OUTPUT_BYTES = 2 * 1024 * 1024
export const THUMBNAIL_CONCURRENCY = 2
export const THUMBNAIL_QUEUE = 8
export const THUMBNAIL_CACHE_BYTES = 32 * 1024 * 1024
export const THUMBNAIL_CACHE_ENTRIES = 256

const ROOT_PREFIX = 'narwal-thumbnails-'
const JOB_PREFIX = 'job-'
const CLEANUP_STALE_MS = 6 * 60 * 60 * 1000
const MAX_ENGINE_TIMEOUT_MS = 2 ** 31 - 1
const activeRoots = new Set()
const activeJobs = new Set()

export class ThumbnailUnavailable extends Error {
	constructor(reason, message = '缩略图暂时不可用。') {
		super(message)
		this.name = 'ThumbnailUnavailable'
		this.reason = reason
		this.code = `narwal/thumbnail-${reason}`
	}
}

export function isThumbnailUnavailable(error) {
	return error instanceof ThumbnailUnavailable
}

function unavailable(reason, message) {
	return new ThumbnailUnavailable(reason, message)
}

function isArtifactError(error) {
	return typeof error?.code === 'string' && error.code.startsWith('narwal/artifact-')
}

function aborted() {
	return unavailable('aborted', '缩略图请求已取消。')
}

function abortError(reason) {
	return reason === 'timeout' ? unavailable('timeout', '缩略图生成超时。') : aborted()
}
function subscriberReason(signal, deadline) {
	if (signal?.reason?.name === 'TimeoutError') return 'timeout'
	return Number.isSafeInteger(deadline) && Date.now() >= deadline ? 'timeout' : 'aborted'
}

function processAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid < 1) return false
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return error?.code === 'EPERM'
	}
}

export class ArtifactThumbnails {
	constructor({
		engine = createMacThumbnailEngine(),
		tempRoot,
		timeoutMs = 5000,
		maxEdge = THUMBNAIL_MAX_EDGE,
		maxInputBytes = THUMBNAIL_INPUT_BYTES,
		maxInputPixels = THUMBNAIL_INPUT_PIXELS,
		maxOutputBytes = THUMBNAIL_OUTPUT_BYTES,
		concurrency = THUMBNAIL_CONCURRENCY,
		queueLimit = THUMBNAIL_QUEUE,
		cacheBytes = THUMBNAIL_CACHE_BYTES,
		cacheEntries = THUMBNAIL_CACHE_ENTRIES,
		staleAfterMs = CLEANUP_STALE_MS,
		onCleanupError,
	} = {}) {
		this.engine = engine
		this.tempRoot = tempRoot
		this.timeoutMs = timeoutMs
		this.maxEdge = maxEdge
		this.maxInputBytes = maxInputBytes
		this.maxInputPixels = maxInputPixels
		this.maxOutputBytes = maxOutputBytes
		this.concurrency = Math.max(1, concurrency)
		this.queueLimit = Math.max(0, queueLimit)
		this.cacheBytes = Math.max(0, cacheBytes)
		this.cacheEntries = Math.max(0, cacheEntries)
		this.staleAfterMs = Math.max(0, staleAfterMs)
		this.onCleanupError = onCleanupError
		this.cache = new Map()
		this.cachedBytes = 0
		this.inflight = new Map()
		this.running = 0
		this.waiters = []
		this.rootPromise = undefined
		this.closed = false
		this.cleanupStats = { removed: 0, skipped: 0, failed: 0, errors: [] }
		this.cleanupPromise = this.cleanupStale().catch(error => this.recordCleanupFailure(error))
	}

	get available() {
		return !this.closed && this.engine?.available !== false && typeof this.engine?.transform === 'function'
	}

	get limits() {
		return {
			maxEdge: this.maxEdge,
			maxInputBytes: this.maxInputBytes,
			maxInputPixels: this.maxInputPixels,
			maxOutputBytes: this.maxOutputBytes,
			concurrency: this.concurrency,
			queueLimit: this.queueLimit,
			cacheBytes: this.cacheBytes,
			cacheEntries: this.cacheEntries,
		}
	}

	/**
	 * Acquire a slot. A granted waiter keeps the slot it was handed by
	 * `release()`, so the real conversion peak can never exceed `concurrency`.
	 */
	async acquire(signal) {
		if (signal?.aborted) throw isThumbnailUnavailable(signal.reason) ? signal.reason : aborted()
		if (this.closed) throw unavailable('closed', '缩略图服务已关闭。')
		if (this.running < this.concurrency) {
			this.running++
			return
		}
		if (this.waiters.length >= this.queueLimit) throw unavailable('busy', '缩略图请求过多，请稍后重试。')
		await new Promise((resolve, reject) => {
			const waiter = { resolve, reject, signal, cleanup: undefined }
			const onAbort = () => {
				const index = this.waiters.indexOf(waiter)
				if (index < 0) return
				this.waiters.splice(index, 1)
				waiter.cleanup()
				reject(isThumbnailUnavailable(signal.reason) ? signal.reason : aborted())
			}
			waiter.cleanup = () => signal?.removeEventListener('abort', onAbort)
			signal?.addEventListener('abort', onAbort, { once: true })
			this.waiters.push(waiter)
		})
	}

	/** Hand the occupied slot to the next live waiter atomically. */
	release() {
		while (this.waiters.length) {
			const waiter = this.waiters.shift()
			waiter.cleanup()
			if (waiter.signal?.aborted) {
				waiter.reject(isThumbnailUnavailable(waiter.signal.reason) ? waiter.signal.reason : aborted())
				continue
			}
			waiter.resolve()
			return
		}
		this.running--
	}

	cacheGet(key) {
		const entry = this.cache.get(key)
		if (!entry) return undefined
		this.cache.delete(key)
		this.cache.set(key, entry)
		return entry
	}

	cacheSet(key, entry) {
		if (!this.cacheEntries || entry.size > this.cacheBytes) return
		const previous = this.cache.get(key)
		if (previous) {
			this.cachedBytes -= previous.size
			this.cache.delete(key)
		}
		this.cache.set(key, entry)
		this.cachedBytes += entry.size
		while ((this.cache.size > this.cacheEntries || this.cachedBytes > this.cacheBytes) && this.cache.size) {
			const oldest = this.cache.keys().next().value
			const evicted = this.cache.get(oldest)
			this.cache.delete(oldest)
			this.cachedBytes -= evicted.size
		}
	}

	recordCleanupFailure(error, path) {
		this.cleanupStats.failed++
		this.cleanupStats.errors.push({
			path,
			code: typeof error?.code === 'string' ? error.code : undefined,
			message: String(error?.message ?? error),
		})
		try { this.onCleanupError?.(error, path) } catch { /* reporting must not break cleanup */ }
	}

	async removeStale(path) {
		try {
			await rm(path, { recursive: true, force: true })
			this.cleanupStats.removed++
		} catch (error) {
			this.recordCleanupFailure(error, path)
		}
	}

	async cleanupStale() {
		if (this.closed) return
		if (this.tempRoot) return this.cleanupJobs(this.tempRoot)
		return this.cleanupRoots()
	}

	async cleanupJobs(root) {
		let entries
		try { entries = await readdir(root, { withFileTypes: true }) }
		catch (error) {
			if (error?.code !== 'ENOENT') this.recordCleanupFailure(error, root)
			return
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || !entry.name.startsWith(JOB_PREFIX)) continue
			const path = join(root, entry.name)
			/* Every live manager pre-registers its job path before creating it. */
			if (activeJobs.has(path)) { this.cleanupStats.skipped++; continue }
			await this.removeStale(path)
		}
	}

	async cleanupRoots() {
		let entries
		try { entries = await readdir(tmpdir(), { withFileTypes: true }) }
		catch (error) { this.recordCleanupFailure(error, tmpdir()); return }
		for (const entry of entries) {
			if (!entry.isDirectory() || !entry.name.startsWith(ROOT_PREFIX)) continue
			const path = join(tmpdir(), entry.name)
			if (activeRoots.has(path)) { this.cleanupStats.skipped++; continue }
			const match = /^narwal-thumbnails-(\d+)-/.exec(entry.name)
			if (match && processAlive(Number(match[1]))) { this.cleanupStats.skipped++; continue }
			if (!match) {
				try {
					const info = await lstat(path)
					if (Date.now() - info.mtimeMs < this.staleAfterMs) { this.cleanupStats.skipped++; continue }
				} catch (error) {
					if (error?.code === 'ENOENT') continue
					this.recordCleanupFailure(error, path)
					continue
				}
			}
			await this.removeStale(path)
		}
	}

	async jobDirectory() {
		this.rootPromise ??= this.createRoot().catch((error) => {
			this.rootPromise = undefined
			throw error
		})
		const root = await this.rootPromise
		const directory = join(root, `${JOB_PREFIX}${randomUUID()}`)
		activeJobs.add(directory)
		try {
			await mkdir(directory, { mode: 0o700 })
			return directory
		} catch (error) {
			activeJobs.delete(directory)
			throw error
		}
	}

	async createRoot() {
		if (this.tempRoot) return this.tempRoot
		const root = await mkdtemp(join(tmpdir(), `${ROOT_PREFIX}${process.pid}-`))
		activeRoots.add(root)
		await chmod(root, 0o700)
		return root
	}

	/* `readSource(offset, length, sharedSignal)` gets the shared task's signal,
	 * never the first request's signal; authorization already ran before this. */
	async thumbnail(options = {}) {
		const { key, version, size, mediaType, signal, deadline } = options
		const read = options.readSource ?? options.read
		if (!this.available) throw unavailable('unsupported', '当前桌面没有可用的缩略图后端。')
		if (signal?.aborted) throw abortError(subscriberReason(signal, deadline))
		if (Number.isSafeInteger(deadline) && Date.now() >= deadline) throw abortError('timeout')
		if (typeof key !== 'string' || typeof version !== 'string' || !Number.isSafeInteger(size) || size < 0
			|| typeof read !== 'function') {
			throw unavailable('failed', '缩略图请求无效。')
		}
		if (size > this.maxInputBytes) throw unavailable('input-too-large', '图片超过缩略图输入上限。')
		if (!isImageMediaType(mediaType)) throw unavailable('not-image', '这个文件不是图片。')
		const cacheKey = `${key}\u0000${version}`
		const cached = this.cacheGet(cacheKey)
		if (cached) {
			if (signal?.aborted) throw abortError(subscriberReason(signal, deadline))
			if (Number.isSafeInteger(deadline) && Date.now() >= deadline) throw abortError('timeout')
			return cached
		}
		const now = Date.now()
		const effective = Number.isSafeInteger(deadline) ? deadline : now + Math.max(1, this.timeoutMs)
		if (signal?.aborted) throw abortError(subscriberReason(signal, deadline))
		if (now >= effective) throw abortError('timeout')
		let entry = this.inflight.get(cacheKey)
		if (entry?.controller.signal.aborted) { this.inflight.delete(cacheKey); entry = undefined }
		const isNew = !entry
		if (isNew) {
			entry = {
				controller: new AbortController(), subscribers: new Set(), read, size,
				deadline: 0, timer: undefined, reason: undefined, done: false, promise: undefined,
			}
			this.inflight.set(cacheKey, entry)
		}
		const pending = this.joinInflight(entry, { signal, deadline: effective, now })
		if (isNew) this.runInflight(cacheKey, entry)
		return pending
	}

	get(options) { return this.thumbnail(options) }

	runInflight(cacheKey, entry) {
		const generation = this.generate(cacheKey, entry)
		generation.catch(() => {})
		entry.promise = generation.finally(() => {
			entry.done = true
			clearTimeout(entry.timer)
			entry.timer = undefined
			if (this.inflight.get(cacheKey) === entry) this.inflight.delete(cacheKey)
		})
		entry.promise.then(
			value => { for (const s of [...entry.subscribers]) this.finishSubscriber(entry, s, () => s.resolve(value)) },
			error => { for (const s of [...entry.subscribers]) this.finishSubscriber(entry, s, () => s.reject(error)) },
		)
	}

	/* Leaving cancels only this subscriber; the shared task aborts after the last
	 * subscriber is gone, and its timer tracks the latest live deadline. */
	joinInflight(entry, { signal, deadline, now = Date.now() } = {}) {
		const effective = Number.isSafeInteger(deadline) ? deadline : now + Math.max(1, this.timeoutMs)
		if (signal?.aborted) return Promise.reject(abortError(subscriberReason(signal, deadline)))
		if (now >= effective) return Promise.reject(abortError('timeout'))
		return new Promise((resolve, reject) => {
			const subscriber = {
				signal, deadline: effective, resolve, reject,
				timer: undefined, onAbort: undefined, done: false,
			}
			entry.subscribers.add(subscriber)
			this.schedule(entry)
			subscriber.timer = setTimeout(() => this.cancelSubscriber(entry, subscriber, 'timeout'), Math.max(1, effective - now))
			subscriber.timer.unref?.()
			subscriber.onAbort = () => this.cancelSubscriber(entry, subscriber, subscriberReason(signal, deadline))
			signal?.addEventListener('abort', subscriber.onAbort, { once: true })
		})
	}
	schedule(entry) {
		if (entry.done || entry.controller.signal.aborted) return
		clearTimeout(entry.timer)
		entry.timer = undefined
		entry.deadline = 0
		for (const subscriber of entry.subscribers) entry.deadline = Math.max(entry.deadline, subscriber.deadline)
		if (!entry.deadline) return
		entry.timer = setTimeout(() => this.expire(entry), Math.max(1, entry.deadline - Date.now()))
		entry.timer.unref?.()
	}
	expire(entry) {
		if (entry.done || entry.controller.signal.aborted) return
		for (const subscriber of [...entry.subscribers]) this.cancelSubscriber(entry, subscriber, 'timeout')
	}
	detachSubscriber(entry, subscriber) {
		entry.subscribers.delete(subscriber)
		clearTimeout(subscriber.timer)
		subscriber.timer = undefined
		subscriber.signal?.removeEventListener('abort', subscriber.onAbort)
		if (entry.subscribers.size && !entry.done && !entry.controller.signal.aborted) this.schedule(entry)
	}
	finishSubscriber(entry, subscriber, settle) {
		if (subscriber.done) return
		subscriber.done = true
		this.detachSubscriber(entry, subscriber)
		settle()
	}
	cancelSubscriber(entry, subscriber, reason) {
		if (subscriber.done) return
		subscriber.done = true
		this.detachSubscriber(entry, subscriber)
		const error = abortError(reason)
		if (entry.done || entry.controller.signal.aborted || entry.subscribers.size) {
			subscriber.reject(error)
			return
		}
		this.abortShared(entry, reason)
		/* The last subscriber still waits for child kill + temp cleanup. */
		entry.promise.then(() => subscriber.reject(error), () => subscriber.reject(error))
	}
	abortShared(entry, reason) {
		if (entry.controller.signal.aborted) return
		entry.reason = reason
		entry.controller.abort(abortError(reason))
	}
	async generate(cacheKey, entry) {
		const { size, read, controller } = entry
		const signal = controller.signal
		let acquired = false
		try {
			await this.acquire(signal)
			acquired = true
			if (signal.aborted) throw abortError(entry.reason)
			let bytes
			try { bytes = Buffer.from(await read(0, size, signal)) }
			catch (error) {
				if (isArtifactError(error)) throw error
				if (signal.aborted) throw abortError(entry.reason)
				throw unavailable('failed', '无法读取缩略图源文件。')
			}
			if (signal.aborted) throw abortError(entry.reason)
			if (bytes.length !== size) throw unavailable('changed', '源文件已变化。')
			if (!detectImageMediaType(bytes)) throw unavailable('corrupt', '图片已损坏或无法识别。')
			const probe = probeImageSize(bytes)
			if (probe && (probe.width < 1 || probe.height < 1)) throw unavailable('corrupt', '图片尺寸无效。')
			if (probe && probe.width * probe.height > this.maxInputPixels) {
				throw unavailable('input-too-large', '图片像素数超过缩略图上限。')
			}
			const directory = await this.jobDirectory()
			try {
				const result = await this.engine.transform({
					bytes,
					tempDirectory: directory,
					maxEdge: this.maxEdge,
					maxPixels: this.maxInputPixels,
					/* Deadlines are enforced by the shared timer so a later
					 * subscriber can extend a conversion already in flight. */
					timeout: MAX_ENGINE_TIMEOUT_MS,
					signal,
				})
				if (signal.aborted) throw abortError(entry.reason)
				const output = Buffer.from(result?.bytes ?? [])
				if (!output.length) throw unavailable('failed', '缩略图输出为空。')
				if (output.length > this.maxOutputBytes) throw unavailable('output-too-large', '缩略图超过输出上限。')
				const value = Object.freeze({
					bytes: output,
					size: output.length,
					mimeType: result.mimeType,
					width: result.width,
					height: result.height,
					variantVersion: createHash('sha256').update(output).digest('hex'),
				})
				this.cacheSet(cacheKey, value)
				return value
			} finally {
				activeJobs.delete(directory)
				await rm(directory, { recursive: true, force: true })
					.catch(error => this.recordCleanupFailure(error, directory))
			}
		} catch (error) {
			if (signal.aborted) throw isThumbnailUnavailable(signal.reason) ? signal.reason : error
			if (isArtifactError(error) || isThumbnailUnavailable(error)) throw error
			if (typeof error?.reason === 'string') throw unavailable(error.reason, error.message)
			throw unavailable('failed', '缩略图生成失败。')
		} finally {
			if (acquired) this.release()
		}
	}

	async close() {
		if (this.closed) return
		this.closed = true
		for (const waiter of this.waiters.splice(0)) {
			waiter.cleanup()
			waiter.reject(unavailable('closed', '缩略图服务已关闭。'))
		}
		await Promise.allSettled([...this.inflight.values()].map(entry => entry.promise))
		await this.cleanupPromise
		const root = await this.rootPromise?.catch(() => undefined)
		if (root && !this.tempRoot) {
			activeRoots.delete(root)
			await rm(root, { recursive: true, force: true })
				.catch(error => this.recordCleanupFailure(error, root))
		}
		this.cache.clear()
		this.cachedBytes = 0
	}
}

export function createArtifactThumbnails(options) {
	return new ArtifactThumbnails(options)
}
