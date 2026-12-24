import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createRemoteTerminalManager } from '../remote-terminal.js'
import { createRemoteTerminalPanel, TERMINAL_PANEL_BASE } from '../remote-terminal-panel.js'

function makeFakeSubprocess() {
	const spawns = []
	return {
		spawns,
		subprocess: {
			terminalEnvironment: async () => ({ defaultShell: '/bin/sh', env: {} }),
			resolveExecutable: async shell => shell,
			spawnTerminal: async opts => {
				let resolveDone
				const done = new Promise(resolve => { resolveDone = resolve })
				const resizes = []
				const writes = []
				const record = { opts, resizes, writes, terminated: false }
				spawns.push(record)
				async function* output() {
					yield Buffer.from('ready> ')
					await done
				}
				return {
					output: output(),
					done,
					write: async data => { writes.push(data) },
					resize: async (cols, rows) => { resizes.push({ cols, rows }) },
					terminate: async () => {
						record.terminated = true
						resolveDone({ exitCode: 0 })
					},
				}
			},
		},
	}
}

function makeMockRes() {
	let statusCode = 0
	let headers = {}
	let body = ''
	const listeners = new Map()
	return {
		writableEnded: false,
		destroyed: false,
		get statusCode() { return statusCode },
		get headers() { return headers },
		get body() { return body },
		json() { return JSON.parse(body || '{}') },
		writeHead(code, hdrs = {}) { statusCode = code; headers = hdrs },
		flushHeaders() {},
		write(chunk) { body += String(chunk); return true },
		end(chunk = '') {
			body += String(chunk)
			this.writableEnded = true
			for (const fn of listeners.get('close') ?? []) fn()
		},
		once(event, fn) {
			if (!listeners.has(event)) listeners.set(event, [])
			listeners.get(event).push(fn)
		},
	}
}

test('remote terminal enforces remote-width-first lock, offline desktop expand, and auto-reclaim on reconnect', async t => {
	const stateDir = mkdtempSync(join(tmpdir(), 'narwal-term-panel-'))
	t.after(() => rmSync(stateDir, { recursive: true, force: true }))

	const viewers = new Map()
	const metaEvents = []
	const fake = makeFakeSubprocess()
	const ctx = { get: name => (name === 'subprocess' ? fake.subprocess : undefined) }
	const manager = createRemoteTerminalManager(
		ctx,
		() => {},
		evt => metaEvents.push(evt),
		{ stateDir, getRemoteViewerCount: id => viewers.get(id) ?? 0 },
	)
	t.after(() => manager.close())

	// Remote opens at 54×29
	const opened = await manager.invoke('openRemoteTerminal', { cols: 54, rows: 29, workspaceId: 'ws-narwal' })
	const id = opened.terminal.id
	assert.equal(opened.terminal.remoteCols, 54)
	assert.equal(opened.terminal.remoteRows, 29)
	assert.equal(opened.terminal.sizeSource, 'remote')

	// Phone actively viewing -> desktop expand must be blocked
	viewers.set(id, 1)
	const blocked = await manager.resizeFromDesktop(id, { mode: 'desktop', cols: 120, rows: 34 })
	assert.equal(blocked.resized, false)
	assert.equal(blocked.lockedByRemote, true)
	assert.equal(blocked.terminal.cols, 54)
	assert.equal(blocked.terminal.rows, 29)
	assert.equal(fake.spawns[0].resizes.length, 0)

	// Phone goes offline -> desktop can temporarily expand while preserving remoteCols/remoteRows
	viewers.set(id, 0)
	const expanded = await manager.resizeFromDesktop(id, { mode: 'desktop', cols: 112, rows: 32 })
	assert.equal(expanded.resized, true)
	assert.equal(expanded.lockedByRemote, false)
	assert.equal(expanded.terminal.cols, 112)
	assert.equal(expanded.terminal.rows, 32)
	assert.equal(expanded.terminal.remoteCols, 54)
	assert.equal(expanded.terminal.remoteRows, 29)
	assert.equal(expanded.terminal.sizeSource, 'desktop')
	assert.deepEqual(fake.spawns[0].resizes.at(-1), { cols: 112, rows: 32 })

	// Phone reconnects -> PTY automatically reclaims remoteCols×remoteRows and emits remote-reclaimed
	viewers.set(id, 1)
	await manager.notifyRemoteViewersChanged(id)
	const reclaimedEvent = metaEvents.find(evt => evt.reason === 'remote-reclaimed')
	assert.ok(reclaimedEvent, 'expected remote-reclaimed meta event')
	assert.equal(reclaimedEvent.terminal.cols, 54)
	assert.equal(reclaimedEvent.terminal.rows, 29)
	assert.equal(reclaimedEvent.terminal.sizeSource, 'remote')
	assert.deepEqual(fake.spawns[0].resizes.at(-1), { cols: 54, rows: 29 })

	// openForDesktop inherits lastKnownRemoteSize (54×29)
	const fromDesktop = await manager.openForDesktop({ workspaceId: 'ws-narwal' })
	assert.equal(fromDesktop.terminal.cols, 54)
	assert.equal(fromDesktop.terminal.rows, 29)
	assert.equal(fromDesktop.terminal.remoteCols, 54)
	assert.equal(fromDesktop.terminal.remoteRows, 29)
	assert.equal(fromDesktop.terminal.sizeSource, 'remote')
})

test('remote terminal local panel HTTP route rejects non-loopback and unauthorized requests', async t => {
	const stateDir = mkdtempSync(join(tmpdir(), 'narwal-term-http-'))
	t.after(() => rmSync(stateDir, { recursive: true, force: true }))

	const fake = makeFakeSubprocess()
	const ctx = { get: name => (name === 'subprocess' ? fake.subprocess : undefined) }
	const manager = createRemoteTerminalManager(ctx, () => {}, () => {}, { stateDir })
	t.after(() => manager.close())

	const browserPeer = { kind: 'browser' }
	const panel = createRemoteTerminalPanel({
		remoteTerminal: manager,
		authorize: () => ({
			connection: {
				browserPeer,
				admit: req => (req.headers?.['x-auth'] === 'ok'
					? { peer: browserPeer }
					: { rejection: 403 }),
			},
		}),
	})
	t.after(() => panel.close())

	// Unauthorized without peer
	const resUnauth = makeMockRes()
	await panel.handler(
		{ method: 'GET', url: `${TERMINAL_PANEL_BASE}/sessions`, headers: {}, socket: { remoteAddress: '127.0.0.1' } },
		resUnauth,
	)
	assert.equal(resUnauth.statusCode, 403)

	// Non-loopback rejected even when peer is provided
	const resRemote = makeMockRes()
	await panel.handler(
		{ method: 'GET', url: `${TERMINAL_PANEL_BASE}/sessions`, headers: {}, socket: { remoteAddress: '192.168.1.50' } },
		resRemote,
		{ kind: 'admitted' },
	)
	assert.equal(resRemote.statusCode, 403)

	// Loopback + authorized succeeds
	const resOk = makeMockRes()
	await panel.handler(
		{ method: 'GET', url: `${TERMINAL_PANEL_BASE}/sessions`, headers: { 'x-auth': 'ok' }, socket: { remoteAddress: '127.0.0.1' } },
		resOk,
	)
	assert.equal(resOk.statusCode, 200)
	assert.deepEqual(resOk.json(), { terminals: [] })
})

test('SSE session replay tags chunks with replay:true, emits replay-end, and resets stale TUI modes on revive', async t => {
	const stateDir = mkdtempSync(join(tmpdir(), 'narwal-term-replay-'))
	t.after(() => rmSync(stateDir, { recursive: true, force: true }))

	const { writeFileSync, mkdirSync } = await import('node:fs')
	const id = 'term-replay-0001'
	mkdirSync(join(stateDir, 'terminal-history'), { recursive: true })
	writeFileSync(join(stateDir, 'remote-terminals-resume.json'), JSON.stringify({
		version: 1,
		terminals: [{ id, workspaceId: 'ws-1', title: 'Test', cwd: '/tmp', remoteCols: 52, remoteRows: 28, createdAt: 1, updatedAt: 2 }],
	}))
	writeFileSync(join(stateDir, 'terminal-history', `${id}.log`), 'old output\x1b[?1003h\x1b[?1006h')

	const fake = makeFakeSubprocess()
	const ctx = { get: name => (name === 'subprocess' ? fake.subprocess : undefined) }
	const manager = createRemoteTerminalManager(ctx, () => {}, () => {}, { stateDir })
	t.after(() => manager.close())

	const revived = await manager.reviveForDesktop(id)
	assert.equal(revived.terminal.state, 'running')
	const replayed = manager.readForDesktop(id, 0).chunks.map(c => c.data).join('')
	assert.ok(replayed.includes('\x1b[?1003l') && replayed.includes('\x1b[?1006l'), 'revived history must reset stale mouse modes')
	assert.ok(replayed.includes('\x1b[?1004l'), 'revived history must reset focus reporting')

	const panel = createRemoteTerminalPanel({ remoteTerminal: manager })
	t.after(() => panel.close())
	const sseRes = makeMockRes()
	await panel.handler(
		{ method: 'GET', url: `${TERMINAL_PANEL_BASE}/sessions/${id}/events`, headers: {}, socket: { remoteAddress: '127.0.0.1' } },
		sseRes,
		{ kind: 'admitted' },
	)
	assert.equal(sseRes.statusCode, 200)
	assert.match(sseRes.body, /event: output\ndata: .*"replay":true/)
	assert.match(sseRes.body, /event: replay-end\ndata: \{"seq":\d+\}/)
})
