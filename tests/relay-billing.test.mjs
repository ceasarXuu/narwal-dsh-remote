// #10 D 桌面业务计量：快照/版本、匿名 body 白名单、Relay 与 LAN/Tailscale 的差分、
// 续传幂等、额度耗尽后文字仍可用、原图/缩略图与 binary/JSON 双分支。
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ArtifactThumbnails } from '../artifact-thumbnails.js'
import { AttachmentUploads } from '../attachment-uploads.js'
import { handleDeviceFrame } from '../bridge-rpc.js'
import { RelayAccessHttp } from '../relay-access-http.js'
import { RelayBilling } from '../relay-billing.js'
import { entitlementSnapshot, startBillingRelay } from './helpers/relay-billing-mock.mjs'
import { png } from './helpers/image-fixtures.mjs'

const PAIR = '1'.repeat(32)
const DEVICE_TOKEN = 'd'.repeat(64)

function deviceFor(transport = 'relay') {
	return {
		tokenId: PAIR, sessionId: 'd1', active: true, transport, peer: {}, disposed: false,
		streams: new Map(), pendingUnsub: new Set(), activityRevision: 0,
	}
}

async function billingHarness(t, options = {}) {
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot(options) })
	const billing = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000 }),
		credentials: () => ({ origin: server.url, desktopToken: DEVICE_TOKEN, routeId: PAIR }),
	})
	await billing.sync(PAIR, { attach: true })
	return { server, billing }
}

async function temporary(t, prefix = 'narwal-billing-') {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

function uploadService() {
	const calls = []
	const record = async args => {
		const chunks = []
		for await (const chunk of args.data) chunks.push(Buffer.from(chunk))
		calls.push({ args, bytes: Buffer.concat(chunks) })
		return { receiptId: `receipt-${calls.length}` }
	}
	return { calls, uploadStream: record, uploadImageStream: record }
}

async function uploadsFixture(t, billing) {
	const dir = await temporary(t)
	const service = uploadService()
	const bridge = {
		store: { dir }, billing, log: { warn() {} },
		ctx: { get: key => key === 'fileUploads' ? service : undefined },
		relayV2: { pairings: { paired: () => true } },
	}
	const uploads = new AttachmentUploads(bridge)
	t.after(() => uploads.close())
	return { uploads, service }
}

async function sendFile(uploads, transport, bytes, { chunk = bytes.length, uploadId = 'u1' } = {}) {
	const call = (action, extra = {}) => uploads.invoke(deviceFor(transport), {
		action, sessionId: 's1', uploadId, ...extra,
	})
	await call('open', { name: 'notes.txt', size: bytes.length })
	for (let offset = 0; offset < bytes.length; offset += chunk) {
		await call('append', { offset, data: bytes.subarray(offset, offset + chunk) })
	}
	return call('finish')
}

async function waitFrame(sent, id) {
	const deadline = Date.now() + 4_000
	while (Date.now() < deadline) {
		const frame = sent.find(item => item.id === id)
		if (frame) return frame
		await new Promise(resolve => setTimeout(resolve, 2))
	}
	return undefined
}

function rpcBridge(billing, extras = {}) {
	const sent = []
	const invoked = []
	const bridge = {
		stopping: false, devices: new Map(), billing, sent, invoked,
		deps: {
			invoke: async request => { invoked.push(request); return { records: [], hasMore: false } },
		},
		send: (_device, frame) => sent.push(frame),
		relayV2: { pairings: { paired: () => true } },
		...extras,
	}
	return bridge
}

test('a stale entitlement revision is refused and the active snapshot is kept', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'pro', revision: 2, limitBytes: 2_000 })
	assert.equal(billing.activation(PAIR).entitlement.entitlementRevision, 2)
	assert.deepEqual(billing.activation(PAIR).capabilities,
		{ businessTransfer: true, relayLocalWeb: true, thumbnailsFree: true, textChatFree: true })
	server.control.setSnapshot(entitlementSnapshot({ plan: 'pro', revision: 1, limitBytes: 2_000 }))
	const kept = await billing.sync(PAIR)
	assert.equal(kept.entitlementRevision, 2)
	assert.equal(billing.activation(PAIR).entitlement.entitlementRevision, 2)
})

test('Relay only ever receives anonymous route/direction/window/operation/bytes metadata', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
	await billing.charge({ pairId: PAIR, direction: 'up', bytes: 40 })
	await billing.charge({ pairId: PAIR, direction: 'down', bytes: 60 })
	const allowed = new Set(['opId', 'routeId', 'reservationId', 'kind', 'direction', 'windowId',
		'entitlementRevision', 'bytes', 'watermark', 'final'])
	const anonymous = server.state.calls.filter(call => call.path.startsWith('/v3/billing/usage/'))
	assert.equal(anonymous.length, 4)
	for (const call of anonymous) {
		for (const key of Object.keys(call.body)) assert.ok(allowed.has(key), `leaked field: ${key}`)
	}
	const text = JSON.stringify(server.state.calls)
	for (const secret of ['notes.txt', 'http://127.0.0.1', 'chat text', 'desktopToken', 'privateKey']) {
		assert.equal(text.includes(secret), false, `Relay must not see ${secret}`)
	}
})

test('the same attachment charges on Relay and stays at zero on LAN/Tailscale', async t => {
	const bytes = Buffer.from('narwal relay metering payload')
	const relay = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
	const relayUploads = await uploadsFixture(t, relay.billing)
	assert.equal((await sendFile(relayUploads.uploads, 'relay', bytes)).receiptId, 'receipt-1')
	assert.equal(relay.billing.usage(PAIR).usedBytes, bytes.length)
	assert.equal(relay.server.state.snapshot.usage.usedBytes, bytes.length)

	for (const transport of ['lan', 'tailscale']) {
		const direct = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
		const fixture = await uploadsFixture(t, direct.billing)
		assert.equal((await sendFile(fixture.uploads, transport, bytes)).receiptId, 'receipt-1')
		assert.equal(direct.billing.usage(PAIR).usedBytes, 0, `${transport} must never meter business bytes`)
		assert.equal(direct.server.state.calls.some(call => call.path.startsWith('/v3/billing/usage/')), false)
	}
})

test('resume replay and duplicate settlement never double-charge', async t => {
	const bytes = Buffer.from('0123456789abcdefghij')
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
	const { uploads } = await uploadsFixture(t, billing)
	const call = (action, extra = {}) => uploads.invoke(deviceFor('relay'), { action, sessionId: 's1', uploadId: 'u1', ...extra })
	await call('open', { name: 'resume.txt', size: bytes.length })
	await call('append', { offset: 0, data: bytes.subarray(0, 10) })
	assert.equal(billing.usage(PAIR).usedBytes, 10)
	/* 续传重放：同一 offset/同一内容只回到原进度，不再扣量。 */
	const replay = await call('append', { offset: 0, data: bytes.subarray(0, 10) })
	assert.equal(replay.offset, 10)
	assert.equal(billing.usage(PAIR).usedBytes, 10)
	await call('append', { offset: 10, data: bytes.subarray(10) })
	await call('finish')
	assert.equal(billing.usage(PAIR).usedBytes, bytes.length)
	assert.equal(server.state.snapshot.usage.usedBytes, bytes.length)
})

test('quota exhaustion returns resetsAt/used/limit/plan but text chat keeps working', async t => {
	const server = await startBillingRelay(t, { snapshot: entitlementSnapshot({ plan: 'plus', limitBytes: 8 }) })
	const billing = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000 }),
		credentials: () => ({ origin: server.url, desktopToken: DEVICE_TOKEN, routeId: PAIR }),
	})
	await billing.sync(PAIR, { attach: true })
	const { uploads } = await uploadsFixture(t, billing)
	const bytes = Buffer.from('this upload is far too large')
	await assert.rejects(uploads.invoke(deviceFor('relay'), {
		action: 'open', sessionId: 's1', uploadId: 'u1', name: 'large.bin', size: bytes.length,
	}), error => {
		assert.equal(error.code, 'narwal/business-quota-exhausted')
		assert.deepEqual(error.details, {
			windowId: server.state.snapshot.usage.windowId,
			resetsAt: Date.parse(server.state.snapshot.usage.resetsAt),
			usedBytes: 0, limitBytes: 8, plan: 'plus',
		})
		return true
	})

	const bridge = rpcBridge(billing)
	const device = deviceFor('relay')
	handleDeviceFrame(bridge, device, { id: 'i1', ns: 'session', method: 'list', args: {} })
	const frame = await waitFrame(bridge.sent, 'i1')
	assert.equal(frame?.ok, true, 'text/agent RPCs must not be blocked by a spent business quota')
})

test('an unavailable or expired ledger pauses commercial bytes, never text or direct transfers', async t => {
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: 5_000 })
	server.control.reject.set('/v3/billing/usage/reserve', { status: 503, error: 'unavailable' })
	const { uploads } = await uploadsFixture(t, billing)
	const bytes = Buffer.from('metered payload')
	await assert.rejects(uploads.invoke(deviceFor('relay'), {
		action: 'open', sessionId: 's1', uploadId: 'u1', name: 'notes.txt', size: bytes.length,
	}), error => {
		assert.equal(error.code, 'narwal/billing-unavailable')
		assert.equal(error.details.reason, 'ledger-unreachable')
		return true
	})
	/* 同一台桌面的 LAN 直传不经过计费，照常成功。 */
	const direct = await uploadsFixture(t, billing)
	await sendFile(direct.uploads, 'lan', bytes)
	assert.equal(billing.usage(PAIR).usedBytes, 0)
	const bridge = rpcBridge(billing)
	handleDeviceFrame(bridge, deviceFor('relay'), { id: 'i1', ns: 'session', method: 'list', args: {} })
	assert.equal((await waitFrame(bridge.sent, 'i1'))?.ok, true)

	/* 授权过期同样只暂停商业传输。 */
	const expired = entitlementSnapshot({ plan: 'plus', revision: 2, limitBytes: 5_000 })
	expired.entitlementEndsAt = Date.now() - 1_000
	server.control.setSnapshot(expired)
	await billing.sync(PAIR)
	await assert.rejects(billing.reserve({ pairId: PAIR, direction: 'up', bytes: 1 }), error => {
		assert.equal(error.code, 'narwal/billing-unavailable')
		assert.equal(error.details.reason, 'entitlement-expired')
		return true
	})
})

test('original artifacts charge by content bytes while default 640px thumbnails stay free', async t => {
	const dir = await temporary(t)
	const blob = Buffer.alloc(2_048, 7)
	await writeFile(join(dir, 'blob.bin'), blob)
	await writeFile(join(dir, 'shot.png'), png({ width: 64, height: 40 }))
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
	const pngBytes = png({ width: 640, height: 480 })
	const thumbnails = new ArtifactThumbnails({
		engine: { available: true, transform: async () => ({ bytes: pngBytes, mimeType: 'image/png', width: 640, height: 480 }) },
	})
	t.after(() => thumbnails.close())
	const { server, billing } = await billingHarness(t, { plan: 'plus', limitBytes: blob.length * 2 + 48 })
	const bridge = rpcBridge(billing, {
		ctx: {
			get(key) {
				if (key === 'fs') return fs
				if (key === 'sessions') return { get: () => ({ header: { cwd: dir } }) }
				if (key === 'sessionQuery') return { observeSession: async () => ({ events: [], [Symbol.dispose]() {} }) }
			},
		},
		artifacts: { thumbnails },
	})
	const device = deviceFor('relay')
	const call = async request => {
		const before = bridge.sent.length
		handleDeviceFrame(bridge, device, request)
		const deadline = Date.now() + 4_000
		while (Date.now() < deadline) {
			const frame = bridge.sent.slice(before).find(item => item.id === request.id)
			if (frame) return frame
			await new Promise(resolve => setTimeout(resolve, 2))
		}
		return undefined
	}
	const ref = { kind: 'path', path: 'blob.bin' }
	const meta = await call({ id: 'i1', ns: 'narwal', method: 'getArtifact', args: { sessionId: 's1', ref } })
	assert.equal(meta.ok, true, JSON.stringify(meta.error))
	assert.equal(billing.usage(PAIR).usedBytes, 0, 'metadata alone has no business bytes')

	const binary = await call({ id: 'i2', ns: 'narwal', method: 'readArtifact',
		args: { sessionId: 's1', ref, offset: 0, length: blob.length, version: meta.value.version, encoding: 'binary' } })
	assert.equal(binary.ok, true)
	assert.deepEqual(binary.value.data, blob)
	assert.equal(billing.usage(PAIR).usedBytes, blob.length, 'binary original charges content bytes')

	const json = await call({ id: 'i3', ns: 'narwal', method: 'readArtifact',
		args: { sessionId: 's1', ref, offset: 0, length: blob.length, version: meta.value.version } })
	assert.equal(json.ok, true)
	assert.equal(Buffer.from(json.value.data, 'base64').length, blob.length)
	assert.equal(billing.usage(PAIR).usedBytes, blob.length * 2, 'JSON base64 also charges decoded content bytes')

	/* 尾块按实际剩余 48 字节预约：若仍按请求的 256 字节预约，这里会因总额度不足被误拒。 */
	const tail = await call({ id: 'i6', ns: 'narwal', method: 'readArtifact', args: {
		sessionId: 's1', ref, offset: blob.length - 48, length: 256, version: meta.value.version, encoding: 'binary',
	} })
	assert.equal(tail.ok, true, JSON.stringify(tail.error))
	assert.equal(tail.value.data.length, 48)
	assert.equal(billing.usage(PAIR).usedBytes, blob.length * 2 + 48)

	const thumbRef = { kind: 'path', path: 'shot.png' }
	const thumb = await call({ id: 'i4', ns: 'narwal', method: 'getArtifact', args: { sessionId: 's1', ref: thumbRef, variant: 'thumbnail' } })
	assert.equal(thumb.ok, true)
	assert.equal(thumb.value.maxEdge, 640)
	const read = await call({ id: 'i5', ns: 'narwal', method: 'readArtifact', args: {
		sessionId: 's1', ref: thumbRef, variant: 'thumbnail', offset: 0, length: 64,
		version: thumb.value.version, variantVersion: thumb.value.variantVersion, encoding: 'binary',
	} })
	assert.equal(read.ok, true)
	assert.equal(billing.usage(PAIR).usedBytes, blob.length * 2 + 48, '640px thumbnails are never metered')
	assert.equal(server.state.snapshot.usage.usedBytes, blob.length * 2 + 48)
})

test('commercial Relay rejects the resumable bypass and inline prompt file data', async t => {
	const { billing } = await billingHarness(t, { plan: 'pro', limitBytes: 10_000 })
	const bridge = rpcBridge(billing)
	const device = deviceFor('relay')
	handleDeviceFrame(bridge, device, { id: 'i1', ns: 'fileUploads', method: 'upload', args: { name: 'bypass.bin' } })
	const bypass = await waitFrame(bridge.sent, 'i1')
	assert.equal(bypass.ok, false)
	assert.equal(bypass.error.code, 'narwal/upload-unavailable')
	assert.equal(bypass.error.details.reason, 'metered-upload-required')
	assert.equal(bridge.invoked.length, 0, 'the host upload service must never be reached')

	const inline = { messages: [{ content: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(4_096) } }] }] }
	handleDeviceFrame(bridge, device, { id: 'i2', ns: 'session', method: 'send', args: inline })
	const blocked = await waitFrame(bridge.sent, 'i2')
	assert.equal(blocked.ok, false)
	assert.equal(blocked.error.details.reason, 'inline-file-data')
	assert.equal(bridge.invoked.length, 0)

	const direct = deviceFor('lan')
	const local = rpcBridge(billing)
	handleDeviceFrame(local, direct, { id: 'i3', ns: 'fileUploads', method: 'upload', args: { name: 'direct.bin' } })
	assert.equal((await waitFrame(local.sent, 'i3')).ok, true, 'LAN/Tailscale keeps the legacy upload path')
})
