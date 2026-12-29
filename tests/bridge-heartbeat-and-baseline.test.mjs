import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { maidHostFixture } from './helpers/maid-host-fixture.mjs'

const PROFILE_HOME = mkdtempSync(join(tmpdir(), 'narwal-hb-baseline-'))
process.env.NARWAL_PROFILE_HOME = PROFILE_HOME
after(() => { rmSync(PROFILE_HOME, { recursive: true, force: true }) })

async function freePort() {
	const server = createServer()
	await new Promise(done => server.listen(0, '127.0.0.1', done))
	const { port } = server.address()
	await new Promise(done => server.close(done))
	return port
}

function makeFakeSocket(initialInboundAt = Date.now()) {
	const socket = new EventEmitter()
	socket.lastInboundAt = initialInboundAt
	socket.sent = []
	socket.pings = 0
	socket.terminated = false
	socket.closed = false
	socket.send = (data, cb) => {
		socket.sent.push(typeof data === 'string' ? JSON.parse(data) : data)
		cb?.()
	}
	socket.ping = () => { socket.pings += 1 }
	socket.terminate = () => { socket.terminated = true }
	socket.close = () => { socket.closed = true }
	return socket
}

test('setDeviceActive pushes session-read baseline on false->true transition only when items exist', async t => {
	const port = await freePort()
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	const handle = await start(maid.ctx, { ...maid.config, port }, { ...maid.runtime, ws, updates: null })
	t.after(() => handle.stop())

	const { bridge } = handle
	const baselineItems = [
		{ sessionId: 's1', completedTurn: 3, failed: false, readTurn: 3, manualUnread: false },
	]
	bridge.sessionReadSync = {
		snapshot: () => ({ available: true, items: baselineItems }),
		close: () => {},
	}

	const socket = makeFakeSocket()
	const device = {
		socket,
		peer: {},
		tokenId: 'pair-1',
		sessionId: 'sess-baseline',
		active: false,
		activityRevision: 0,
		streams: new Map(),
		pendingUnsub: new Set(),
		terminalSubscriptions: new Map(),
		disposed: false,
	}
	bridge.devices.set(device.sessionId, device)

	bridge.setDeviceActive(device, 'r1', true)
	assert.deepEqual(
		socket.sent.map(f => f.event ?? (f.ok ? 'reply-ok' : 'reply-err')),
		['reply-ok', 'narwal/active', 'narwal/session-read'],
	)
	assert.deepEqual(socket.sent[2], {
		event: 'narwal/session-read',
		payload: { type: 'baseline', items: baselineItems },
	})

	// Repeated active=true (changed === false) must not re-send baseline.
	socket.sent.length = 0
	bridge.setDeviceActive(device, 'r2', true)
	assert.deepEqual(socket.sent.map(f => f.event ?? (f.ok ? 'reply-ok' : 'reply-err')), ['reply-ok'])

	// Empty items must not emit an empty baseline event.
	bridge.setDeviceActive(device, 'r3', false)
	socket.sent.length = 0
	bridge.sessionReadSync = { snapshot: () => ({ available: true, items: [] }), close: () => {} }
	bridge.setDeviceActive(device, 'r4', true)
	assert.deepEqual(
		socket.sent.map(f => f.event ?? (f.ok ? 'reply-ok' : 'reply-err')),
		['reply-ok', 'narwal/active'],
	)

	// Unavailable sessionReadSync must not emit baseline event.
	bridge.setDeviceActive(device, 'r5', false)
	socket.sent.length = 0
	bridge.sessionReadSync = { snapshot: () => ({ available: false, items: baselineItems }), close: () => {} }
	bridge.setDeviceActive(device, 'r6', true)
	assert.deepEqual(
		socket.sent.map(f => f.event ?? (f.ok ? 'reply-ok' : 'reply-err')),
		['reply-ok', 'narwal/active'],
	)
})

test('heartbeatTick resets aliveFails on inbound activity and never stacks duplicate pong listeners', async t => {
	const port = await freePort()
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const maid = await maidHostFixture(t)
	const handle = await start(maid.ctx, { ...maid.config, port }, { ...maid.runtime, ws, updates: null })
	t.after(() => handle.stop())

	const { bridge } = handle
	const t0 = 1_000_000
	const socket = makeFakeSocket(t0)
	const device = {
		socket,
		peer: {},
		tokenId: 'pair-2',
		sessionId: 'sess-hb',
		active: true,
		activityRevision: 0,
		streams: new Map(),
		pendingUnsub: new Set(),
		terminalSubscriptions: new Map(),
		connectedAt: t0,
		lastInboundAt: t0,
		disposed: false,
	}
	bridge.devices.set(device.sessionId, device)

	// Tick 1: establishes baseline without failing immediately beyond 1.
	bridge.heartbeatTick()
	assert.equal(bridge.aliveFails.get(device.sessionId), 1)
	assert.equal(socket.listenerCount('pong'), 1)
	assert.equal(socket.pings, 1)
	assert.equal(socket.terminated, false)

	// Tick 2: still silent -> fails=2, still only ONE pong listener attached.
	bridge.heartbeatTick()
	assert.equal(bridge.aliveFails.get(device.sessionId), 2)
	assert.equal(socket.listenerCount('pong'), 1)
	assert.equal(socket.pings, 2)
	assert.equal(socket.terminated, false)

	// Inbound activity arrives via socket.lastInboundAt (e.g. compact heartbeat ping).
	socket.lastInboundAt = t0 + 35_000
	bridge.heartbeatTick()
	assert.equal(bridge.aliveFails.get(device.sessionId), 0)
	assert.equal(socket.listenerCount('pong'), 1)
	assert.equal(socket.terminated, false)

	// Inbound activity arrives via device.lastInboundAt (e.g. raw ws message).
	device.lastInboundAt = t0 + 65_000
	bridge.heartbeatTick()
	assert.equal(bridge.aliveFails.get(device.sessionId), 0)
	assert.equal(socket.listenerCount('pong'), 1)
	assert.equal(socket.terminated, false)

	// Real pong clears listener and resets fails.
	socket.emit('pong')
	assert.equal(socket.listenerCount('pong'), 0)
	assert.equal(bridge.aliveFails.get(device.sessionId), 0)

	// 3 consecutive silent ticks terminate the socket and clean up listeners/maps.
	bridge.heartbeatTick()
	assert.equal(bridge.aliveFails.get(device.sessionId), 1)
	assert.equal(socket.listenerCount('pong'), 1)
	bridge.heartbeatTick()
	assert.equal(bridge.aliveFails.get(device.sessionId), 2)
	assert.equal(socket.listenerCount('pong'), 1)
	bridge.heartbeatTick()
	assert.equal(socket.terminated, true)
	assert.equal(socket.listenerCount('pong'), 0)
	assert.equal(bridge.aliveLastInbound.has(device.sessionId), false)
	assert.equal(bridge.alivePongPending.has(device.sessionId), false)
})
