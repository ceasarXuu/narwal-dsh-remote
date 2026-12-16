import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { handleDeviceFrame } from '../bridge-rpc.js'
import { workspaceFollowFilter, workspaceRevision } from '../workspace-follow-revision.js'

const settle = () => new Promise(resolve => setImmediate(resolve))

async function openWorkspaceFollow(t, args = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-ws-rev-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const queue = []
	let notify
	const iterator = {
		async next() {
			if (queue.length) return { value: queue.shift(), done: false }
			return await new Promise(resolve => {
				notify = resolve
			})
		},
		async return() {
			return { value: undefined, done: true }
		},
	}
	const feed = {
		push(value) {
			if (notify) {
				const resolve = notify
				notify = undefined
				resolve({ value, done: false })
			} else {
				queue.push(value)
			}
		},
	}
	const calls = []
	const sent = []
	const bridge = {
		stopping: false,
		devices: new Map(),
		deps: {
			async stream({ namespace, method, args: forwardedArgs }) {
				calls.push({ namespace, method, args: forwardedArgs })
				return { [Symbol.asyncIterator]: () => iterator, dispose() {} }
			},
		},
		send(_device, frame) {
			sent.push(frame)
		},
		disposeStream() {},
	}
	const device = {
		sessionId: 'sess-1',
		active: true,
		activityRevision: 0,
		disposed: false,
		peer: {},
		streams: new Map(),
		pendingUnsub: new Set(),
	}
	bridge.devices.set(device.sessionId, device)
	handleDeviceFrame(bridge, device, JSON.stringify({
		id: 's1',
		ns: 'workspace',
		method: 'follow',
		stream: true,
		args,
	}))
	await settle()
	return { bridge, device, calls, sent, feed }
}

test('workspaceFollowFilter attaches revision on baseline and returns unchanged on matching knownRevision', async t => {
	const baseline = {
		items: [{ workspaceId: 'ws-1', title: 'App', path: '/tmp/app', createdAt: '2026-01-01T00:00:00Z', sessionIds: ['a'] }],
		archivedSessionIds: [],
	}
	const expectedRevision = workspaceRevision(baseline)
	assert.ok(typeof expectedRevision === 'string' && expectedRevision.length > 0)

	// First connect without knownRevision -> baseline carries revision, narwalWorkspace stripped from host call
	const first = await openWorkspaceFollow(t, { narwalWorkspace: { version: 1 } })
	assert.equal(first.calls.length, 1)
	assert.deepEqual(first.calls[0].args, {})
	first.feed.push({ type: 'baseline', value: baseline })
	await settle()
	const firstFrame = first.sent.find(frame => frame.item)
	assert.equal(firstFrame.item.type, 'baseline')
	assert.equal(firstFrame.item.revision, expectedRevision)
	assert.deepEqual(firstFrame.item.value, baseline)

	// Reconnect with matching knownRevision -> emits unchanged frame
	const second = await openWorkspaceFollow(t, { narwalWorkspace: { version: 1, knownRevision: expectedRevision } })
	second.feed.push({ type: 'baseline', value: baseline })
	await settle()
	const secondFrame = second.sent.find(frame => frame.item)
	assert.deepEqual(secondFrame.item, { type: 'unchanged', revision: expectedRevision })

	// Reconnect with stale knownRevision -> emits full baseline + new revision
	const stale = await openWorkspaceFollow(t, { narwalWorkspace: { version: 1, knownRevision: 'outdated-rev' } })
	stale.feed.push({ type: 'baseline', value: baseline })
	await settle()
	const staleFrame = stale.sent.find(frame => frame.item)
	assert.equal(staleFrame.item.type, 'baseline')
	assert.equal(staleFrame.item.revision, expectedRevision)
})

test('replace frame attaches new revision while legacy callers without narwalWorkspace get unmodified frames', async t => {
	const v1 = { items: [{ workspaceId: 'w1', title: 'One', path: '/one', createdAt: '2026-01-01T00:00:00Z', sessionIds: [] }], archivedSessionIds: [] }
	const v2 = { items: [{ workspaceId: 'w1', title: 'Two', path: '/two', createdAt: '2026-01-01T00:00:00Z', sessionIds: ['x'] }], archivedSessionIds: [] }

	const modern = await openWorkspaceFollow(t, { narwalWorkspace: { version: 1 } })
	modern.feed.push({ type: 'baseline', value: v1 })
	modern.feed.push({ type: 'replace', value: v2 })
	modern.feed.push({ type: 'upsert', workspace: { workspaceId: 'w2', title: 'New', path: '/new', createdAt: '2026-01-02T00:00:00Z', sessionIds: [] } })
	await settle()
	const modernItems = modern.sent.filter(f => f.item).map(f => f.item)
	assert.equal(modernItems[0].revision, workspaceRevision(v1))
	assert.equal(modernItems[1].type, 'replace')
	assert.equal(modernItems[1].revision, workspaceRevision(v2))
	assert.equal(modernItems[2].type, 'upsert')
	assert.equal(Object.hasOwn(modernItems[2], 'revision'), false)

	// Legacy client without narwalWorkspace
	const legacy = await openWorkspaceFollow(t, {})
	legacy.feed.push({ type: 'baseline', value: v1 })
	await settle()
	const legacyFrame = legacy.sent.find(f => f.item)
	assert.equal(legacyFrame.item.type, 'baseline')
	assert.equal(Object.hasOwn(legacyFrame.item, 'revision'), false)

	assert.equal(workspaceFollowFilter(null), undefined)
})
