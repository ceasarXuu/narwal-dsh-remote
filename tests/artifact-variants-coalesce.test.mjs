// #15 D1 second-review regressions: coalesced thumbnail subscribers cancel
// independently, the shared task keeps the latest live deadline, slot handoff
// never exceeds the concurrency budget, malformed ftyp brand areas are rejected
// and a truncated long Chinese image name still recovers its MIME on download.
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ArtifactThumbnails } from '../artifact-thumbnails.js'
import { invokeArtifactDownload } from '../artifact-downloads.js'
import { detectImageMediaType, normalizeImageFileName } from '../image-file-types.js'
import { png } from './helpers/image-fixtures.mjs'

const tick = (ms = 2) => new Promise(resolve => setTimeout(resolve, ms))
const thumbBytes = Buffer.from('coalesced-thumbnail-bytes')

async function until(check, message = 'condition') {
	for (let index = 0; index < 500; index++) {
		if (await check()) return
		await tick(2)
	}
	throw new Error(`timed out waiting for ${message}`)
}

async function temporary(t) {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'narwal-coalesce-')))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

function fakeEngine(transform) {
	return { available: true, reason: undefined, transform }
}

function thumbnailResult(width = 32, height = 24) {
	return { bytes: thumbBytes, mimeType: 'image/jpeg', width, height }
}

test('aborting one coalesced subscriber leaves the other request running', async t => {
	let transforms = 0
	let release
	const gate = new Promise(resolve => { release = resolve })
	let sharedSignal
	let readSignal
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async ({ signal }) => {
			transforms++
			sharedSignal = signal
			await gate
			return thumbnailResult()
		}),
	})
	t.after(() => service.close())
	const bytes = png({ width: 40, height: 30 })
	const request = (signal, deadline) => service.get({
		key: 'same-source', version: 'v1', size: bytes.length, mediaType: 'image/png',
		signal, deadline,
		readSource: async (offset, length, readSignalArg) => {
			readSignal = readSignalArg
			return bytes.subarray(offset, offset + length)
		},
	})
	const controller = new AbortController()
	const first = request(controller.signal)
	const second = request()
	await until(() => transforms === 1, 'the shared conversion to start')
	controller.abort()
	await assert.rejects(first, { reason: 'aborted' })
	assert.equal(sharedSignal.aborted, false, 'one cancelled subscriber must not abort the shared task')
	assert.equal(readSignal, sharedSignal, 'readSource must receive the shared task signal')
	release()
	const result = await second
	assert.deepEqual(result.bytes, thumbBytes)
	assert.equal(transforms, 1, 'the shared conversion must run exactly once')
	assert.equal(await request(), result, 'a later request is served from the shared result cache')
	assert.equal(transforms, 1)
})

test('the shared task aborts only after every subscriber has abandoned it', async t => {
	let transforms = 0
	let kills = 0
	let sharedSignal
	const service = new ArtifactThumbnails({
		engine: fakeEngine(({ signal }) => {
			transforms++
			sharedSignal = signal
			return new Promise((resolve, reject) => {
				signal.addEventListener('abort', () => {
					kills++
					reject(Object.assign(new Error('killed'), { reason: 'aborted' }))
				}, { once: true })
			})
		}),
		timeoutMs: 5000,
	})
	t.after(() => service.close())
	const bytes = png({ width: 20, height: 20 })
	const request = signal => service.get({
		key: 'all-leave', version: 'v1', size: bytes.length, mediaType: 'image/png', signal,
		readSource: async (offset, length) => bytes.subarray(offset, offset + length),
	})
	const firstController = new AbortController()
	const secondController = new AbortController()
	const first = request(firstController.signal)
	const second = request(secondController.signal)
	await until(() => transforms === 1, 'the shared conversion to start')
	firstController.abort()
	await assert.rejects(first, { reason: 'aborted' })
	assert.equal(sharedSignal.aborted, false)
	assert.equal(kills, 0, 'the child/js conversion must keep running for the live subscriber')
	secondController.abort()
	await assert.rejects(second, { reason: 'aborted' })
	assert.equal(sharedSignal.aborted, true, 'the last subscriber abort must cancel the shared task')
	assert.equal(kills, 1)
	assert.equal(service.inflight.size, 0)
})

test('a later subscriber extends the shared deadline after the first one times out', async t => {
	const keepAlive = setTimeout(() => {}, 5_000)
	t.after(() => clearTimeout(keepAlive))
	let release
	const gate = new Promise(resolve => { release = resolve })
	let sharedSignal
	let transforms = 0
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async ({ signal }) => {
			transforms++
			sharedSignal = signal
			await gate
			return thumbnailResult()
		}),
		timeoutMs: 1000,
	})
	t.after(async () => { release(); await service.close() })
	const bytes = png({ width: 12, height: 9 })
	const request = deadline => service.get({
		key: 'deadline-extension', version: 'v1', size: bytes.length, mediaType: 'image/png', deadline,
		readSource: async (offset, length) => bytes.subarray(offset, offset + length),
	})
	const early = request(Date.now() + 100)
	await until(() => transforms === 1, 'the shared conversion to start')
	/* Joins after the conversion started and extends the shared deadline. */
	const late = request(Date.now() + 600)
	await assert.rejects(early, { reason: 'timeout' })
	assert.equal(sharedSignal.aborted, false, 'a later live deadline must keep the shared task alive')
	await tick(30)
	release()
	const result = await late
	assert.deepEqual(result.bytes, thumbBytes)
	assert.equal(transforms, 1)
})

test('a request arriving at the slot handoff keeps the peak conversion count at two', async t => {
	let active = 0
	let peak = 0
	const gates = []
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			active++
			peak = Math.max(peak, active)
			await new Promise(resolve => gates.push(resolve))
			active--
			return thumbnailResult()
		}),
		concurrency: 2,
		queueLimit: 8,
	})
	t.after(async () => { while (gates.length) gates.shift()(); await service.close() })
	const bytes = png({ width: 8, height: 8 })
	const request = key => service.get({
		key, version: 'v1', size: bytes.length, mediaType: 'image/png',
		readSource: async (offset, length) => bytes.subarray(offset, offset + length),
	})
	const first = request('handoff-a')
	const second = request('handoff-b')
	await until(() => active === 2, 'both slots to be occupied')
	gates.shift()()
	/* Arrives synchronously at the handoff instant, before release() runs. */
	const third = request('handoff-c')
	const all = Promise.all([first, second, third])
	let settled = false
	all.then(() => { settled = true }, () => { settled = true })
	while (!settled) {
		while (gates.length) gates.shift()()
		await tick(2)
	}
	await all
	assert.ok(peak <= 2, `actual conversion peak ${peak} must never exceed two`)
})

test('ftyp boxes with 1-3 residual compatible-brand bytes are rejected', () => {
	const box = (size, brand = 'heic') => {
		const bytes = Buffer.alloc(size)
		bytes.writeUInt32BE(size, 0)
		bytes.write('ftyp', 4, 'latin1')
		bytes.write(brand, 8, 'latin1')
		bytes.writeUInt32BE(0, 12)
		if (size >= 20) bytes.write('mif1', 16, 'latin1')
		return bytes
	}
	assert.equal(detectImageMediaType(box(16)), 'image/heic')
	assert.equal(detectImageMediaType(box(20)), 'image/heic')
	for (const size of [17, 18, 19]) {
		assert.equal(detectImageMediaType(box(size)), undefined, `ftyp size ${size} is not 4-byte aligned`)
	}
})

async function workspaceFixture(t, files = {}) {
	const dir = await temporary(t)
	const statOf = async path => {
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
		},
	}
	return { ctx }
}

test('a truncated long Chinese filename still recovers its image MIME on download', async t => {
	const bytes = png({ width: 7, height: 5 })
	const longName = `${'超长中文图片文件名'.repeat(30)}.png`
	const stored = normalizeImageFileName(longName, 'image/png')
	assert.ok(Buffer.byteLength(stored, 'utf8') <= 255)
	assert.ok(stored.endsWith('.png'), 'truncation must keep the suffix that carries the MIME')
	const fixture = await workspaceFixture(t, { [stored]: bytes })
	const service = new ArtifactThumbnails({ engine: fakeEngine(async () => thumbnailResult()) })
	const downloads = { invoke: (ctx, method, args) => invokeArtifactDownload(ctx, method, args, service) }
	t.after(() => service.close())
	const meta = await downloads.invoke(fixture.ctx, 'getArtifact', {
		sessionId: 's1', ref: { kind: 'path', path: stored },
	})
	assert.equal(meta.name, stored)
	assert.equal(meta.mimeType, 'image/png', 'download must recover image/png, not application/octet-stream')
})

test('a queued coalesced task reads with the shared signal after its first subscriber aborts', async t => {
	let transforms = 0
	let release
	const gate = new Promise(resolve => { release = resolve })
	const service = new ArtifactThumbnails({
		engine: fakeEngine(async () => {
			transforms++
			if (transforms === 1) await gate
			return thumbnailResult()
		}),
		concurrency: 1,
		queueLimit: 4,
	})
	const fixture = await workspaceFixture(t, {
		'blocker.png': png({ width: 9, height: 9 }),
		'photo.png': png({ width: 20, height: 16 }),
	})
	t.after(async () => { release(); await service.close() })
	const args = { sessionId: 's1', ref: { kind: 'path', path: 'photo.png' }, variant: 'thumbnail' }
	const call = (signal, deadline) => invokeArtifactDownload(
		fixture.ctx, 'getArtifact', args, service, { signal, deadline },
	)
	const blocker = invokeArtifactDownload(fixture.ctx, 'getArtifact',
		{ sessionId: 's1', ref: { kind: 'path', path: 'blocker.png' }, variant: 'thumbnail' },
		service, { deadline: Date.now() + 2000 })
	await until(() => transforms === 1, 'the blocker conversion to start')
	const firstController = new AbortController()
	const first = call(firstController.signal, Date.now() + 2000)
	const second = call(undefined, Date.now() + 2000)
	await until(
		() => [...service.inflight.values()].some(entry => entry.subscribers.size === 2),
		'both subscribers to share one in-flight task',
	)
	firstController.abort()
	await assert.rejects(first, { code: 'narwal/artifact-unavailable' })
	release()
	await blocker
	const meta = await second
	assert.equal(meta.downloadable, true)
	assert.equal(transforms, 2, 'the queued shared task must convert once for the surviving subscriber')
})
