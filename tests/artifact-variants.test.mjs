// #15 D1: hello capabilities, backward-compatible original downloads, thumbnail
// metadata/range reads for both reference kinds, authorization, change detection,
// unavailable states, de-duplication, LRU and scheduler budgets.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	ArtifactThumbnails,
	THUMBNAIL_CACHE_BYTES,
	THUMBNAIL_CACHE_ENTRIES,
	THUMBNAIL_CONCURRENCY,
	THUMBNAIL_INPUT_BYTES,
	THUMBNAIL_INPUT_PIXELS,
	THUMBNAIL_MAX_EDGE,
	THUMBNAIL_OUTPUT_BYTES,
	THUMBNAIL_QUEUE,
} from '../artifact-thumbnails.js'
import { createArtifactDownloads, invokeArtifactDownload } from '../artifact-downloads.js'
import { png } from './helpers/image-fixtures.mjs'
import { helloCapabilities } from '../impl.js'
import { MIN_DSH_VERSION } from '../dsh-compat.js'

const SHA = bytes => createHash('sha256').update(bytes).digest('hex')
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

async function temporary(t, prefix = 'narwal-variants-') {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}
function fakeEngine(transform) {
	return { available: true, reason: undefined, transform }
}
function imageEngine(bytes, mimeType = 'image/png', width = 640, height = 480) {
	return fakeEngine(async () => ({ bytes: Buffer.from(bytes), mimeType, width, height }))
}
function imageService(options = {}) {
	return new ArtifactThumbnails({ engine: imageEngine(options.bytes ?? png({ width: 8, height: 4 })) })
}
async function workspaceFixture(t, files = {}) {
	const dir = await temporary(t)
	const statOf = async (path) => {
		const info = await stat(path, { bigint: true })
		return { type: 'file', size: Number(info.size), version: `${info.mtimeNs}:${info.ctimeNs}` }
	}
	const fs = {
		lstat: async () => ({ type: 'file' }),
		stat: async target => statOf(target.path),
		contains: (root, target) => target.path.startsWith(root.path),
		processPath: value => value.path,
		processPathFromHostPath: value => value,
		async resolve(input, options) {
			if (options?.cwd) return { path: join(options.cwd, input), targetKey: join(options.cwd, input) }
			return { path: input, targetKey: input }
		},
	}
	for (const [name, bytes] of Object.entries(files)) await writeFile(join(dir, name), bytes)
	const ctx = {
		get(key) {
			if (key === 'fs') return fs
			if (key === 'sessions') return { get: () => ({ header: { cwd: dir } }) }
			if (key === 'sessionQuery') return { observeSession: async () => ({ events: [], [Symbol.dispose]() {} }) }
		},
	}
	return { dir, ctx, path: relative => join(dir, relative) }
}
async function attachmentFixture(t, { bytes, mediaType = 'image/png', name = 'photo.png', blockType = 'image' }) {
	const dir = await temporary(t)
	const file = join(dir, 'stored-image')
	await writeFile(file, bytes)
	const attachmentId = `sha256:${SHA(bytes)}`
	const block = { type: blockType, attachment: { attachmentId, mediaType, bytes: bytes.length, name } }
	const ctx = {
		get(key) {
			if (key === 'fs') return { lstat: async () => ({ type: 'file' }) }
			if (key === 'sessionQuery') {
				return {
					observeSession: async () => ({
						events: [{ type: 'user/message', data: { content: [block] } }],
						[Symbol.dispose]() {},
					}),
				}
			}
			if (key === 'attachments') return { imageHostPath: () => file, fileHostPath: () => file }
		},
	}
	return { ctx, ref: { kind: 'attachment', attachmentId }, block }
}
function collectBase64(chunks) {
	return Buffer.concat(chunks.map(chunk => Buffer.from(chunk.data, 'base64')))
}
test('hello advertises variants and fidelity uploads only when their backends exist', () => {
	const dshMeta = {
		minDshVersion: MIN_DSH_VERSION,
		dshCapabilities: {
			remoteTerminal: false,
			modelCatalog: false,
			maid: false,
			workspaceCreate: false,
			userQuestions: false,
			readAloud: false,
			sideChat: false,
			codeReview: false,
			pluginManager: false,
			pluginMarket: false,
			pluginRegistryProbe: false,
			settings: false,
			timeline: false,
			sessionAutoResume: false,
			sessionReadState: false,
			workspaceMultiDir: false,
			cuaAccess: false,
		},
	}
	const bridge = uploads => ({
		ctx: {},
		artifacts: { supports: () => true, imageVariants: true },
		attachmentUploads: { available: uploads },
	})
	assert.deepEqual(helloCapabilities(bridge(true), 'secure'), {
		artifactDownloads: true,
		imageVariants: 1,
		resumableUploads: true,
		binaryUploads: true,
		originalImageUploads: 1,
		...dshMeta,
	})
	assert.deepEqual(helloCapabilities(bridge(false), 'secure'), { artifactDownloads: true, imageVariants: 1, ...dshMeta })
	assert.deepEqual(helloCapabilities(bridge(true), undefined), { artifactDownloads: false, ...dshMeta })
	const noBackend = { ...bridge(true), artifacts: { supports: () => true, imageVariants: false } }
	assert.deepEqual(helloCapabilities(noBackend, 'secure'), {
		artifactDownloads: true,
		resumableUploads: true,
		binaryUploads: true,
		originalImageUploads: 1,
		...dshMeta,
	})
})
test('variant omitted keeps the original metadata and byte-for-byte SHA-256 semantics', async t => {
	const bytes = png({ width: 32, height: 18 })
	const fixture = await workspaceFixture(t, { 'shot.png': bytes })
	const downloads = createArtifactDownloads({ thumbnails: imageService() })
	t.after(() => downloads.close())
	const args = { sessionId: 's1', ref: { kind: 'path', path: 'shot.png' } }
	const meta = await downloads.invoke(fixture.ctx, 'getArtifact', args)
	assert.deepEqual(meta, {
		name: 'shot.png', mimeType: 'image/png', size: bytes.length,
		version: meta.version, rangeReads: true,
	})
	assert.equal(meta.version.length, 43)
	const chunks = []
	for (let offset = 0; offset < bytes.length; offset += 7) {
		chunks.push(await downloads.invoke(fixture.ctx, 'readArtifact',
			{ ...args, version: meta.version, offset, length: Math.min(7, bytes.length - offset) }))
	}
	const received = collectBase64(chunks)
	assert.equal(SHA(received), SHA(bytes))
	const binary = await downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...args, version: meta.version, offset: 0, length: 5, encoding: 'binary' })
	assert.ok(Buffer.isBuffer(binary.data))
	assert.deepEqual(binary.data, bytes.subarray(0, 5))
})
test('workspace thumbnails expose source version and can be range-read as base64 and binary', async t => {
	const bytes = png({ width: 120, height: 80 })
	const thumbBytes = Buffer.alloc(300_000, 0x5a)
	const fixture = await workspaceFixture(t, { 'large.png': bytes })
	const downloads = createArtifactDownloads({ thumbnails: imageService({ bytes: thumbBytes }) })
	t.after(() => downloads.close())
	const args = { sessionId: 's1', ref: { kind: 'path', path: 'large.png' }, variant: 'thumbnail' }
	const meta = await downloads.invoke(fixture.ctx, 'getArtifact', args)
	assert.equal(meta.downloadable, true)
	assert.equal(meta.variant, 'thumbnail')
	assert.equal(meta.maxEdge, 640)
	assert.equal(meta.originalSize, bytes.length)
	assert.equal(meta.originalDownloadable, true)
	assert.equal(meta.version.length, 43)
	assert.equal(meta.variantVersion, SHA(thumbBytes))
	const first = await downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...args, version: meta.version, variantVersion: meta.variantVersion, offset: 0, length: 262_144 })
	const second = await downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...args, version: meta.version, variantVersion: meta.variantVersion, offset: 262_144, length: 262_144 })
	assert.equal(SHA(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(second.data, 'base64')])), SHA(thumbBytes))
	const binary = await downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...args, version: meta.version, variantVersion: meta.variantVersion, offset: 4, length: 9, encoding: 'binary' })
	assert.deepEqual(binary.data, thumbBytes.subarray(4, 13))
})
test('session attachment thumbnails reuse the referenced attachment verification', async t => {
	const bytes = png({ width: 10, height: 10 })
	const fixture = await attachmentFixture(t, { bytes })
	const thumbBytes = png({ width: 6, height: 6 })
	const downloads = createArtifactDownloads({ thumbnails: imageService({ bytes: thumbBytes }) })
	t.after(() => downloads.close())
	const args = { sessionId: 's1', ref: fixture.ref, variant: 'thumbnail' }
	const meta = await downloads.invoke(fixture.ctx, 'getArtifact', args)
	assert.equal(meta.downloadable, true)
	assert.equal(meta.originalSize, bytes.length)
	const read = await downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...args, version: meta.version, variantVersion: meta.variantVersion, offset: 0, length: 100 })
	assert.equal(SHA(Buffer.from(read.data, 'base64')), SHA(thumbBytes))
})
test('authorization runs before thumbnails, and invalid refs never reach the engine', async t => {
	const fixture = await workspaceFixture(t, { 'photo.png': png({ width: 4, height: 4 }) })
	let calls = 0
	const downloads = createArtifactDownloads({
		thumbnails: imageService({ bytes: png({ width: 2, height: 2 }) }),
	})
	t.after(() => downloads.close())
	const service = downloads.thumbnails
	service.engine.transform = async () => {
		calls++
		return { bytes: png({ width: 2, height: 2 }), mimeType: 'image/png', width: 2, height: 2 }
	}
	await assert.rejects(downloads.invoke(fixture.ctx, 'getArtifact',
		{ sessionId: 'bad/session', ref: { kind: 'path', path: 'photo.png' }, variant: 'thumbnail' }), { code: 'narwal/artifact-bad-request' })
	await assert.rejects(downloads.invoke(fixture.ctx, 'getArtifact',
		{ sessionId: 's1', ref: { kind: 'path', path: '../secret.png' }, variant: 'thumbnail' }), { code: 'narwal/artifact-unavailable' })
	const missing = `sha256:${'0'.repeat(64)}`
	await assert.rejects(downloads.invoke(fixture.ctx, 'getArtifact',
		{ sessionId: 's1', ref: { kind: 'attachment', attachmentId: missing }, variant: 'thumbnail' }), { code: 'narwal/artifact-unavailable' })
	await assert.rejects(downloads.invoke(fixture.ctx, 'getArtifact',
		{ sessionId: 's1', ref: { kind: 'path', path: 'photo.png' }, variant: 'preview' }), { code: 'narwal/artifact-bad-request' })
	assert.equal(calls, 0)
})
test('source changes and variant version mismatches return narwal/artifact-changed', async t => {
	const first = png({ width: 12, height: 8 })
	const fixture = await workspaceFixture(t, { 'photo.png': first })
	const downloads = createArtifactDownloads({ thumbnails: imageService({ bytes: png({ width: 4, height: 4 }) }) })
	t.after(() => downloads.close())
	const original = { sessionId: 's1', ref: { kind: 'path', path: 'photo.png' } }
	const meta = await downloads.invoke(fixture.ctx, 'getArtifact', original)
	await downloads.invoke(fixture.ctx, 'readArtifact', { ...original, version: meta.version, offset: 0, length: 8 })
	await writeFile(fixture.path('photo.png'), png({ width: 12, height: 9 }))
	await assert.rejects(downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...original, version: meta.version, offset: 0, length: 8 }), { code: 'narwal/artifact-changed' })
	const thumbArgs = { ...original, variant: 'thumbnail' }
	const changed = await downloads.invoke(fixture.ctx, 'getArtifact', thumbArgs)
	assert.notEqual(changed.version, meta.version)
	await assert.rejects(downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...thumbArgs, version: meta.version, variantVersion: changed.variantVersion, offset: 0, length: 8 }),
	{ code: 'narwal/artifact-changed' })
	await assert.rejects(downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...thumbArgs, version: changed.version, variantVersion: 'f'.repeat(64), offset: 0, length: 8 }),
	{ code: 'narwal/artifact-changed' })
})
test('unavailable thumbnails still carry original size, version and a reason', async t => {
	const fixture = await workspaceFixture(t, { 'notes.txt': Buffer.from('hello') })
	const downloads = createArtifactDownloads({ thumbnails: imageService() })
	t.after(() => downloads.close())
	const args = { sessionId: 's1', ref: { kind: 'path', path: 'notes.txt' }, variant: 'thumbnail' }
	const meta = await downloads.invoke(fixture.ctx, 'getArtifact', args)
	assert.equal(meta.downloadable, false)
	assert.equal(meta.size, 0)
	assert.equal(meta.reason, 'not-image')
	assert.equal(meta.originalSize, 5)
	assert.equal(meta.originalDownloadable, true)
	assert.equal(meta.version.length, 43)
	await assert.rejects(downloads.invoke(fixture.ctx, 'readArtifact',
		{ ...args, version: meta.version, variantVersion: 'x', offset: 0 }), { code: 'narwal/artifact-unavailable' })
})
test('corrupt images and unsupported platforms report downloadable false', async t => {
	const bytes = Buffer.from('definitely not an image')
	const fixture = await workspaceFixture(t, { 'broken.png': bytes })
	const broken = createArtifactDownloads({ thumbnails: imageService() })
	t.after(() => broken.close())
	const corrupt = await broken.invoke(fixture.ctx, 'getArtifact',
		{ sessionId: 's1', ref: { kind: 'path', path: 'broken.png' }, variant: 'thumbnail' })
	assert.equal(corrupt.downloadable, false)
	assert.equal(corrupt.reason, 'corrupt')
	assert.equal(corrupt.originalDownloadable, true)
	const unsupported = createArtifactDownloads({
		thumbnails: new ArtifactThumbnails({ engine: { available: false, reason: 'unsupported' } }),
	})
	t.after(() => unsupported.close())
	const plain = await unsupported.invoke(fixture.ctx, 'getArtifact',
		{ sessionId: 's1', ref: { kind: 'path', path: 'broken.png' }, variant: 'thumbnail' })
	assert.equal(plain.downloadable, false)
	assert.equal(plain.reason, 'unsupported')
})
test('thumbnail conversion merges same-source requests and serves later cache hits', async t => {
	let calls = 0
	let release
	const gate = new Promise(resolve => { release = resolve })
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			calls++
			await gate
			return { bytes: png({ width: 3, height: 3 }), mimeType: 'image/png', width: 3, height: 3 }
		}),
	})
	t.after(() => service.close())
	const bytes = png({ width: 20, height: 20 })
	const request = () => service.thumbnail({
		key: 'merge', version: 'v1', size: bytes.length, mediaType: 'image/png',
		read: async (offset, length) => bytes.subarray(offset, offset + length),
	})
	const first = request()
	const second = request()
	for (let i = 0; i < 400 && calls === 0; i++) await tick()
	assert.equal(calls, 1)
	release()
	const [a, b] = await Promise.all([first, second])
	assert.equal(a, b)
	const cached = await request()
	assert.equal(cached, a)
	assert.equal(calls, 1)
})
test('thumbnail cache evicts least-recently-used entries and respects entry count', async t => {
	let calls = 0
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			calls++
			return { bytes: Buffer.from(`thumb-${calls}`), mimeType: 'image/jpeg', width: 1, height: 1 }
		}),
		cacheEntries: 2,
		cacheBytes: 1024 * 1024,
	})
	t.after(() => service.close())
	const bytes = png({ width: 2, height: 2 })
	const request = key => service.thumbnail({
		key, version: 'v1', size: bytes.length, mediaType: 'image/png',
		read: async (offset, length) => bytes.subarray(offset, offset + length),
	})
	await request('a')
	await request('b')
	await request('a')
	await request('c')
	await request('a')
	assert.equal(calls, 3, 'a stayed resident after refresh')
	await request('b')
	assert.equal(calls, 4, 'b was evicted')
})
test('thumbnail scheduler rejects beyond two running and eight queued jobs', async t => {
	let release
	const gate = new Promise(resolve => { release = resolve })
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			await gate
			return { bytes: Buffer.from('x'), mimeType: 'image/png', width: 1, height: 1 }
		}),
		concurrency: 2,
		queueLimit: 8,
	})
	t.after(() => service.close())
	const bytes = png({ width: 2, height: 2 })
	const pending = []
	for (let index = 0; index < 10; index++) {
		pending.push(service.thumbnail({
			key: `queued-${index}`, version: 'v1', size: bytes.length, mediaType: 'image/png',
			read: async () => bytes,
		}))
	}
	const eleventh = service.thumbnail({
		key: 'queued-11', version: 'v1', size: bytes.length, mediaType: 'image/png',
		read: async () => bytes,
	})
	await assert.rejects(eleventh, { reason: 'busy' })
	release()
	const results = await Promise.all(pending)
	assert.equal(results.length, 10)
})
test('thumbnail input limits are enforced before reading or converting', async t => {
	let converted = 0
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => { converted++; return { bytes: Buffer.from('x'), mimeType: 'image/png', width: 1, height: 1 } }),
	})
	t.after(() => service.close())
	const read = async () => { throw new Error('read must not run') }
	await assert.rejects(service.thumbnail({
		key: 'big', version: 'v', size: THUMBNAIL_INPUT_BYTES + 1, mediaType: 'image/png', read,
	}), { reason: 'input-too-large' })
	const header = Buffer.alloc(24)
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header)
	header.writeUInt32BE(13, 8)
	header.write('IHDR', 12, 'latin1')
	header.writeUInt32BE(8000, 16)
	header.writeUInt32BE(9000, 20)
	await assert.rejects(service.thumbnail({
		key: 'pixels', version: 'v', size: header.length, mediaType: 'image/png',
		read: async () => header,
	}), { reason: 'input-too-large' })
	await assert.rejects(service.thumbnail({
		key: 'pdf', version: 'v', size: 10, mediaType: 'application/pdf', read,
	}), { reason: 'not-image' })
	assert.equal(converted, 0)
})
test('thumbnail output over the 2 MiB budget is rejected instead of cached', async t => {
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => ({
			bytes: Buffer.alloc(THUMBNAIL_OUTPUT_BYTES + 1), mimeType: 'image/png', width: 640, height: 640,
		})),
	})
	t.after(() => service.close())
	const bytes = png({ width: 2, height: 2 })
	await assert.rejects(service.thumbnail({
		key: 'oversized-output', version: 'v1', size: bytes.length, mediaType: 'image/png',
		read: async () => bytes,
	}), { reason: 'output-too-large' })
})
test('D1 budgets match the contract', () => {
	assert.deepEqual({
		maxEdge: THUMBNAIL_MAX_EDGE,
		inputBytes: THUMBNAIL_INPUT_BYTES,
		inputPixels: THUMBNAIL_INPUT_PIXELS,
		outputBytes: THUMBNAIL_OUTPUT_BYTES,
		concurrency: THUMBNAIL_CONCURRENCY,
		queue: THUMBNAIL_QUEUE,
		cacheBytes: THUMBNAIL_CACHE_BYTES,
		cacheEntries: THUMBNAIL_CACHE_ENTRIES,
	}, {
		maxEdge: 640,
		inputBytes: 32 * 1024 * 1024,
		inputPixels: 64 * 1024 * 1024,
		outputBytes: 2 * 1024 * 1024,
		concurrency: 2,
		queue: 8,
		cacheBytes: 32 * 1024 * 1024,
		cacheEntries: 256,
	})
})
test('a cached thumbnail still re-authorizes the source on every request', async t => {
	const bytes = png({ width: 12, height: 8 })
	const fixture = await workspaceFixture(t, { 'photo.png': bytes })
	const downloads = createArtifactDownloads({ thumbnails: imageService() })
	t.after(() => downloads.close())
	let authorized = true
	const baseGet = fixture.ctx.get
	fixture.ctx.get = function (key) {
		if (key === 'sessions') return authorized ? { get: () => ({ header: { cwd: fixture.dir } }) } : undefined
		return baseGet.call(this, key)
	}
	const args = { sessionId: 's1', ref: { kind: 'path', path: 'photo.png' }, variant: 'thumbnail' }
	const cached = await downloads.invoke(fixture.ctx, 'getArtifact', args)
	assert.equal(cached.downloadable, true)
	authorized = false
	await assert.rejects(downloads.invoke(fixture.ctx, 'getArtifact', args), { code: 'narwal/artifact-unavailable' })
	assert.equal(downloads.thumbnails.inflight.size, 0)
})
test('LRU byte eviction regenerates variantVersion and stale reads report artifact-changed', async t => {
	const fixture = await workspaceFixture(t, {
		'a.png': png({ width: 12, height: 8 }), 'b.png': png({ width: 9, height: 7 }),
	})
	let calls = 0
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			calls++
			return { bytes: Buffer.from(String(calls)), mimeType: 'image/png', width: 1, height: 1 }
		}),
		cacheBytes: 1,
	})
	const downloads = createArtifactDownloads({ thumbnails: service })
	t.after(() => downloads.close())
	const argsA = { sessionId: 's1', ref: { kind: 'path', path: 'a.png' }, variant: 'thumbnail' }
	const first = await downloads.invoke(fixture.ctx, 'getArtifact', argsA)
	await downloads.invoke(fixture.ctx, 'getArtifact',
		{ sessionId: 's1', ref: { kind: 'path', path: 'b.png' }, variant: 'thumbnail' })
	const second = await downloads.invoke(fixture.ctx, 'getArtifact', argsA)
	assert.notEqual(second.variantVersion, first.variantVersion, 'evicted entry must regenerate its hash')
	await assert.rejects(downloads.invoke(fixture.ctx, 'readArtifact', {
		...argsA, version: second.version, variantVersion: first.variantVersion, offset: 0,
	}), { code: 'narwal/artifact-changed' })
})
test('actual conversion concurrency never exceeds the two-slot budget', async t => {
	let active = 0
	let peak = 0
	let calls = 0
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			calls++
			active++
			peak = Math.max(peak, active)
			await new Promise(resolve => setTimeout(resolve, 10))
			active--
			return { bytes: Buffer.from(String(calls)), mimeType: 'image/png', width: 1, height: 1 }
		}),
		concurrency: 2,
		queueLimit: 8,
	})
	t.after(() => service.close())
	const bytes = png({ width: 2, height: 2 })
	await Promise.all(Array.from({ length: 10 }, (_, index) => service.thumbnail({
		key: `parallel-${index}`, version: 'v1', size: bytes.length, mediaType: 'image/png',
		read: async (offset, length) => bytes.subarray(offset, offset + length),
	})))
	assert.equal(peak, 2, 'the released slot must transfer to the next waiter without overshoot')
})
test('aborting a queued request leaves immediately and never starts conversion', async t => {
	let release
	const gate = new Promise(resolve => { release = resolve })
	let calls = 0
	let reads = 0
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			calls++
			await gate
			return { bytes: png({ width: 1, height: 1 }), mimeType: 'image/png', width: 1, height: 1 }
		}),
		concurrency: 1,
		queueLimit: 2,
	})
	t.after(() => service.close())
	const bytes = png({ width: 2, height: 2 })
	const request = (key, signal) => service.thumbnail({
		key, version: 'v1', size: bytes.length, mediaType: 'image/png', signal,
		read: async (offset, length) => { reads++; return bytes.subarray(offset, offset + length) },
	})
	const running = request('running')
	const controller = new AbortController()
	const queued = request('queued', controller.signal)
	for (let i = 0; i < 400 && calls === 0; i++) await tick()
	const started = Date.now()
	controller.abort()
	await assert.rejects(queued, { reason: 'aborted' })
	assert.ok(Date.now() - started < 100, 'queued abort must not wait for the running conversion')
	assert.equal(calls, 1)
	release()
	await running
	assert.equal(reads, 1, 'the aborted queued request never read or converted')
})
