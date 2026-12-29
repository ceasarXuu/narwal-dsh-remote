// #15 D1: real ImageIO samples. Long edge <= 640 without upscaling, EXIF
// orientation, PNG alpha pixels, GIF frame 0 colors, the ImageIO-layer 64 MP
// rejection, executable backend detection, timeout/abort child termination and
// stale private temp cleanup.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { ArtifactThumbnails, THUMBNAIL_INPUT_BYTES, THUMBNAIL_INPUT_PIXELS } from '../artifact-thumbnails.js'
import { createMacThumbnailEngine } from '../artifact-thumbnails-macos.js'
import { decodePng, gifTwoFrames, jpegWithDimensions, jpegWithOrientation, png } from './helpers/image-fixtures.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAC_ONLY = process.platform === 'darwin' ? false : 'requires macOS ImageIO'
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff])

async function temp(t, prefix = 'narwal-thumbnails-macos-') {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

function pngSize(bytes) {
	assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE)
	assert.equal(bytes.toString('latin1', 12, 16), 'IHDR')
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colorType: bytes[25] }
}

function request(bytes, mediaType = 'image/png', extra = {}) {
	return {
		key: `sample-${mediaType}-${bytes.length}`,
		version: 'v1',
		size: bytes.length,
		mediaType,
		read: async (offset, length) => bytes.subarray(offset, offset + length),
		...extra,
	}
}

function fakeChild(kill = () => {}) {
	const child = new EventEmitter()
	child.stdout = new PassThrough()
	child.stderr = new PassThrough()
	child.kill = kill
	return child
}

async function decodeJpeg(bytes, directory) {
	const source = join(directory, `sample-${Date.now()}-${Math.random()}.jpg`)
	const output = `${source}.png`
	await writeFile(source, bytes)
	execFileSync('/usr/bin/sips', ['-s', 'format', 'png', source, '--out', output])
	return decodePng(await readFile(output))
}

test('macOS engine keeps small images intact and preserves real PNG alpha pixels', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	const service = new ArtifactThumbnails({ tempRoot: root })
	t.after(() => service.close())
	const source = png({ width: 100, height: 50, alpha: true, pixel: (x, y) => [200, 40, 80, x === 0 && y === 0 ? 0 : 255] })
	const thumb = await service.thumbnail(request(source, 'image/png'))
	assert.equal(thumb.mimeType, 'image/png')
	assert.deepEqual([thumb.width, thumb.height], [100, 50], 'small images must not be enlarged')
	const size = pngSize(thumb.bytes)
	assert.deepEqual([size.width, size.height], [100, 50])
	assert.equal(size.colorType, 6, 'alpha channel must survive')
	const pixels = decodePng(thumb.bytes)
	assert.equal(pixels.pixel(0, 0)[3], 0, 'the transparent source pixel must decode as transparent')
	assert.equal(pixels.pixel(1, 1)[3], 255, 'opaque source pixels must remain opaque')
	assert.deepEqual(pixels.pixel(1, 1).slice(0, 3), [200, 40, 80])
	assert.deepEqual(await readdir(root), [])
})

test('macOS engine caps the long edge at 640 and emits JPEG without alpha', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	const service = new ArtifactThumbnails({ tempRoot: root })
	t.after(() => service.close())
	const source = png({ width: 800, height: 600, alpha: false })
	const thumb = await service.thumbnail(request(source, 'image/png'))
	assert.equal(thumb.mimeType, 'image/jpeg')
	assert.deepEqual([thumb.width, thumb.height], [640, 480])
	assert.deepEqual(thumb.bytes.subarray(0, 3), JPEG_SIGNATURE)
})

test('macOS engine applies the EXIF orientation transform', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	const service = new ArtifactThumbnails({ tempRoot: root })
	t.after(() => service.close())
	const source = jpegWithOrientation(6)
	const thumb = await service.thumbnail(request(source, 'image/jpeg'))
	assert.deepEqual([thumb.width, thumb.height], [2, 4], 'orientation 6 rotates a 4x2 image to 2x4')
	assert.equal(thumb.mimeType, 'image/jpeg')
})

test('macOS engine uses frame 0 colors for GIFs', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	const service = new ArtifactThumbnails({ tempRoot: root })
	t.after(() => service.close())
	const thumb = await service.thumbnail(request(gifTwoFrames(), 'image/gif'))
	assert.deepEqual([thumb.width, thumb.height], [6, 4], 'frame 0 is 6x4; frame 1 is 3x2')
	assert.equal(thumb.mimeType, 'image/jpeg')
	const pixels = await decodeJpeg(thumb.bytes, root)
	const [red, green, blue] = pixels.pixel(0, 0)
	assert.ok(red > 200 && green < 80 && blue < 80, `frame 0 must stay red, got ${red},${green},${blue}`)
})

test('ImageIO rejects a frame-0 image over 64 MP before decoding it', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	const engine = createMacThumbnailEngine()
	await assert.rejects(engine.transform({
		bytes: jpegWithDimensions(8193, 8193),
		tempDirectory: root,
		maxEdge: 640,
		maxPixels: THUMBNAIL_INPUT_PIXELS,
		timeout: 5000,
	}), { reason: 'input-too-large' })
	assert.equal((await readdir(root)).includes('thumbnail.out'), false)
})

test('the 64 MP budget is passed to osascript as an explicit argument', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	let args
	const spawnImpl = (command, childArgs) => {
		args = childArgs
		const child = fakeChild()
		setImmediate(() => child.emit('error', new Error('stop after capture')))
		return child
	}
	const engine = createMacThumbnailEngine({ spawnImpl })
	await assert.rejects(engine.transform({
		bytes: png({ width: 4, height: 4 }), tempDirectory: root, maxPixels: 12345, timeout: 1000,
	}))
	assert.equal(args.at(-1), '12345')
	assert.equal(args.at(-2), '640')
})

test('corrupt and oversized inputs report stable reasons', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	const service = new ArtifactThumbnails({ tempRoot: root })
	t.after(() => service.close())
	const broken = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(32)])
	await assert.rejects(service.thumbnail(request(broken, 'image/png')), { reason: 'corrupt' })
	const hugeHeader = Buffer.alloc(24)
	PNG_SIGNATURE.copy(hugeHeader)
	hugeHeader.writeUInt32BE(13, 8)
	hugeHeader.write('IHDR', 12, 'latin1')
	hugeHeader.writeUInt32BE(9000, 16)
	hugeHeader.writeUInt32BE(9000, 20)
	await assert.rejects(service.thumbnail(request(hugeHeader, 'image/png')), { reason: 'input-too-large' })
	await assert.rejects(service.thumbnail({
		key: 'too-many-bytes', version: 'v1', size: THUMBNAIL_INPUT_BYTES + 1,
		mediaType: 'image/png', read: async () => { throw new Error('must not read') },
	}), { reason: 'input-too-large' })
})

test('non-macOS platforms degrade to an unavailable capability', async () => {
	const engine = createMacThumbnailEngine({ platform: 'linux' })
	assert.equal(engine.available, false)
	assert.equal(engine.reason, 'unsupported')
	await assert.rejects(engine.transform({ bytes: png({ width: 2, height: 2 }), tempDirectory: '/tmp' }),
		{ code: 'narwal/thumbnail-unsupported' })
	const service = new ArtifactThumbnails({ engine })
	assert.equal(service.available, false)
	await assert.rejects(service.thumbnail(request(png({ width: 2, height: 2 }))), { reason: 'unsupported' })
	await service.close()
})

test('missing or non-executable osascript makes the capability false', { skip: process.platform === 'win32' }, async t => {
	const root = await temp(t)
	const missing = createMacThumbnailEngine({ platform: 'darwin', osascript: join(root, 'missing-osascript') })
	assert.equal(missing.available, false)
	assert.equal(missing.reason, 'unsupported')
	const blocked = join(root, 'blocked-osascript')
	await writeFile(blocked, '#!/bin/sh\nexit 1\n', { mode: 0o600 })
	await chmod(blocked, 0o644)
	const notExecutable = createMacThumbnailEngine({ platform: 'darwin', osascript: blocked })
	assert.equal(notExecutable.available, false)
	const service = new ArtifactThumbnails({ engine: missing, tempRoot: root })
	t.after(() => service.close())
	assert.equal(service.available, false)
	await assert.rejects(service.thumbnail(request(png({ width: 5, height: 5 }))), { reason: 'unsupported' })
	assert.deepEqual((await readdir(root)).filter(name => name.startsWith('job-')), [])
})

test('timeout kills the child process and reclaims its private job directory', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	let killed = false
	// The child only closes after SIGKILL, so timeout handling must emit close.
	const child = fakeChild(() => {
		killed = true
		setImmediate(() => child.emit('close', null))
	})
	const engine = createMacThumbnailEngine({ spawnImpl: () => child, timeoutMs: 250 })
	const service = new ArtifactThumbnails({ engine, tempRoot: root, timeoutMs: 250 })
	t.after(() => service.close())
	await assert.rejects(service.thumbnail(request(png({ width: 20, height: 20 }))), { reason: 'timeout' })
	assert.equal(killed, true, 'the timed-out osascript child must receive SIGKILL')
	assert.deepEqual(await readdir(root), [], 'private job directories must be removed after failure')
})

test('abort while the child runs kills it and reclaims the job directory', { skip: MAC_ONLY }, async t => {
	const root = await temp(t)
	let killed = false
	let controller
	const spawnImpl = () => {
		const child = fakeChild(() => {
			killed = true
			setImmediate(() => child.emit('close', null))
		})
		controller.abort()
		return child
	}
	const engine = createMacThumbnailEngine({ spawnImpl, timeoutMs: 5000 })
	const service = new ArtifactThumbnails({ engine, tempRoot: root })
	t.after(() => service.close())
	controller = new AbortController()
	await assert.rejects(service.thumbnail(request(png({ width: 20, height: 20 }), 'image/png', {
		signal: controller.signal,
	})), { reason: 'aborted' })
	assert.equal(killed, true, 'aborting a running conversion must SIGKILL the child')
	assert.deepEqual(await readdir(root), [])
})

test('startup cleanup reclaims abandoned job directories and records stats', async t => {
	const root = await temp(t)
	await mkdir(join(root, 'job-abandoned'), { recursive: true })
	await writeFile(join(root, 'job-abandoned', 'source'), 'leftover')
	const service = new ArtifactThumbnails({ tempRoot: root })
	t.after(() => service.close())
	await service.cleanupPromise
	assert.deepEqual(await readdir(root), [])
	assert.equal(service.cleanupStats.removed, 1)
	assert.equal(service.cleanupStats.failed, 0)
})
