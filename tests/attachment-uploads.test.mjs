// #15 D1 upload compatibility: legacy JPEG/generic receipts, fidelity uploads
// for every whitelisted MIME, magic-vs-declared MIME rejection, duplicate open
// validation, resumable appends and stable receipts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AttachmentUploads } from '../attachment-uploads.js'
import { gifTwoFrames, isoBmffImage, jpeg, png, webp } from './helpers/image-fixtures.mjs'

const SHA = bytes => createHash('sha256').update(bytes).digest('hex')
const DEVICE = { disposed: false, active: true, transport: {}, peer: {}, tokenId: 'pair-1' }
const SESSION = 'session-1'

async function collect(stream) {
	const chunks = []
	for await (const chunk of stream) chunks.push(Buffer.from(chunk))
	return Buffer.concat(chunks)
}

function uploadService() {
	const calls = []
	return {
		calls,
		async uploadStream(args) {
			const bytes = await collect(args.data)
			calls.push({ kind: 'stream', args, bytes })
			return { receiptId: `receipt-${calls.length}` }
		},
		async uploadImageStream(args) {
			const bytes = await collect(args.data)
			calls.push({ kind: 'image', args, bytes })
			return { receiptId: `receipt-${calls.length}` }
		},
	}
}

async function fixture(t) {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'narwal-uploads-')))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const service = uploadService()
	const bridge = {
		store: { dir },
		ctx: { get: key => key === 'fileUploads' ? service : undefined },
		relayV2: { pairings: { paired: tokenId => tokenId === 'pair-1' } },
		log: { warn() {} },
	}
	const uploads = new AttachmentUploads(bridge)
	t.after(() => uploads.close())
	let count = 0
	const next = () => {
		const uploadId = `upload-${++count}`
		return (action, extra = {}) => uploads.invoke(DEVICE, {
			action, sessionId: SESSION, uploadId, ...extra,
		})
	}
	return { service, uploads, next }
}

async function send(call, args, bytes, chunk = bytes.length) {
	await call('open', args)
	const parts = []
	for (let offset = 0; offset < bytes.length; offset += chunk) {
		await call('append', { offset, data: bytes.subarray(offset, offset + chunk) })
		parts.push(offset)
	}
	return call('finish')
}

test('legacy JPEG and ordinary files keep their upload paths and stable receipts', async t => {
	const { service, next } = await fixture(t)
	const call = next()
	const jpegBytes = jpeg()
	const jpegArgs = { name: 'legacy.jpg', size: jpegBytes.length, mediaType: 'image/jpeg' }
	const receipt = await send(call, jpegArgs, jpegBytes)
	assert.deepEqual(receipt, { offset: jpegBytes.length, receiptId: 'receipt-1' })
	assert.equal(service.calls[0].kind, 'image')
	assert.deepEqual(service.calls[0].bytes, jpegBytes)
	assert.equal(service.calls[0].args.name, 'legacy.jpg')
	assert.deepEqual(await call('finish'), receipt)
	assert.equal(service.calls.length, 1, 'finish must not upload twice')
	assert.deepEqual(await call('open', jpegArgs), receipt, 're-opening a finished upload is idempotent')

	const fileBytes = Buffer.from('plain attachment bytes')
	const fileReceipt = await send(next(), { name: 'notes.txt', size: fileBytes.length }, fileBytes)
	assert.equal(fileReceipt.receiptId, 'receipt-2')
	assert.equal(service.calls[1].kind, 'stream')
	assert.deepEqual(service.calls[1].bytes, fileBytes)
})

test('every whitelisted original MIME is preserved byte-for-byte and suffix-corrected', async t => {
	const { service, next } = await fixture(t)
	const samples = [
		['image/jpeg', 'jpg', jpeg()],
		['image/png', 'png', png({ width: 6, height: 4 })],
		['image/webp', 'webp', webp()],
		['image/gif', 'gif', gifTwoFrames()],
		['image/heic', 'heic', isoBmffImage('heic')],
		['image/heif', 'heif', isoBmffImage('mif1')],
	]
	for (const [mediaType, extension, bytes] of samples) {
		const receipt = await send(next(), {
			name: 'portrait.bin', size: bytes.length, mediaType, preserveOriginal: true,
		}, bytes, 7)
		assert.ok(receipt.receiptId)
		const uploaded = service.calls.at(-1)
		assert.equal(uploaded.kind, 'stream', `${mediaType} must use uploadStream`)
		assert.deepEqual(uploaded.bytes, bytes)
		assert.equal(SHA(uploaded.bytes), SHA(bytes), `${mediaType} bytes must be exact`)
		assert.equal(uploaded.args.mediaType, mediaType)
		assert.equal(uploaded.args.name, `portrait.${extension}`)
	}
	assert.equal(service.calls.length, samples.length)
})

test('forged MIME is rejected at finish before any upload', async t => {
	const { service, next } = await fixture(t)
	const call = next()
	const jpegBytes = jpeg()
	await call('open', { name: 'fake.png', size: jpegBytes.length, mediaType: 'image/png', preserveOriginal: true })
	await call('append', { offset: 0, data: jpegBytes })
	await assert.rejects(call('finish'), { code: 'narwal/upload-media-type' })
	assert.equal(service.calls.length, 0)
})

test('duplicate open must match name, length, MIME and the preserve marker', async t => {
	const { next } = await fixture(t)
	const call = next()
	const bytes = jpeg()
	const base = { name: 'photo.jpg', size: bytes.length, mediaType: 'image/jpeg', preserveOriginal: true }
	assert.deepEqual(await call('open', base), { offset: 0 })
	assert.deepEqual(await call('open', base), { offset: 0 })
	await call('append', { offset: 0, data: bytes.subarray(0, 10) })
	assert.deepEqual(await call('open', base), { offset: 10 })
	await assert.rejects(call('open', { ...base, name: 'other.jpg' }), { code: 'narwal/upload-conflict' })
	await assert.rejects(call('open', { ...base, size: bytes.length + 1 }), { code: 'narwal/upload-conflict' })
	await assert.rejects(call('open', { ...base, mediaType: 'image/gif' }), { code: 'narwal/upload-conflict' })
	await assert.rejects(call('open', { ...base, preserveOriginal: false }), { code: 'narwal/upload-conflict' })
})

test('resumable appends keep the receipt stable after completion', async t => {
	const { service, next } = await fixture(t)
	const call = next()
	const bytes = png({ width: 40, height: 30 })
	await call('open', { name: 'photo.png', size: bytes.length, mediaType: 'image/png', preserveOriginal: true })
	await call('append', { offset: 0, data: bytes.subarray(0, 40) })
	assert.deepEqual(await call('append', { offset: 0, data: bytes.subarray(0, 40) }), { offset: 40 })
	await assert.rejects(call('append', { offset: 0, data: Buffer.from('different') }), { code: 'narwal/upload-conflict' })
	await call('append', { offset: 40, data: bytes.subarray(40) })
	const receipt = await call('finish')
	assert.equal(receipt.receiptId, 'receipt-1')
	assert.deepEqual(await call('finish'), receipt)
	assert.equal(service.calls.length, 1)
	assert.deepEqual(service.calls[0].bytes, bytes)
})

test('preserveOriginal validates its MIME at open and keeps the 32 MiB cap', async t => {
	const { next } = await fixture(t)
	const call = next()
	await assert.rejects(call('open', { name: 'a.tiff', size: 1, mediaType: 'image/tiff', preserveOriginal: true }),
		{ code: 'narwal/upload-bad-request' })
	await assert.rejects(call('open', { name: 'a.bin', size: 1, preserveOriginal: true }),
		{ code: 'narwal/upload-bad-request' })
	await assert.rejects(call('open', { name: 'a.png', size: 32 * 1024 * 1024 + 1, mediaType: 'image/png', preserveOriginal: true }),
		{ code: 'narwal/upload-limit' })
})

test('AVIF carrying mif1 is never accepted as image/heif', async t => {
	const { service, next } = await fixture(t)
	const bytes = isoBmffImage('avif')
	await assert.rejects(send(next(), {
		name: 'photo.heif', size: bytes.length, mediaType: 'image/heif', preserveOriginal: true,
	}, bytes), { code: 'narwal/upload-media-type' })
	assert.equal(service.calls.length, 0)
})

test('HEIC and HEIF declarations are strictly distinct', async t => {
	const { service, next } = await fixture(t)
	const heif = isoBmffImage('mif1')
	await assert.rejects(send(next(), {
		name: 'photo.heic', size: heif.length, mediaType: 'image/heic', preserveOriginal: true,
	}, heif), { code: 'narwal/upload-media-type' })
	const heic = isoBmffImage('heic')
	await assert.rejects(send(next(), {
		name: 'photo.heif', size: heic.length, mediaType: 'image/heif', preserveOriginal: true,
	}, heic), { code: 'narwal/upload-media-type' })
	assert.equal(service.calls.length, 0)
})

test('long Chinese names truncate by UTF-8 bytes and keep the detected suffix', async t => {
	const { service, next } = await fixture(t)
	const bytes = png({ width: 6, height: 4 })
	const originalStem = '长'.repeat(100)
	const receipt = await send(next(), {
		name: `${originalStem}.bin`, size: bytes.length, mediaType: 'image/png', preserveOriginal: true,
	}, bytes)
	assert.ok(receipt.receiptId)
	const uploaded = service.calls.at(-1)
	const name = uploaded.args.name
	assert.ok(Buffer.byteLength(name, 'utf8') <= 255, 'DSH limit is measured in UTF-8 bytes')
	assert.ok(name.endsWith('.png'), 'the corrected image suffix must survive truncation')
	assert.ok(!name.includes('\uFFFD'))
	assert.ok(originalStem.startsWith(name.slice(0, -4)))
	assert.equal(uploaded.args.mediaType, 'image/png')
})

test('a matching long suffix is also measured and truncated in UTF-8 bytes', async t => {
	const { service, next } = await fixture(t)
	const bytes = png({ width: 5, height: 5 })
	const name = `${'图'.repeat(100)}.png`
	await send(next(), { name, size: bytes.length, mediaType: 'image/png', preserveOriginal: true }, bytes)
	const uploaded = service.calls.at(-1)
	assert.ok(Buffer.byteLength(uploaded.args.name, 'utf8') <= 255)
	assert.ok(uploaded.args.name.endsWith('.png'))
	assert.ok(name.startsWith(uploaded.args.name.slice(0, -4)))
})
