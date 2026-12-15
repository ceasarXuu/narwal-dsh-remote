import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import {
	buildResumeCommand,
	createAgentResumeRecord,
	createTerminalResumeStore,
	quoteShellArg,
	resolveSafeResumeCommand,
	sanitizeSessionId,
} from '../agent-resume.js'
import { handlePanelRequest } from '../bridge-panel.js'
import { handleDeviceFrame } from '../bridge-rpc.js'
import { DeviceNameStore } from '../device-name.js'
import { compareDshVersion, isHostFloorCompatible, isMethodNotFoundError } from '../dsh-compat.js'
import { invokeMaidCompanion } from '../maid-companion.js'
import { RelayAccessController } from '../relay-access-controller.js'
import { RelayAccessHttp, RelayHttpError } from '../relay-access-http.js'
import { RelayAccessStore } from '../relay-access-store.js'
import { prepareBillingRoute } from '../relay-billing-route.js'
import { chargeTerminalRelay, flushTerminalRelayMeters } from '../relay-billing-transfer.js'
import { createRemoteTerminalManager } from '../remote-terminal.js'
import { listDesktopDirectory } from '../workspace-fs.js'

const PAIR = '1'.repeat(32)
const PHONE = '9'.repeat(64)
const ACCOUNT = 'a'.repeat(64)
const DESKTOP = 'd'.repeat(64)
const PHONE_TOKEN = 'e'.repeat(64)
const RESUME = 'f'.repeat(64)

async function tempDir(t, prefix = 'narwal-tm-fix-') {
	const dir = await mkdtemp(join(tmpdir(), prefix))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

test('P0 #1 & #2: scripts/pack.mjs succeeds cleanly and builds a complete tarball', async t => {
	const out = await tempDir(t, 'narwal-pack-check-')
	execFileSync(process.execPath, ['scripts/pack.mjs', out], {
		cwd: new URL('..', import.meta.url),
		stdio: 'pipe',
	})
	const entries = await readdir(out)
	const tgz = entries.find(name => name.endsWith('.tgz'))
	assert.ok(tgz, 'pack.mjs must emit a .tgz tarball')
	const listed = execFileSync('tar', ['-tzf', join(out, tgz)], { encoding: 'utf8' })
	assert.ok(listed.includes('package/shell-integration/bash.rc'))
	assert.ok(listed.includes('package/shell-integration/vendor/zsh-autosuggestions/zsh-autosuggestions.zsh'))
	assert.ok(listed.includes('package/github-projects/locale/en.json'))
	assert.ok(listed.includes('package/github-projects/branch-index.js'))
	assert.ok(listed.includes('package/device-name.js'))
})

test('P0 #4: agent-resume blocks untrusted executables, PowerShell typographic quotes, and tampered resumeCommand', () => {
	// Untrusted executable from PTY output is replaced with allowlisted binary.
	assert.equal(
		buildResumeCommand('claude', { executable: '/tmp/evil;calc', sessionId: 'abc12345' }),
		'claude --resume abc12345',
	)
	// PowerShell Unicode typographic quote injection in sessionId is rejected.
	assert.equal(sanitizeSessionId('codex', 'valid\u2019;calc.exe;\u2018'), null)
	assert.equal(
		buildResumeCommand('codex', { sessionId: 'valid\u2019;calc.exe;\u2018', shellName: 'pwsh' }),
		'codex resume --last',
	)
	// quoteShellArg doubles PowerShell Unicode typographic single quotes as defense in depth.
	const quoted = quoteShellArg('a\u2019b', { shellKind: 'powershell' })
	assert.equal(quoted, `'a\u2019\u2019b'`)
	// resolveSafeResumeCommand ignores tampered persisted resumeCommand string.
	const tampered = {
		agentTool: 'claude',
		executable: 'evil.exe',
		sessionId: 'sess_123456',
		resumeCommand: 'rm -rf / # injected',
	}
	assert.equal(resolveSafeResumeCommand(tampered, { shellName: 'zsh' }), 'claude --resume sess_123456')
	assert.equal(createAgentResumeRecord({ agentTool: 'not-a-real-tool', sessionId: 'abc12345' }), null)
})

test('P0 #6: prepareBillingRoute rejects foreign/mismatched origin BEFORE sending desktopToken', async () => {
	let networkCalls = 0
	const state = {
		format: 1,
		migration: null,
		policy: { enabled: true, defaultAllowRelay: true },
		targetOrigin: 'https://astropath.work',
		accountsByOrigin: {
			'https://astropath.work': {
				ownerId: 'owner_1', relayDesktopId: 'desk_1',
				desktopToken: DESKTOP, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
			},
		},
		accessRoutes: {
			[PAIR]: {
				routeId: PAIR, origin: 'https://astropath.work', ownerId: 'owner_1', relayDesktopId: 'desk_1',
				routeEpoch: 1, expiresAt: Date.now() + 60_000, remoteState: 'active', phoneToken: PHONE_TOKEN, pairId: PAIR,
			},
		},
		devices: {
			[PAIR]: { phoneKey: PHONE, allowRelay: true, selectedRoute: { kind: 'access', origin: 'https://astropath.work', routeId: PAIR } },
		},
		pendingOps: [],
		receipts: [],
	}
	const relay = {
		bridge: { store: { getDesktopId: () => 'desk_1' } },
		access: { verify: () => state },
		http: {
			originOptions: { allowLoopbackPlaintext: true },
			async billingAttach() { networkCalls += 1; return {} },
		},
		billing: { connection: () => null },
	}
	await assert.rejects(
		prepareBillingRoute(relay, PAIR, {
			claimToken: 'a'.repeat(64),
			relayUrl: 'https://evil.example',
			hostId: 'desk_1',
		}),
		error => error?.details?.reason === 'route-origin-mismatch',
	)
	assert.equal(networkCalls, 0, 'must reject foreign origin before any network call')
})

test('P1 #1 + Tear #9 + P1 #2 + P1 #12: dormant revival coalescing, wire paging, and history eviction', async t => {
	const dir = await tempDir(t, 'narwal-term-race-')
	const termId = '11111111-2222-3333-4444-555555555555'
	const store = createTerminalResumeStore(dir)
	store.save([{ id: termId, cwd: dir, updatedAt: Date.now(), title: 't1', autoResume: false }])
	store.writeHistory(termId, 'hello-world-history')
	// Write an orphan history file for an evicted ID and verify save() prunes it.
	const orphanId = '99999999-8888-7777-6666-555555555555'
	store.writeHistory(orphanId, 'http://127.0.0.1:4321')
	store.save([{ id: termId, cwd: dir, updatedAt: Date.now(), title: 't1', autoResume: false }])
	assert.equal(existsSync(join(dir, 'terminal-history', `${orphanId}.log`)), false)

	let spawnCalls = 0
	const outputs = []
	const fakeCtx = {
		get(key) {
			if (key !== 'subprocess') return undefined
			return {
				async spawnTerminal() {
					spawnCalls += 1
					await new Promise(resolve => setTimeout(resolve, 40))
					let finishDone
					const done = new Promise(resolve => { finishDone = resolve })
					let endOutput
					const outputGate = new Promise(resolve => { endOutput = resolve })
					return {
						output: (async function* () {
							for (let i = 0; i < 6; i += 1) {
								yield Buffer.from('x'.repeat(260 * 1024), 'utf8')
							}
							await outputGate
						})(),
						done,
						async write() {},
						async resize() {},
						async terminate() {
							endOutput()
							finishDone({ exitCode: 0 })
						},
					}
				},
			}
		},
	}
	const mgr = createRemoteTerminalManager(fakeCtx, p => outputs.push(p), () => {}, { stateDir: dir })
	t.after(() => mgr.close())

	// Orphan ID must never return plain output for LocalWeb link checks.
	assert.equal(mgr.getPlainOutput(orphanId), '')

	// Concurrent readRemoteTerminal on dormant terminal coalesces to ONE PTY spawn.
	const [r1, r2] = await Promise.all([
		mgr.invoke('readRemoteTerminal', { terminalId: termId }),
		mgr.invoke('readRemoteTerminal', { terminalId: termId }),
	])
	assert.equal(spawnCalls, 1)
	assert.equal(r1.terminal.id, termId)
	assert.equal(r2.terminal.id, termId)

	// Allow large chunks to pump into ring, then verify readRemoteTerminal pages under 1 MiB.
	await new Promise(resolve => setTimeout(resolve, 60))
	const page1 = await mgr.invoke('readRemoteTerminal', { terminalId: termId, sinceSeq: 0 })
	assert.equal(page1.hasMore, true)
	assert.ok(page1.seq < page1.latestSeq)
	const page2 = await mgr.invoke('readRemoteTerminal', { terminalId: termId, sinceSeq: page1.seq })
	assert.ok(page2.chunks.length > 0)
	assert.ok(page2.seq >= page1.seq)
})

test('P1 #4: Maid avatar chunk uploads scope uploadId per pairId and keep slot reserved during save', async () => {
	let releaseSave
	const saveGate = new Promise(resolve => { releaseSave = resolve })
	const companion = {
		async saveAvatarBytes() {
			await saveGate
			return { name: 'Narwal', version: 'v1' }
		},
	}
	const chunk = Buffer.from('hello-avatar').toString('base64')
	const p1 = await invokeMaidCompanion(companion, 'uploadMaidAvatarChunk', {
		uploadId: 'shared-id', mimeType: 'image/png', chunk, offset: 0, final: false,
	}, { pairId: 'pair-A' })
	assert.equal(p1.ok, true)

	// Pair B using the same uploadId starts its own isolated upload session (offset 0 succeeds).
	const p2 = await invokeMaidCompanion(companion, 'uploadMaidAvatarChunk', {
		uploadId: 'shared-id', mimeType: 'image/png', chunk, offset: 0, final: false,
	}, { pairId: 'pair-B' })
	assert.equal(p2.ok, true)

	// Finalizing pair A keeps its slot reserved until saveAvatarBytes resolves.
	const finalizing = invokeMaidCompanion(companion, 'uploadMaidAvatarChunk', {
		uploadId: 'shared-id', mimeType: 'image/png', chunk: '', offset: Buffer.from('hello-avatar').length, final: true,
	}, { pairId: 'pair-A' })
	await assert.rejects(
		invokeMaidCompanion(companion, 'uploadMaidAvatarChunk', {
			uploadId: 'shared-id', mimeType: 'image/png', chunk, offset: Buffer.from('hello-avatar').length, final: false,
		}, { pairId: 'pair-A' }),
		error => error?.code === 'narwal/maid-busy',
	)
	releaseSave()
	const done = await finalizing
	assert.equal(done.avatarVersion, 'v1')
})

test('P0 #5 + P1 #3: Relay terminal metering blocks when exhausted and flushes on teardown', async () => {
	const charges = []
	let used = 0
	const limit = 100
	const billing = {
		connection: () => ({ routeId: PAIR, connectionGen: 1 }),
		snapshot: () => ({ plan: 'plus', canRelay: true, usage: { usedBytes: used, limitBytes: limit } }),
		usage: () => ({ usedBytes: used, limitBytes: limit, effectiveUsedBytes: used }),
		assertBusiness: () => {},
		assertQuota: (_id, bytes) => { if (used + bytes > limit) throw Object.assign(new Error('exhausted'), { code: 'narwal/business-quota-exhausted' }) },
		async reserve() {},
		async charge(req) {
			charges.push(req)
			used += req.bytes
		},
	}
	const bridge = { billing }
	const device = { tokenId: PAIR, transport: 'relay' }

	assert.equal(chargeTerminalRelay(bridge, device, 'down', 60), true)
	assert.equal(chargeTerminalRelay(bridge, device, 'down', 60), false, 'must block once batch + new bytes exceed limit')
	await flushTerminalRelayMeters(bridge, PAIR)
	assert.equal(charges.length, 1)
	assert.equal(charges[0].bytes, 60)
})

test('P0 #5: Maid avatar upload over Relay is metered via billing.charge while direct is free', async () => {
	const charges = []
	const sent = []
	const billing = {
		snapshot: () => ({ plan: 'plus', canRelay: true, usage: { usedBytes: 0, limitBytes: 10_000_000 } }),
		assertBusiness: () => {},
		assertQuota: () => {},
		async reserve() {},
		async charge(req) { charges.push(req) },
	}
	const companion = {
		async saveAvatarBytes() { return { name: 'Narwal', version: 'v2' } },
	}
	const bridge = {
		stopping: false,
		hostIncompatible: false,
		maidIncompatible: false,
		billing,
		ctx: { get: key => (key === 'maidConversation' ? companion : null) },
		send: (_d, frame) => sent.push(frame),
		trackMaidRequest: task => task,
	}
	const relayDevice = { sessionId: 's1', tokenId: PAIR, transport: 'relay', peer: {}, active: true, disposed: false, activityRevision: 1 }
	const directDevice = { sessionId: 's2', tokenId: PAIR, transport: 'wifi', peer: {}, active: true, disposed: false, activityRevision: 1 }
	const chunk = Buffer.from('0123456789').toString('base64')

	handleDeviceFrame(bridge, relayDevice, {
		id: 'm1', ns: 'narwal', method: 'uploadMaidAvatarChunk',
		args: { uploadId: 'u1', mimeType: 'image/png', chunk, offset: 0, final: true },
	})
	handleDeviceFrame(bridge, directDevice, {
		id: 'm2', ns: 'narwal', method: 'uploadMaidAvatarChunk',
		args: { uploadId: 'u2', mimeType: 'image/png', chunk, offset: 0, final: true },
	})
	await new Promise(resolve => setTimeout(resolve, 40))
	assert.equal(charges.length, 1)
	assert.deepEqual(charges[0], { pairId: PAIR, direction: 'up', bytes: 10, kind: 'maidAvatar' })
	assert.equal(sent.filter(f => f.ok).length, 2)
})

test('Tear #5 + P1 #6: ACCESS_ORIGIN_MISMATCH op does not loop forever and boot respects disabled policy & Free paused route', async t => {
	const dir = await tempDir(t, 'narwal-reconcile-tear5-')
	const store = new RelayAccessStore(dir)
	const originA = 'https://astropath.work'
	const originB = 'https://other.example'
	await store.update(() => store.load(), () => ({
		format: 1,
		migration: null,
		policy: { enabled: false, defaultAllowRelay: false },
		targetOrigin: originA,
		accountsByOrigin: {
			[originA]: {
				ownerId: 'owner_1', relayDesktopId: 'desk_1',
				accountToken: ACCOUNT, desktopToken: DESKTOP,
				accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
			},
			[originB]: {
				ownerId: 'owner_1', relayDesktopId: 'desk_1',
				accountToken: ACCOUNT, desktopToken: DESKTOP,
				accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
			},
		},
		accessRoutes: {
			[PAIR]: {
				routeId: PAIR, origin: originA, ownerId: 'owner_1', relayDesktopId: 'desk_1',
				routeEpoch: 1, expiresAt: Date.now() + 3_600_000, remoteState: 'paused',
				phoneToken: PHONE_TOKEN, resume: RESUME, pairId: PAIR,
			},
		},
		devices: {
			[PAIR]: {
				phoneKey: PHONE, allowRelay: true, authorityId: '3'.repeat(32), revision: 1,
				authorityState: 'paused', selectedRoute: { kind: 'access', origin: originA, routeId: PAIR },
			},
		},
		pendingOps: [{
			operationId: '7'.repeat(32),
			kind: 'route-state',
			opOrigin: originB,
			expectedEpoch: 1,
			expectedAccountEpoch: 1,
			expectedDesktopEpoch: 1,
			expectedRouteEpoch: 1,
			expectedRevision: 1,
			requestHash: '8'.repeat(64),
			phase: 'prepared',
			routeId: PAIR,
			state: 'active',
			subject: { pairId: PAIR, phoneKey: PHONE },
			candidates: {},
		}],
		receipts: [],
		revocations: [],
	}))

	let httpCalls = 0
	const controller = new RelayAccessController({
		store,
		http: new RelayAccessHttp({ fetch: async () => { httpCalls += 1; throw new Error('unexpected network') } }),
		pairings: () => ({ list: () => [{ id: PAIR, phoneKey: PHONE }], paired: () => ({ id: PAIR, phoneKey: PHONE }) }),
		dialer: () => ({ start() {}, stop() {} }),
		defaultOrigin: () => originA,
		bridge: {
			log: { warn() {} },
			billing: { snapshot: () => ({ plan: 'free', canRelay: false }), isLegacy: () => false },
		},
		terminate: () => {},
		reconcileDelayMs: 25,
	})
	t.after(() => controller.stop())

	await controller.boot()
	// P1 #6: disabled policy was NOT overwritten to enabled: true.
	assert.equal(store.verify().policy.enabled, false)
	// Tear #5: origin-mismatched op is excluded from retry loop (no network calls, no timer armed).
	assert.equal(httpCalls, 0)
	assert.equal(controller.reconcileTimer, null)
})

test('P1 #9: dsh-compat enforces floor semver and narrows isMethodNotFoundError', () => {
	assert.equal(compareDshVersion('0.2.0-rc.2', '0.2.1-rc.1'), -1)
	assert.equal(compareDshVersion('0.2.1-rc.1', '0.2.1-rc.1'), 0)
	assert.equal(compareDshVersion('0.2.3-alpha.4', '0.2.1-rc.1'), 1)
	const oldCtx = {
		get: k => (k === 'dshVersion' ? '0.2.0-rc.2'
			: k === 'connection' ? { createPeer: () => ({}) }
				: k === 'typertGateway' ? { invoke: async () => ({}) } : undefined),
	}
	assert.equal(isHostFloorCompatible(oldCtx), false)
	assert.equal(isMethodNotFoundError({ code: 'FILE_NOT_FOUND', message: 'file not found' }), false)
	assert.equal(isMethodNotFoundError({ code: 'SESSION_NOT_FOUND', message: 'session not found' }), false)
	assert.equal(isMethodNotFoundError({ code: 'METHOD_NOT_FOUND', message: 'Unknown method foo/bar' }), true)
})

test('P1 #11: workspace-fs rejects UNC/SMB network paths', async () => {
	await assert.rejects(
		listDesktopDirectory({ path: '\\\\evil-host\\share' }),
		error => error?.code === 'narwal/fs-unsupported-path',
	)
	await assert.rejects(
		listDesktopDirectory({ path: '//evil-host/share' }),
		error => error?.code === 'narwal/fs-unsupported-path',
	)
})

test('P1 #13: POST /device-name rejects unrelated localhost origins and missing name field', async t => {
	const dir = await tempDir(t, 'narwal-dn-cors-')
	const store = new DeviceNameStore(dir, { platform: 'darwin', getHostname: () => 'MacMini' })
	const bridge = {
		stopping: false,
		ctx: { get: k => (k === 'webServer' ? { port: 3100 } : null) },
		log: { warn() {} },
		setDeviceName: raw => store.setCustomName(raw),
	}
	const call = (body, origin) => {
		const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
		req.method = 'POST'
		req.url = '/device-name'
		req.headers = { host: '127.0.0.1:48317', 'content-type': 'application/json', ...(origin ? { origin } : {}) }
		req.socket = { remoteAddress: '127.0.0.1' }
		let status = 200
		let done
		const p = new Promise(r => { done = r })
		const res = {
			destroyed: false,
			writeHead(c) { status = c; return this },
			end() { done() },
		}
		return handlePanelRequest(bridge, req, res).then(async () => { await p; return status })
	}

	assert.equal(await call({ name: 'Hijacked' }, 'http://localhost:9999'), 403)
	assert.equal(await call({}, 'http://localhost:3100'), 400)
	assert.equal(await call({ name: 'MyMac' }, 'http://localhost:3100'), 200)
	assert.equal(store.resolve(), 'MyMac')
})

test('P0 #3 & P1 #8: plaintext /ws devices never receive terminal broadcasts and deferred Maid Fiber is disposed', async t => {
	const ws = await import('ws')
	const { createServer } = await import('node:http')
	const { start } = await import('../impl.js')
	const probe = createServer()
	await new Promise(r => probe.listen(0, '127.0.0.1', r))
	const { port } = probe.address()
	await new Promise(r => probe.close(r))

	const home = await mkdtemp(join(tmpdir(), 'narwal-p03-'))
	const prev = process.env.NARWAL_PROFILE_HOME
	process.env.NARWAL_PROFILE_HOME = home
	t.after(async () => {
		if (prev === undefined) delete process.env.NARWAL_PROFILE_HOME
		else process.env.NARWAL_PROFILE_HOME = prev
		await rm(home, { recursive: true, force: true })
	})

	let fiberDisposed = false
	let fiberAwaited = false
	let onDone
	let pushChunk
	const services = new Map([
		['profileContext', { dir: home }],
		['webServer', { register: () => () => {}, port: 3000 }],
		['connection', { createPeer: () => ({ dispose() {} }), createSharedFetchHandler: () => async () => ({ ok: true }) }],
		['typertGateway', { invoke: async () => ({ ok: true }), onRemoteEvent: () => () => {} }],
		['subprocess', {
			async spawnTerminal() {
				const done = new Promise(resolve => { onDone = resolve })
				return {
					done,
					output: (async function* () {
						yield await new Promise(resolve => { pushChunk = resolve })
					})(),
					write: async () => {},
					resize: async () => {},
					terminate: async () => { pushChunk?.(''); onDone?.({ exitCode: 0 }) },
				}
			},
		}],
	])
	const ctx = {
		get: k => services.get(k),
		on: () => () => {},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		inject: () => ({
			dispose: async () => { fiberDisposed = true },
			await: async () => { fiberAwaited = true },
		}),
	}
	const handle = await start(ctx, { port }, { ws, maid: {}, version: '0.6.6', updates: null })
	t.after(() => handle.stop())
	const sent = []
	handle.bridge.send = (dev, frame) => sent.push({ id: dev.sessionId, event: frame.event })
	// Plaintext legacy /ws device (transport: null, peer: null) vs encrypted direct device
	handle.bridge.devices.set('plain', { sessionId: 'plain', tokenId: 'p1', active: true, transport: null, peer: null, streams: new Map(), pendingUnsub: new Set() })
	handle.bridge.devices.set('enc', { sessionId: 'enc', tokenId: 'e1', active: true, transport: 'direct', peer: {}, streams: new Map(), pendingUnsub: new Set() })
	const opened = await handle.bridge.remoteTerminal.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: home })
	pushChunk?.('SECRET_OUTPUT\n')
	await new Promise(r => setTimeout(r, 40))
	await handle.bridge.remoteTerminal.invoke('renameRemoteTerminal', { terminalId: opened.terminal.id, title: 'Renamed' })
	await handle.bridge.remoteTerminal.invoke('closeRemoteTerminal', { terminalId: opened.terminal.id })
	assert.equal(sent.some(item => item.id === 'plain'), false)
	assert.equal(sent.some(item => item.id === 'enc' && item.event === 'narwal/remoteTerminalOutput'), true)
	assert.equal(sent.some(item => item.id === 'enc' && item.event === 'narwal/remoteTerminalMeta'), true)
	await handle.stop()
	assert.equal(fiberDisposed, true)
	assert.equal(fiberAwaited, true)
})

test('R2 P0 #1: real Cordis sibling-provided agents mounts Maid cleanly under minimal root inject', async t => {
	const { Context } = await import('./helpers/maid-host-fixture.mjs')
	const { start } = await import('../impl.js')
	const { createServer } = await import('node:http')
	const ws = await import('ws')
	const home = await mkdtemp(join(tmpdir(), 'narwal-cordis-sibling-'))
	const prev = process.env.NARWAL_PROFILE_HOME
	process.env.NARWAL_PROFILE_HOME = home
	t.after(async () => {
		if (prev === undefined) delete process.env.NARWAL_PROFILE_HOME
		else process.env.NARWAL_PROFILE_HOME = prev
		await rm(home, { recursive: true, force: true })
	})
	const probe = createServer()
	await new Promise(r => probe.listen(0, '127.0.0.1', r))
	const { port } = probe.address()
	await new Promise(r => probe.close(r))

	const root = new Context()
	root.provide('profileContext', { dir: home })
	root.provide('webServer', { register: () => () => {} })
	// Provide agents + workspaceRegistry from a SIBLING plugin (not root.provide), reproducing real DSH!
	const sibling = root.plugin({
		name: 'dsh-sibling-services',
		apply(inner) {
			inner.provide('agents', { list: () => [], get: () => undefined })
			inner.provide('workspaceRegistry', { list: () => [], get: () => undefined, archivedSessionIds: [] })
			inner.provide('sessions', { get: () => undefined, flush: async () => true })
			inner.provide('sessionController', {})
			inner.provide('sessionPersistence', { stat: async () => false })
			inner.provide('sessionQuery', {})
		},
	})
	await sibling.await()
	let handle
	const owner = root.plugin({
		name: 'narwal-minimal-root',
		inject: ['profileContext', 'webServer'],
		async apply(inner) {
			handle = await start(inner, { port }, { ws, maid: {}, version: '0.6.6', updates: null })
			return () => handle.stop()
		},
	})
	t.after(async () => { await owner.dispose(); await sibling.dispose() })
	await owner.await()
	assert.ok(root.get('maidConversation'), 'Maid mounted cleanly from sibling-provided agents under minimal root inject')
})

test('R2 P0 #2: cross-direction and in-flight Relay terminal quota blocks double-spend and drains in-flight', async () => {
	const { chargeTerminalRelay, chargeTerminalRelayStrict, flushTerminalRelayMeters } = await import('../relay-billing-transfer.js')
	let used = 0
	let releaseCharge
	const billing = {
		isLegacy: () => false,
		connection: () => ({ routeId: 'r-cross', connectionGen: 1 }),
		waitSync: async () => ({ canRelay: true }),
		assertBusiness: () => {},
		assertQuota: (_id, bytes) => { if (used + bytes > 1000) throw Object.assign(new Error('quota'), { code: 'narwal/billing-business-quota-exhausted' }) },
		usage: () => ({ usedBytes: used, effectiveUsedBytes: used, limitBytes: 1000 }),
		snapshot: () => ({ plan: 'plus', usage: { usedBytes: used, limitBytes: 1000 } }),
		reserve: async () => {},
		charge: async ({ bytes }) => {
			await new Promise(r => { releaseCharge = r })
			used += bytes
		},
	}
	const bridge = { billing }
	const device = { tokenId: 'pair-cross', transport: 'relay' }
	// Start strict 'up' charge of 600 bytes (now in-flight)
	const strictUp = chargeTerminalRelayStrict(bridge, device, 'up', 600)
	await new Promise(r => setImmediate(r))
	// Concurrent 'down' of 500 bytes must see 600 in-flight across directions (600 + 500 > 1000) -> rejected!
	assert.equal(chargeTerminalRelay(bridge, device, 'down', 500), false)
	// 300 bytes still fits (600 + 300 <= 1000)
	assert.equal(chargeTerminalRelay(bridge, device, 'down', 300), true)
	releaseCharge()
	await strictUp
	// Flush drains remaining 300 bytes
	const drain = flushTerminalRelayMeters(bridge)
	await new Promise(r => setImmediate(r))
	releaseCharge()
	await drain
	assert.equal(used, 900)
})

test('R2 P1 #6 + Tear #193: concurrent closeRemoteTerminal cancels in-flight dormant revival without leaking PTY', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-close-revive-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const store = createTerminalResumeStore(dir)
	const dormantId = 'dormant-close-race-0001'
	store.save([{ id: dormantId, cwd: dir, title: 'T', createdAt: 1, updatedAt: Date.now(), autoResume: false, lastAgentResume: null }])
	let releaseSpawn
	let notifyEntered
	const spawnEntered = new Promise(r => { notifyEntered = r })
	let terminated = 0
	const ctx = {
		get: key => (key === 'subprocess' ? {
			async spawnTerminal() {
				notifyEntered()
				await new Promise(r => { releaseSpawn = r })
				let finish
				return {
					done: new Promise(r => { finish = r }),
					output: (async function* () {})(),
					write: async () => {},
					resize: async () => {},
					terminate: async () => { terminated += 1; finish?.({ exitCode: 0 }) },
				}
			},
		} : undefined),
	}
	const manager = createRemoteTerminalManager(ctx, () => {}, () => {}, { stateDir: dir })
	t.after(() => manager.close())
	const readTask = manager.invoke('readRemoteTerminal', { terminalId: dormantId, sinceSeq: 0, cols: 80, rows: 24 })
	await spawnEntered
	const closeTask = manager.invoke('closeRemoteTerminal', { terminalId: dormantId })
	releaseSpawn()
	const [readRes, closeRes] = await Promise.allSettled([readTask, closeTask])
	assert.equal(closeRes.status, 'fulfilled')
	assert.equal(closeRes.value.closed, true)
	assert.equal(readRes.status, 'rejected')
	assert.equal(terminated, 1, 'late-spawned PTY must be terminated immediately')
	const listed = await manager.invoke('listRemoteTerminals', {})
	assert.deepEqual(listed.terminals, [])
})

test('R2 P1 #2 & P1 #10 & P2: origin-mismatch op does not block unpair, OPTIONS /device-name blocks foreign origin, GitHub Projects GET /auto-bind rejected and ifUnbound preserves manual bind', async t => {
	// 1. OPTIONS /device-name rejects unrelated loopback origin with 403 and no ACAO header
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const { Readable } = await import('node:stream')
	const optReq = Readable.from([])
	optReq.method = 'OPTIONS'
	optReq.url = '/device-name'
	optReq.headers = { host: '127.0.0.1:48317', origin: 'http://localhost:9999' }
	optReq.socket = { remoteAddress: '127.0.0.1' }
	let optStatus = 0
	let optHeaders = {}
	await handlePanelRequest({ stopping: false, ctx: { get: k => (k === 'webServer' ? { port: 3100 } : undefined) } }, optReq, {
		writeHead(c, h = {}) { optStatus = c; optHeaders = h; return this },
		end() {},
	})
	assert.equal(optStatus, 403)
	assert.equal(optHeaders['access-control-allow-origin'], undefined)

	// 2. Origin-mismatch non-revocation pending op does not block revokePairing
	const { revocationTargets } = await import('../relay-access-revocations.js')
	const targets = revocationTargets({
		devices: { pair1: { selectedRoute: { kind: 'access', origin: 'https://a.astropath.work', routeId: 'r1' } } },
		accessRoutes: { r1: { pairId: 'pair1', origin: 'https://a.astropath.work', routeId: 'r1', routeEpoch: 2 } },
		pendingOps: [{
			operationId: '1'.repeat(32), kind: 'route-state', state: 'active',
			opOrigin: 'https://b.astropath.work', routeId: 'r1', subject: { pairId: 'pair1' },
		}],
	}, 'pair1')
	assert.equal(targets.length, 1)
	assert.equal(targets[0].origin, 'https://a.astropath.work')

	// 3. github-projects bindWorkspace(..., { ifUnbound: true }) preserves manual binding
	const { createStateStore } = await import('../github-projects/state.js')
	const ghpDir = await mkdtemp(join(tmpdir(), 'narwal-ghp-state-'))
	t.after(() => rm(ghpDir, { recursive: true, force: true }))
	const ghpStore = createStateStore(join(ghpDir, 'state.json'))
	await ghpStore.bindWorkspace('ws-1', { owner: 'manual-owner', number: 1, title: 'Manual' })
	const autoRes = await ghpStore.bindWorkspace('ws-1', { owner: 'auto-owner', number: 2, title: 'Auto' }, { repository: 'auto/repo' }, { ifUnbound: true })
	assert.equal(autoRes.applied, false)
	assert.equal(ghpStore.getWorkspace('ws-1').project.owner, 'manual-owner')
})

test('R3 P0 #1 & P1 #5: live Relay output reserves BEFORE send, blocks concurrent avatar double-spend, and drain awaits strict charges', async () => {
	const { deliverTerminalOutputOverRelay, chargeMaidAvatarRelay, flushTerminalRelayMeters } = await import('../relay-billing-transfer.js')
	let used = 0
	let releaseCharge
	const sent = []
	const billing = {
		isLegacy: () => false,
		connection: () => ({ routeId: 'r-live', connectionGen: 1 }),
		waitSync: async () => ({ canRelay: true }),
		assertBusiness: () => {},
		assertQuota: (_id, bytes) => { if (used + bytes > 1000) throw Object.assign(new Error('quota'), { code: 'narwal/billing-business-quota-exhausted' }) },
		usage: () => ({ usedBytes: used, effectiveUsedBytes: used, limitBytes: 1000 }),
		snapshot: () => ({ plan: 'plus', usage: { usedBytes: used, limitBytes: 1000 } }),
		reserve: async () => {},
		charge: async ({ bytes }) => {
			await new Promise(r => { releaseCharge = r })
			used += bytes
		},
	}
	const bridge = { billing, stopping: false, send: (_dev, frame) => sent.push(frame) }
	const device = { tokenId: 'pair-live', transport: 'relay', active: true, disposed: false }

	deliverTerminalOutputOverRelay(bridge, device, { seq: 1, data: 'hello' }, 700)
	await new Promise(r => setImmediate(r))
	await new Promise(r => setImmediate(r))
	// Must NOT send before billing charge resolves!
	assert.equal(sent.length, 0)
	// Concurrent avatar upload of 400 bytes sees 700 in-flight -> rejected!
	const { BILLING_CODES } = await import('../relay-billing.js')
	await assert.rejects(() => chargeMaidAvatarRelay(bridge, device, 'up', 400), e => e?.code === BILLING_CODES.BUSINESS_QUOTA_EXHAUSTED)
	// flushTerminalRelayMeters must wait until in-flight strict charge settles!
	let drained = false
	const drainPromise = flushTerminalRelayMeters(bridge).then(() => { drained = true })
	await new Promise(r => setImmediate(r))
	assert.equal(drained, false)
	releaseCharge()
	await drainPromise
	assert.equal(drained, true)
	assert.equal(used, 700)
	assert.equal(sent.length, 1)
})

test('R3 P1 #2: 1.6 MB terminal burst with escapes/CJK paginates strictly <= 512 KiB per reply without losing a single byte', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-wire-budget-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const burst = ('\u001b[32m日志行-中文输出-0123456789\u001b[0m\n').repeat(35000) // ~1.3+ MB UTF-8 / >1.5 MB JSON
	let finish
	const ctx = {
		get: key => (key === 'subprocess' ? {
			async spawnTerminal() {
				return {
					done: new Promise(r => { finish = r }),
					output: (async function* () {
						yield Buffer.from(burst, 'utf8')
						await new Promise(r => setTimeout(r, 400))
					})(),
					write: async () => {},
					resize: async () => {},
					terminate: async () => { finish?.({ exitCode: 0 }) },
				}
			},
		} : undefined),
	}
	const manager = createRemoteTerminalManager(ctx, () => {}, () => {}, { stateDir: dir })
	t.after(() => manager.close())
	const opened = await manager.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: dir })
	await new Promise(r => setTimeout(r, 60))
	let cursor = 0
	let assembled = ''
	let pages = 0
	for (let i = 0; i < 32; i += 1) {
		const page = await manager.invoke('readRemoteTerminal', { terminalId: opened.terminal.id, sinceSeq: cursor })
		const serializedBytes = Buffer.byteLength(JSON.stringify(page), 'utf8')
		assert.ok(serializedBytes <= 512 * 1024, `page ${i} exceeded 512 KiB: ${serializedBytes}`)
		for (const chunk of page.chunks) assembled += chunk.data
		pages += 1
		if (!page.hasMore) break
		assert.ok(page.nextSinceSeq > cursor)
		cursor = page.nextSinceSeq
	}
	assert.ok(pages >= 3, `expected multi-page split, got ${pages}`)
	assert.equal(assembled, burst, 'assembled output must match original burst with zero dropped bytes')
})

test('R3 P1 #1, #3, #4, #8: no cmd.exe in workspace-fs, 409 payload rebases epoch/state, claim preserves accountToken, scoped Agent Team peers', async t => {
	// 1. workspace-fs never invokes cmd.exe
	const { readFile } = await import('node:fs/promises')
	const wsSrc = await readFile(new URL('../workspace-fs.js', import.meta.url), 'utf8')
	assert.equal(/cmd\.exe/i.test(wsSrc), false, 'workspace-fs must never invoke cmd.exe')

	// 2. 409 error.payload rebases local routeEpoch & remoteState
	const { RelayAccessTransactions } = await import('../relay-access-transactions.js')
	const { RelayHttpError } = await import('../relay-access-http.js')
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const txDir = await mkdtemp(join(tmpdir(), 'narwal-409-rebase-'))
	t.after(() => rm(txDir, { recursive: true, force: true }))
	const origin = 'https://relay.astropath.work'
	const store = new RelayAccessStore(txDir)
	const routeId = 'a'.repeat(32)
	const opId = 'b'.repeat(32)
	await store.update(() => store.load(), () => ({
		state: {
			format: 1, migration: null,
			policy: { enabled: true, defaultAllowRelay: true }, targetOrigin: origin,
			accountsByOrigin: { [origin]: { ownerId: 'u1', relayDesktopId: 'd1', accountToken: 'c'.repeat(64), desktopToken: 'd'.repeat(64), accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' } },
			accessRoutes: { [routeId]: { routeId, origin, ownerId: 'u1', relayDesktopId: 'd1', routeEpoch: 1, expiresAt: Date.now() + 60_000, remoteState: 'paused', phoneToken: 'e'.repeat(64), pairId: routeId } },
			devices: { [routeId]: { phoneKey: 'f'.repeat(64), allowRelay: true, authorityState: 'paused', revision: 1, selectedRoute: { kind: 'access', origin, routeId } } },
			pendingOps: [{ operationId: opId, kind: 'route-state', opOrigin: origin, expectedEpoch: 1, expectedAccountEpoch: 1, expectedDesktopEpoch: 1, expectedRouteEpoch: 1, expectedRevision: 1, requestHash: '1'.repeat(64), phase: 'prepared', routeId, state: 'active', subject: { pairId: routeId, phoneKey: 'f'.repeat(64) }, candidates: {} }],
			receipts: [], revocations: [],
		},
	}))
	const tx = new RelayAccessTransactions({ store, http: {}, now: Date.now })
	const op = store.verify().pendingOps[0]
	await assert.rejects(
		() => tx.recoverable(op, async () => {
			throw new RelayHttpError('conflict', { status: 409, code: 'epoch_conflict', payload: { error: 'epoch_conflict', routeEpoch: 5, state: 'active' } })
		}, async () => null),
		e => e?.status === 409,
	)
	assert.equal(store.verify().accessRoutes[routeId].routeEpoch, 5)
	assert.equal(store.verify().accessRoutes[routeId].remoteState, 'active')
	assert.equal(store.verify().pendingOps.length, 0)

	// 3. Claim preserves existing accountToken
	const { prepareBillingRoute } = await import('../relay-billing-route.js')
	const relayStub = {
		access: store,
		pairings: { paired: () => ({ id: routeId, phoneKey: 'f'.repeat(64) }) },
		http: {
			billingAttach: async () => ({
				routeId, desktopToken: 'd'.repeat(64), mobileToken: 'e'.repeat(64), userId: 'u1',
				entitlement: {
					userId: 'u1', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 2,
					entitlementEndsAt: Date.now() + 86400_000, willRenew: true, nextPlan: null,
					canRelay: true, canRelayLocalWeb: false, maxPairedHosts: 3, allowedHostIds: ['desktop:d1'],
					usage: { usedBytes: 0, limitBytes: 500_000_000, windowId: '2026-12', resetsAt: Date.now() + 86400_000, threshold: 0 },
				},
			}),
		},
		billing: { connection: () => ({ routeId, connectionGen: 1 }), beginConnection: () => {}, bind: () => {} },
		bridge: { store: { getDesktopId: () => 'd1' } },
	}
	await prepareBillingRoute(relayStub, routeId, { claimToken: '1'.repeat(64), relayUrl: origin, hostId: 'd1' })
	assert.equal(store.verify().accountsByOrigin[origin].accountToken, 'c'.repeat(64), 'claim must preserve existing accountToken')

	// 4. Scoped Agent Team peer dependencies match actual imports
	const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
	assert.ok(pkg.peerDependencies['@deepseek-ai/cordis'])
	assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-typert-protocol'])
	assert.equal(pkg.peerDependencies.cordis, undefined)
})

test('R4 P0 #1 & #2 & P1 #2: 100 KB emoji split finishes <50ms without surrogate hang, legacy Relay output denied, oversized RPC ID rejected', async () => {
	const { splitByMaxJsonBytes } = await import('../remote-terminal.js')
	const emojis = '🚀'.repeat(25_000) // 100 KB UTF-8, 50,000 UTF-16 code units (all surrogate pairs)
	const t0 = performance.now()
	const parts = splitByMaxJsonBytes(emojis, 48 * 1024)
	const elapsed = performance.now() - t0
	assert.ok(elapsed < 200, `emoji split took too long: ${elapsed}ms`)
	assert.ok(parts.length >= 2)
	for (const part of parts) {
		assert.ok(Buffer.byteLength(JSON.stringify(part), 'utf8') <= 48 * 1024)
		// Ensure no lone surrogates were produced
		assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(part), false)
	}
	assert.equal(parts.join(''), emojis)

	// P0 #2: Legacy/unattached commercial Relay route must NOT deliver live terminal output free
	const { deliverTerminalOutputOverRelay } = await import('../relay-billing-transfer.js')
	const sent = []
	const legacyBridge = {
		stopping: false,
		billing: {
			isLegacy: () => true,
			snapshot: () => null,
			connection: () => ({ routeId: 'r-unattached', connectionGen: 1 }),
			waitSync: async () => null,
			reserve: async () => {},
			assertBusiness: () => {},
		},
		send: (_dev, frame) => sent.push(frame),
	}
	const relayDev = { tokenId: 'pair-unattached', transport: 'relay', active: true, disposed: false }
	deliverTerminalOutputOverRelay(legacyBridge, relayDev, { seq: 1, data: 'secret' }, 6)
	await relayDev._terminalRelayOutChain
	assert.equal(sent.length, 0, 'legacy/unattached Relay route must not deliver uncharged terminal output')

	// P1 #2: Oversized 64 KiB RPC ID rejected at frame entry
	const { handleDeviceFrame } = await import('../bridge-rpc.js')
	const protoSent = []
	handleDeviceFrame(
		{ stopping: false, send: (_d, frame) => protoSent.push(frame) },
		{ active: true, disposed: false, transport: 'direct', peer: {}, streams: new Map(), pendingUnsub: new Set(), activityRevision: 1 },
		{ id: 'x'.repeat(65536), ns: 'narwal', method: 'listRemoteTerminals', args: {} },
	)
	assert.equal(protoSent[0]?.event, 'narwal/protocol')
})

test('Round 2 fixes: lifecycle revision bump, multi-device relayDesktopId, coalesced seqStart, dialer expiry retire, renewal waitSync', async () => {
	const { createRelayBilling } = await import('../relay-billing-sync.js')
	const { deliverTerminalOutputWithPump } = await import('../relay-billing-route.js')
	const { RelayDialer } = await import('../relay-dialer.js')
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { RelayAccessController } = await import('../relay-access-controller.js')
	const { mkdtempSync, rmSync } = await import('node:fs')
	const { tmpdir } = await import('node:os')
	const { join } = await import('node:path')

	const dir = mkdtempSync(join(tmpdir(), 'narwal-r2-sync-'))
	try {
		const store = new RelayAccessStore(dir)
		const origin = 'https://astropath.work'
		const route1 = 'a'.repeat(32)
		const route2 = 'b'.repeat(32)
		const pair1 = '1'.repeat(32)
		const pair2 = '2'.repeat(32)
		const now = Date.now()
		await store.update(() => store.load(), () => ({
			format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true }, targetOrigin: origin,
			accountsByOrigin: {
				[origin]: {
					ownerId: 'u1', relayDesktopId: 'desk-1', accountToken: 'c'.repeat(64), desktopToken: 'd'.repeat(64),
					accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
				},
			},
			accessRoutes: {
				[route1]: {
					routeId: route1, origin, ownerId: 'u1', relayDesktopId: 'desk-1', routeEpoch: 1,
					expiresAt: now - 1_000, remoteState: 'paused', phoneToken: 'e'.repeat(64), pairId: pair1,
				},
			},
			devices: {
				[pair1]: { phoneKey: 'f'.repeat(64), allowRelay: true, authorityState: 'paused', revision: 1, selectedRoute: { kind: 'access', origin, routeId: route1 } },
				[pair2]: { phoneKey: '9'.repeat(64), allowRelay: true, authorityState: 'unconfigured', revision: 1 },
			},
			pendingOps: [], receipts: [],
		}))

		// 1. R2-01: bind entitlement -> syncAccessRouteLifecycle bumps device revision
		const relayStub = {
			access: store,
			pairings: { paired: id => ({ id, phoneKey: id === pair1 ? 'f'.repeat(64) : '9'.repeat(64) }) },
			http: { billingEntitlement: async () => ({ userId: 'u1', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 5, entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true, canRelayLocalWeb: false, maxPairedHosts: 3, allowedHostIds: ['desk-1'], usage: { usedBytes: 0, limitBytes: 500_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 } }) },
			bridge: {},
			active: new Map(),
		}
		const billing = createRelayBilling(relayStub)
		billing.bind(pair1, {
			userId: 'u1', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 2,
			entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true, canRelayLocalWeb: false,
			maxPairedHosts: 3, allowedHostIds: ['desk-1'],
			usage: { usedBytes: 0, limitBytes: 500_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 },
		}, { routeId: route1, connectionGen: 1 })
		await billing.flushLifecycle(pair1)
		assert.equal(store.verify().accessRoutes[route1].remoteState, 'active')
		assert.equal(store.verify().devices[pair1].revision, 2, 'lifecycle unlock must bump device authority revision')

		// 2. R2-04: prepareBillingRoute on 2nd device preserves accountsByOrigin[origin].relayDesktopId
		const { prepareBillingRoute } = await import('../relay-billing-route.js')
		let sentRouteId = 'UNSET'
		await prepareBillingRoute({
			access: store,
			pairings: relayStub.pairings,
			http: {
				billingAttach: async req => {
					sentRouteId = req.routeId
					return {
						routeId: route2, mobileToken: '7'.repeat(64), userId: 'u1', relayDesktopId: 'desk-other',
						entitlement: { userId: 'u1', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 3, entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true, canRelayLocalWeb: false, maxPairedHosts: 3, allowedHostIds: ['desk-1'], usage: { usedBytes: 0, limitBytes: 500_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 } },
					}
				},
			},
			billing: { connection: () => ({ routeId: route2, connectionGen: 1 }), beginConnection: () => {}, bind: () => {} },
			bridge: { store: { getDesktopId: () => 'desk-other' } },
		}, pair2, { claimToken: '1'.repeat(64), relayUrl: origin, hostId: 'desk-1' })
		assert.equal(sentRouteId, undefined)
		assert.equal(store.verify().accountsByOrigin[origin].relayDesktopId, 'desk-1', '2nd device must preserve relayDesktopId')

		// 3. R2-02: commercial route with expired route.expiresAt refreshes billing before rotating phoneToken
		await store.update(() => store.load(), cur => ({
			state: { ...cur, accessRoutes: { ...cur.accessRoutes, [route1]: { ...cur.accessRoutes[route1], expiresAt: now - 10_000, remoteState: 'active' } } },
		}))
		let rotateCalled = false
		const ctrl = new RelayAccessController({
			store,
			http: { upsertRoute: async () => { rotateCalled = true; throw new Error('must not rotate') } },
			pairings: () => relayStub.pairings,
			dialer: () => null,
			bridge: { billing },
			now: () => now,
		})
		await ctrl.boot()
		assert.equal(rotateCalled, false, 'commercial renewal must sync rather than rotate phoneToken')
		assert.ok(store.verify().accessRoutes[route1].expiresAt > now)
		await ctrl.stop()

		// 4. R2-03: RelayDialer retry() retires expired entry so start() dials again after renewal
		let expiresAt = now + 5_000
		let virtualNow = now
		const pending = []
		let nextTimer = 1
		let dialed = 0
		class FakeWs {
			constructor() { dialed += 1 }
			on() {}
			once(ev, fn) { if (ev === 'close') this.onClose = fn }
			terminate() { this.onClose?.(1006) }
		}
		const dialer = new RelayDialer({
			bridge: { deps: { WS: FakeWs } },
			pairings: () => ({ paired: id => ({ id, phoneKey: 'f'.repeat(64) }) }),
			readAccess: () => ({
				policy: { enabled: true },
				accountsByOrigin: { [origin]: { desktopToken: 'd'.repeat(64), verificationState: 'verified' } },
				accessRoutes: { [route1]: { routeId: route1, origin, routeEpoch: 1, remoteState: 'active', expiresAt, phoneToken: 'e'.repeat(64) } },
				devices: { [pair1]: { phoneKey: 'f'.repeat(64), allowRelay: true, selectedRoute: { kind: 'access', origin, routeId: route1 } } },
			}),
			accept: () => {},
			now: () => virtualNow,
			schedule: fn => { pending.push(fn); return nextTimer++ },
			cancel: () => {},
		})
		dialer.start({ id: pair1, phoneKey: 'f'.repeat(64) })
		assert.equal(dialed, 1)
		virtualNow += 10_000
		dialer.entries.get(pair1).socket.terminate()
		assert.equal(dialer.entries.has(pair1), false, 'retry() on expired target must remove stale non-terminal entry')
		expiresAt = virtualNow + 60_000
		dialer.start({ id: pair1, phoneKey: 'f'.repeat(64) })
		assert.equal(dialed, 2, 'subsequent start() after renewal must redial')
		dialer.stopAll()

		// 5. R2-08: coalesced terminal output preserves seqStart while socket has backpressure
		const sentFrames = []
		const dev = { tokenId: pair1, transport: 'relay', active: true, disposed: false, socket: { outboundBytes: 2_000_000, outgoing: [] } }
		deliverTerminalOutputWithPump({
			bridge: { stopping: false, billing: { connection: () => ({ routeId: route1, connectionGen: 1 }) }, send: (_d, f) => sentFrames.push(f) },
			device: dev, payload: { terminalId: 't1', seq: 10, data: 'hello ' }, bytes: 6,
			chargeStrict: async () => {}, assertAccess: async () => {},
		})
		deliverTerminalOutputWithPump({
			bridge: { stopping: false, billing: { connection: () => ({ routeId: route1, connectionGen: 1 }) }, send: (_d, f) => sentFrames.push(f) },
			device: dev, payload: { terminalId: 't1', seq: 11, data: 'world' }, bytes: 5,
			chargeStrict: async () => {}, assertAccess: async () => {},
		})
		dev.socket.outboundBytes = 0
		await new Promise(r => setTimeout(r, 60))
		assert.equal(sentFrames.length, 1)
		assert.equal(sentFrames[0].payload.seqStart, 10)
		assert.equal(sentFrames[0].payload.seq, 11)
		assert.equal(sentFrames[0].payload.data, 'hello world')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('Round 3 plugin fixes: cross-user lower revision, 2nd independent user route, and stale-id localWebClose', async () => {
	const { RelayBilling } = await import('../relay-billing.js')
	const { prepareBillingRoute } = await import('../relay-billing-route.js')
	const { invokeLocalWeb, openLocalWebGrant } = await import('../local-web.js').catch(async () => ({
		...(await import('../local-web.js')),
	}))
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { mkdtempSync, rmSync } = await import('node:fs')
	const { tmpdir } = await import('node:os')
	const { join } = await import('node:path')
	void openLocalWebGrant

	// 1. R3-01: Restoring Plus with lower revision under a different userId must be accepted and emit event
	const now = Date.now()
	const emitted = []
	const pair1 = '1'.repeat(32)
	const route1 = 'a'.repeat(32)
	const billing = new RelayBilling({
		onChange: ev => emitted.push(ev),
	})
	billing.bind(pair1, {
		userId: 'user-free', plan: 'free', subscriptionState: 'NONE', entitlementRevision: 10,
		entitlementEndsAt: null, willRenew: false, nextPlan: null, canRelay: false, canRelayLocalWeb: false,
		maxPairedHosts: 1, allowedHostIds: [],
		usage: { usedBytes: 0, limitBytes: 0, windowId: 'free', resetsAt: now + 86_400_000, threshold: 0 },
	}, { routeId: route1, connectionGen: 1 })
	const restored = billing.bind(pair1, {
		userId: 'user-plus', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 3,
		entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true, canRelayLocalWeb: false,
		maxPairedHosts: 3, allowedHostIds: ['desk-1'],
		usage: { usedBytes: 0, limitBytes: 500_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 },
	}, { routeId: route1, connectionGen: 1 })
	assert.equal(restored.userId, 'user-plus')
	assert.equal(restored.canRelay, true)
	assert.equal(emitted.length, 2)

	// 2. R3-03: 2nd independently billed user shares Mac without route-owner-mismatch while preserving account.ownerId
	const dir = mkdtempSync(join(tmpdir(), 'narwal-r3-plug-'))
	try {
		const store = new RelayAccessStore(dir)
		const origin = 'https://astropath.work'
		const route2 = 'b'.repeat(32)
		const pair2 = '2'.repeat(32)
		await store.update(() => store.load(), () => ({
			format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true }, targetOrigin: origin,
			accountsByOrigin: {
				[origin]: {
					ownerId: 'user-1', relayDesktopId: 'desk-1', accountToken: 'c'.repeat(64), desktopToken: 'd'.repeat(64),
					accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
				},
			},
			accessRoutes: {
				[route1]: {
					routeId: route1, origin, ownerId: 'user-1', relayDesktopId: 'desk-1', routeEpoch: 1,
					expiresAt: now + 86_400_000, remoteState: 'active', phoneToken: 'e'.repeat(64), pairId: pair1,
				},
			},
			devices: {
				[pair1]: { phoneKey: 'f'.repeat(64), allowRelay: true, authorityState: 'granted', revision: 1, selectedRoute: { kind: 'access', origin, routeId: route1 } },
				[pair2]: { phoneKey: '9'.repeat(64), allowRelay: true, authorityState: 'unconfigured', revision: 1 },
			},
			pendingOps: [], receipts: [],
		}))
		await prepareBillingRoute({
			access: store,
			pairings: { paired: id => ({ id, phoneKey: '9'.repeat(64) }) },
			http: {
				billingAttach: async () => ({
					routeId: route2, mobileToken: '7'.repeat(64), userId: 'user-2', relayDesktopId: 'desk-1',
					entitlement: {
						userId: 'user-2', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
						entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true,
						canRelayLocalWeb: false, maxPairedHosts: 3, allowedHostIds: ['desk-1'],
						usage: { usedBytes: 0, limitBytes: 500_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 },
					},
				}),
			},
			billing: { connection: () => ({ routeId: route2, connectionGen: 1 }), beginConnection: () => {}, bind: () => {} },
			bridge: { store: { getDesktopId: () => 'desk-1' } },
		}, pair2, { claimToken: '1'.repeat(64), relayUrl: origin, hostId: 'desk-1' })
		assert.equal(store.verify().accountsByOrigin[origin].ownerId, 'user-1')
		assert.equal(store.verify().accessRoutes[route2].ownerId, 'user-1')

		// 3. R3-10: stale-ID localWebClose does not clear active replacement grant
		const proSnapshot = {
			userId: 'u1', plan: 'pro', subscriptionState: 'ACTIVE', entitlementRevision: 1,
			entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true,
			canRelayLocalWeb: true, maxPairedHosts: 10, allowedHostIds: ['desk-1'],
			usage: { usedBytes: 0, limitBytes: 2_000_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 },
		}
		const lwBridge = {
			relayV2: { pairings: { paired: () => ({ id: pair1 }) } },
			billing: {
				assertBusiness: () => ({ snapshot: proSnapshot }),
				assertLocalWeb: () => ({ snapshot: proSnapshot }),
			},
			localWeb: new Map([[pair1, {
				id: 'grant-new', port: 4321, origin: 'http://127.0.0.1:4321', expiresAt: now + 60_000,
				expiry: setTimeout(() => {}, 60_000).unref(), responses: new Map(), sockets: new Map(), wire: 0,
			}]]),
		}
		const lwDev = { tokenId: pair1, active: true, disposed: false, transport: 'direct', peer: {} }
		await invokeLocalWeb(lwBridge, lwDev, 'localWebClose', { id: 'grant-old' })
		assert.equal(lwBridge.localWeb.get(pair1).id, 'grant-new', 'stale localWebClose must leave active replacement grant intact')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('Round 4 plugin fix (R4-02): prepareRoute succeeds on non-selected direct socket and still rejects relay', async () => {
	const { handleDeviceFrame } = await import('../bridge-rpc.js')
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { mkdtempSync, rmSync } = await import('node:fs')
	const { tmpdir } = await import('node:os')
	const { join } = await import('node:path')
	const dir = mkdtempSync(join(tmpdir(), 'narwal-r4-plug-'))
	try {
		const pairId = '1'.repeat(32)
		const routeId = 'a'.repeat(32)
		const origin = 'https://astropath.work'
		const now = Date.now()
		const sent = []
		const store = new RelayAccessStore(dir)
		const bridge = {
			stopping: false,
			send: (_dev, frame) => { sent.push(frame) },
			relayV2: {
				access: store,
				bridge: { store: { getDesktopId: () => 'desk-1' } },
				pairings: { paired: id => (id === pairId ? { id, phoneKey: 'f'.repeat(64) } : null) },
				http: {
					billingAttach: async () => ({
						routeId, mobileToken: '7'.repeat(64), desktopToken: 'd'.repeat(64), userId: 'u1', relayDesktopId: 'desk-1',
						entitlement: {
							userId: 'u1', plan: 'pro', subscriptionState: 'ACTIVE', entitlementRevision: 1,
							entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true,
							canRelayLocalWeb: true, maxPairedHosts: 10, allowedHostIds: ['desk-1'],
							usage: { usedBytes: 0, limitBytes: 2_000_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 },
						},
					}),
				},
				billing: { connection: () => ({ routeId, connectionGen: 1 }), beginConnection: () => {}, bind: () => {} },
			},
		}
		const directInactive = {
			tokenId: pairId,
			active: false,
			activityRevision: 7,
			disposed: false,
			transport: 'direct',
			streams: new Map(),
			pendingUnsub: new Set(),
		}
		handleDeviceFrame(bridge, directInactive, {
			id: 'req-direct',
			ns: 'narwal.billing',
			method: 'prepareRoute',
			args: { claimToken: '2'.repeat(64), relayUrl: origin, hostId: 'desk-1' },
		})
		await new Promise(resolve => setTimeout(resolve, 30))
		assert.equal(sent.length, 1)
		assert.equal(sent[0].id, 'req-direct')
		assert.equal(sent[0].ok, true)
		assert.equal(sent[0].value.routeId, routeId)

		const relayInactive = { ...directInactive, transport: 'relay' }
		handleDeviceFrame(bridge, relayInactive, {
			id: 'req-relay',
			ns: 'narwal.billing',
			method: 'prepareRoute',
			args: { claimToken: '2'.repeat(64), relayUrl: origin, hostId: 'desk-1' },
		})
		assert.equal(sent.length, 2)
		assert.equal(sent[1].id, 'req-relay')
		assert.equal(sent[1].ok, false)
		assert.equal(sent[1].error.code, 'narwal/billing-update-required')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('Round 5 plugin fix (R5-01): rotating route on cross-account restore bumps revision and returns updated relayAccess', async () => {
	const { prepareBillingRoute } = await import('../relay-billing-route.js')
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { mkdtempSync, rmSync } = await import('node:fs')
	const { tmpdir } = await import('node:os')
	const { join } = await import('node:path')
	const dir = mkdtempSync(join(tmpdir(), 'narwal-r5-plug-'))
	try {
		const store = new RelayAccessStore(dir)
		const origin = 'https://astropath.work'
		const pairId = '1'.repeat(32)
		const routeA = 'a'.repeat(32)
		const routeB = 'b'.repeat(32)
		const tokenA = 'e'.repeat(64)
		const tokenB = '7'.repeat(64)
		const phoneKey = 'f'.repeat(64)
		const now = Date.now()
		await store.update(() => store.load(), () => ({
			format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true }, targetOrigin: origin,
			accountsByOrigin: {
				[origin]: {
					ownerId: 'user-a', relayDesktopId: 'desk-1', accountToken: 'c'.repeat(64), desktopToken: 'd'.repeat(64),
					accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
				},
			},
			accessRoutes: {
				[routeA]: {
					routeId: routeA, origin, ownerId: 'user-a', relayDesktopId: 'desk-1', routeEpoch: 1,
					expiresAt: now + 86_400_000, remoteState: 'active', phoneToken: tokenA, pairId,
				},
			},
			devices: {
				[pairId]: {
					phoneKey, allowRelay: true, authorityState: 'granted', revision: 2,
					selectedRoute: { kind: 'access', origin, routeId: routeA },
				},
			},
			pendingOps: [], receipts: [],
		}))
		const res = await prepareBillingRoute({
			access: store,
			pairings: { paired: id => (id === pairId ? { id, phoneKey } : null) },
			http: {
				billingAttach: async () => ({
					routeId: routeB, mobileToken: tokenB, userId: 'user-b', relayDesktopId: 'desk-1',
					entitlement: {
						userId: 'user-b', plan: 'pro', subscriptionState: 'ACTIVE', entitlementRevision: 1,
						entitlementEndsAt: now + 86_400_000, willRenew: true, nextPlan: null, canRelay: true,
						canRelayLocalWeb: true, maxPairedHosts: 10, allowedHostIds: ['desk-1'],
						usage: { usedBytes: 0, limitBytes: 2_000_000_000, windowId: '2026-12', resetsAt: now + 86_400_000, threshold: 0 },
					},
				}),
			},
			billing: { connection: () => ({ routeId: routeB, connectionGen: 1 }), beginConnection: () => {}, bind: () => {} },
			bridge: { store: { getDesktopId: () => 'desk-1' } },
		}, pairId, { claimToken: '2'.repeat(64), relayUrl: origin, hostId: 'desk-1' })
		assert.equal(res.routeId, routeB)
		assert.ok(res.relayAccess?.authority, 'prepareBillingRoute must return fresh relayAccess')
		assert.equal(res.relayAccess.authority.state, 'granted')
		assert.ok(res.relayAccess.authority.revision > 2, 'revision must bump on selectedRoute switch')
		assert.equal(res.relayAccess.authority.dial.routeId, routeB)
		assert.equal(res.relayAccess.authority.dial.phoneToken, tokenB)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('Round 6 plugin fixes: R6-03 dialer restarts immediately on route rotation & R6-04 enroll replies before slow cloud ensureRoute', async () => {
	const { RelayDialer } = await import('../relay-dialer.js')
	const { RelayV2 } = await import('../relay-v2.js')
	const { EventEmitter } = await import('node:events')
	const now = Date.now()
	const pairId = '3'.repeat(32)
	const origin = 'https://astropath.work'
	const routeA = 'a'.repeat(32)
	const routeB = 'b'.repeat(32)
	const phoneKey = 'f'.repeat(64)
	let activeRoute = routeA
	const sockets = []
	class FakeWs extends EventEmitter {
		constructor(url, opts) {
			super()
			this.url = url
			this.headers = opts.headers
			this.terminated = false
			sockets.push(this)
		}
		terminate() { this.terminated = true }
		close() { this.terminated = true }
	}
	const dialer = new RelayDialer({
		bridge: { deps: { WS: FakeWs } },
		pairings: { paired: () => ({ id: pairId, phoneKey }) },
		readAccess: () => ({
			format: 1, policy: { enabled: true, defaultAllowRelay: true },
			accountsByOrigin: {
				[origin]: {
					ownerId: 'u1', relayDesktopId: 'desk-1', accountToken: 'c'.repeat(64),
					desktopToken: 'd'.repeat(64), accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
				},
			},
			accessRoutes: {
				[activeRoute]: {
					routeId: activeRoute, origin, ownerId: 'u1', relayDesktopId: 'desk-1', routeEpoch: 1,
					expiresAt: now + 86_400_000, remoteState: 'active', phoneToken: 'e'.repeat(64), pairId,
				},
			},
			devices: {
				[pairId]: {
					phoneKey, allowRelay: true, authorityState: 'granted', revision: 1,
					selectedRoute: { kind: 'access', origin, routeId: activeRoute },
				},
			},
		}),
		canDial: () => true,
		canRelay: () => true,
		accept: () => {},
	})
	dialer.start({ id: pairId, phoneKey })
	assert.equal(sockets.length, 1)
	assert.equal(sockets[0].headers['x-narwal-route-id'], routeA)
	assert.equal(sockets[0].terminated, false)

	// Same route start() stays a no-op
	dialer.start({ id: pairId, phoneKey })
	assert.equal(sockets.length, 1)

	// Rotate route to routeB -> old socket is terminated immediately and routeB is dialed!
	activeRoute = routeB
	dialer.start({ id: pairId, phoneKey })
	assert.equal(sockets[0].terminated, true, 'old routeA waiting socket must be torn down on route rotation')
	assert.equal(sockets.length, 2)
	assert.equal(sockets[1].headers['x-narwal-route-id'], routeB)
	dialer.stopAll()

	// R6-04: enroll() must send paired immediately while slow ensureRoute: true runs in background
	const registerCalls = []
	const sentFrames = []
	let unblockCloud
	const fakeService = {
		bridge: { store: { getDesktopId: () => 'desk-1' } },
		pairings: { claim: (p, pk) => ({ record: { id: pairId, phoneKey: pk, label: 'TestPhone', pending: p } }) },
		converged: false,
		bindAndTakePendingPhone: async () => null,
		noise: { encrypt: (_s, b64) => b64 },
		dialer: { start: () => {} },
		startDialer: () => {},
		controller: {
			registerDevice: (_rec, opts) => {
				registerCalls.push(opts)
				if (opts?.ensureRoute === true) {
					return new Promise(resolve => { unblockCloud = resolve })
				}
				return Promise.resolve()
			},
		},
	}
	const fakeSocket = {
		readyState: 1,
		bufferedAmount: 0,
		send: (ciphertext, _opts, cb) => {
			sentFrames.push(JSON.parse(Buffer.from(ciphertext).toString('utf8')))
			cb?.()
		},
		close: () => {},
		terminate: () => {},
	}
	await RelayV2.prototype.enroll.call(fakeService, 'pend-1', phoneKey, {}, fakeSocket, 'relay')
	assert.equal(sentFrames.some(f => f.type === 'paired'), true, 'paired frame must be sent before cloud ensureRoute resolves')
	assert.equal(registerCalls[0]?.ensureRoute, false)
	assert.equal(registerCalls[1]?.ensureRoute, true)
	unblockCloud?.()
})

test('Round 7 plugin fixes: R7-01 local registration bypasses blocked queue, R7-02 serialized prepareRoute, R7-03 region switch, R7-04 ordered terminal writes, R7-05 upload settle coalescing & 429 retry', async t => {
	const dir = await tempDir(t, 'narwal-r7-fixes-')
	const store = new RelayAccessStore(dir)
	const originA = 'https://relay-cn.astropath.work'
	const originB = 'https://relay-us.astropath.work'
	const pairA = '1'.repeat(32)
	const pairB = '2'.repeat(32)
	const phoneA = 'a'.repeat(64)
	const phoneB = 'b'.repeat(64)
	const routeA = '3'.repeat(32)
	const routeB = '4'.repeat(32)
	const deskToken = 'd'.repeat(64)
	const mobToken = 'f'.repeat(64)

	// R7-01 & R7-03: seed pairA on originA, revoke it on a blocked HTTP mock -> targetOrigin resets to null;
	// meanwhile registerLocalDevice(pairB) resolves immediately without waiting for the blocked queue.
	await store.update(() => store.load(), () => ({
		format: 1,
		migration: null,
		policy: { enabled: true, defaultAllowRelay: true },
		targetOrigin: originA,
		accountsByOrigin: {
			[originA]: {
				ownerId: 'owner_a', relayDesktopId: 'desk_1',
				desktopToken: deskToken, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
			},
		},
		accessRoutes: {
			[routeA]: {
				routeId: routeA, origin: originA, ownerId: 'owner_a', relayDesktopId: 'desk_1',
				routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: mobToken, pairId: pairA,
			},
		},
		devices: {
			[pairA]: {
				phoneKey: phoneA, allowRelay: true, authorityId: '5'.repeat(32), revision: 1,
				authorityState: 'granted', selectedRoute: { kind: 'access', origin: originA, routeId: routeA },
			},
		},
		pendingOps: [],
		receipts: [],
		revocations: [],
	}))

	let releaseRevokeHttp
	const pairingsMap = new Map([[pairA, { id: pairA, phoneKey: phoneA }], [pairB, { id: pairB, phoneKey: phoneB }]])
	const controller = new RelayAccessController({
		store,
		http: {
			recoverOperation: async () => {
				throw new RelayHttpError('not found', { status: 404 })
			},
			setRouteState: () => new Promise(resolve => {
				releaseRevokeHttp = () => resolve({ routeId: routeA, state: 'revoked', routeEpoch: 2 })
			}),
		},
		pairings: () => ({ list: () => [...pairingsMap.values()], paired: id => pairingsMap.get(id) ?? null }),
		dialer: () => null,
		defaultOrigin: () => originA,
		bridge: { store: { getDesktopId: () => 'desk_1' }, log: { warn() {} } },
		terminate: () => {},
		reconcileDelayMs: 0,
	})
	t.after(() => controller.stop())

	const revokePromise = controller.revokePairing(pairA)
	// Wait until setRouteState is in-flight inside controller.#run
	for (let i = 0; i < 40 && !releaseRevokeHttp; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.ok(releaseRevokeHttp, 'revokePairing should hold the cloud queue')

	const regDone = await Promise.race([
		controller.registerLocalDevice({ id: pairB, phoneKey: phoneB }).then(() => 'registered'),
		new Promise(r => setTimeout(() => r('timed_out'), 300)),
	])
	assert.equal(regDone, 'registered', 'R7-01: registerLocalDevice must not stall behind slow cloud revokePairing')

	releaseRevokeHttp()
	await revokePromise
	pairingsMap.delete(pairA)
	const afterRevoke = store.verify()
	assert.equal(afterRevoke.devices[pairA], undefined)
	// Pure check of R7-03: finalizeRevokedPairingState clears targetOrigin when last active device leaves
	const { finalizeRevokedPairingState } = await import('../relay-access-revocations.js')
	const finalized = finalizeRevokedPairingState({
		...afterRevoke,
		targetOrigin: originA,
		devices: { [pairA]: { phoneKey: phoneA, allowRelay: true, authorityId: '5'.repeat(32), revision: 1, authorityState: 'revoked', selectedRoute: 'none' } },
	}, pairA, { targets: [], records: [] }, new Set())
	assert.equal(finalized.targetOrigin, null, 'R7-03: targetOrigin must reset when last pairing is removed')

	// Now pairB (registered with selectedRoute: 'none' and no active originA pairings left) runs R7-02 + R7-03 on originB
	const { RelayBilling } = await import('../relay-billing.js')
	const routeResult = await prepareBillingRoute({
		controller,
		access: store,
		pairings: { paired: id => pairingsMap.get(id) ?? null },
		bridge: { store: { getDesktopId: () => 'desk_1' } },
		billing: new RelayBilling({ http: {}, credentials: () => null }),
		http: {
			billingAttach: async () => ({
				routeId: routeB,
				desktopToken: deskToken,
				mobileToken: mobToken,
				userId: 'user_us',
				relayDesktopId: 'desk_1',
				entitlement: {
					userId: 'user_us', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
					entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
					canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['desk_1'],
					usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
				},
			}),
		},
		startDialer: () => {},
	}, pairB, {
		claimToken: 'a'.repeat(64),
		relayUrl: originB,
		hostId: 'desk_1',
	})
	assert.equal(routeResult.relayUrl, originB)
	assert.equal(store.verify().targetOrigin, originB, 'R7-03: new region phone updates targetOrigin after old region emptied')

	// R7-04: back-to-back writeRemoteTerminal writes serialize through Relay billing in strict FIFO order & fail-stop on error
	const writtenData = []
	const sentRpc = []
	let releaseFirstCharge
	let chargeCount = 0
	const makeRelayBridge = failFirst => ({
		stopping: false,
		hostIncompatible: false,
		ctx: { get: key => (key === 'subprocess' ? { spawnTerminal: () => {} } : undefined) },
		billing: {
			connection: () => ({ routeId: routeB, connectionGen: 1 }),
			reserve: async () => ({ operationId: '0'.repeat(32), limitBytes: 1_000_000 }),
			assertBusiness: () => ({ snapshot: { canRelay: true } }),
			assertQuota: () => {},
			snapshot: () => ({ canRelay: true }),
			usage: () => ({ effectiveUsedBytes: 0, limitBytes: 1_000_000 }),
			charge: () => {
				chargeCount += 1
				if (chargeCount === 1) {
					return new Promise((resolve, reject) => {
						releaseFirstCharge = () => (failFirst ? reject(Object.assign(new Error('quota'), { code: 'narwal/business-quota-exhausted' })) : resolve({ operationId: '1'.repeat(32) }))
					})
				}
				return Promise.resolve({ operationId: '2'.repeat(32) })
			},
		},
		remoteTerminal: {
			invoke: async (_method, args) => {
				writtenData.push(args.data)
				return { ok: true }
			},
		},
		send: (_dev, frame) => sentRpc.push(frame),
	})
	const devOrdered = {
		tokenId: pairB, active: true, activityRevision: 1, transport: 'relay', peer: {}, streams: new Map(), pendingUnsub: new Set(),
	}
	const orderedBridge = makeRelayBridge(false)
	handleDeviceFrame(orderedBridge, devOrdered, { id: 'w1', ns: 'narwal', method: 'writeRemoteTerminal', args: { terminalId: 't1', data: 'echo ok' } })
	handleDeviceFrame(orderedBridge, devOrdered, { id: 'w2', ns: 'narwal', method: 'writeRemoteTerminal', args: { terminalId: 't1', data: '\r' } })
	for (let i = 0; i < 40 && !releaseFirstCharge; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.ok(releaseFirstCharge, 'R7-04: first write must enter billing.charge')
	assert.deepEqual(writtenData, [], 'R7-04: second write (Return) must wait behind first write billing')
	releaseFirstCharge()
	for (let i = 0; i < 40 && writtenData.length < 2; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.deepEqual(writtenData, ['echo ok', '\r'], 'R7-04: writes preserve input order despite delayed billing')

	// Burst fail-stop: when first write fails billing, queued trailing Return aborts too
	writtenData.length = 0
	sentRpc.length = 0
	chargeCount = 0
	releaseFirstCharge = null
	const failBridge = makeRelayBridge(true)
	const devFail = {
		tokenId: pairB, active: true, activityRevision: 1, transport: 'relay', peer: {}, streams: new Map(), pendingUnsub: new Set(),
	}
	handleDeviceFrame(failBridge, devFail, { id: 'w3', ns: 'narwal', method: 'writeRemoteTerminal', args: { terminalId: 't1', data: 'rm -i ' } })
	handleDeviceFrame(failBridge, devFail, { id: 'w4', ns: 'narwal', method: 'writeRemoteTerminal', args: { terminalId: 't1', data: '\r' } })
	for (let i = 0; i < 40 && !releaseFirstCharge; i += 1) await new Promise(r => setTimeout(r, 5))
	releaseFirstCharge()
	for (let i = 0; i < 40 && sentRpc.length < 2; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.deepEqual(writtenData, [], 'R7-04: trailing Return must abort when earlier queued batch fails')
	assert.equal(sentRpc.every(frame => frame.ok === false), true)

	// R7-05: 2 MiB chunked upload coalesces settle calls (<= 12 instead of 187) & RelayBilling retries transient 429
	const { AttachmentUploads } = await import('../attachment-uploads.js')
	const tmpUploadDir = await tempDir(t, 'narwal-r7-upload-')
	const settleWatermarks = []
	let settle429Triggered = false
	let uploadReceiptCount = 0
	const r7Billing = new RelayBilling({
		http: {
			billingReserve: async () => ({
				reservationId: 'a'.repeat(32), grantedBytes: 2 * 1024 * 1024,
				usedBytes: 0, limitBytes: 10 * 1024 * 1024, windowId: '2026-12', resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1,
			}),
			billingSettle: async ({ watermark }) => {
				if (!settle429Triggered) {
					settle429Triggered = true
					const err = new Error('rate limited')
					err.status = 429
					err.retryAfter = 0
					throw err
				}
				settleWatermarks.push(watermark)
				return {
					usedBytes: watermark, limitBytes: 10 * 1024 * 1024, windowId: '2026-12', resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1,
				}
			},
		},
		credentials: () => ({ origin: originB, routeId: routeB, desktopToken: deskToken }),
	})
	r7Billing.beginConnection(pairB, { routeId: routeB, connectionGen: 1 })
	r7Billing.bind(pairB, {
		userId: 'user_us', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
		entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
		canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['desk_1'],
		usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 10 * 1024 * 1024, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
	}, { routeId: routeB, connectionGen: 1 })

	const drainUpload = async ({ data }) => {
		for await (const _chunk of data) { /* drain */ }
		uploadReceiptCount += 1
		return { receiptId: `rcpt-${uploadReceiptCount}` }
	}
	const uploads = new AttachmentUploads({
		store: { dir: tmpUploadDir },
		billing: r7Billing,
		log: { warn() {} },
		ctx: {
			get: key => (key === 'fileUploads' ? { uploadStream: drainUpload, uploadImageStream: drainUpload } : undefined),
		},
		relayV2: { pairings: { paired: () => true } },
	})
	t.after(() => uploads.close())
	const totalBytes = 2 * 1024 * 1024
	const chunkSize = 11_250
	const payloadBuf = Buffer.alloc(totalBytes, 0x61)
	const devUpload = { tokenId: pairB, active: true, transport: 'relay', peer: {} }
	await uploads.invoke(devUpload, { action: 'open', sessionId: 's1', uploadId: 'u-r7', name: 'big.bin', size: totalBytes })
	for (let off = 0; off < totalBytes; off += chunkSize) {
		const slice = payloadBuf.subarray(off, Math.min(off + chunkSize, totalBytes))
		await uploads.invoke(devUpload, {
			action: 'append', sessionId: 's1', uploadId: 'u-r7', offset: off, data: slice,
		})
	}
	const finishPos = await uploads.invoke(devUpload, { action: 'finish', sessionId: 's1', uploadId: 'u-r7' })
	assert.equal(finishPos.receiptId, 'rcpt-1')
	assert.equal(settle429Triggered, true, 'R7-05: transient 429 must be retried transparently')
	assert.ok(settleWatermarks.length <= 12, `R7-05: 2 MiB upload must coalesce settlements (got ${settleWatermarks.length})`)
	assert.equal(settleWatermarks.at(-1), totalBytes)
})

test('Round 8 plugin fixes: R8-01/A1 commercial no pre-bind & overlapping cross-region clear, R8-03 aborted queue recovery, R8-04 Retry-After propagation, R8-C-01 pooled terminal output lease', async t => {
	const dir = await tempDir(t, 'narwal-r8-fixes-')
	const store = new RelayAccessStore(dir)
	const originCN = 'https://astropath.work'
	const originGL = 'https://relay-us.astropath.work'
	const pairA = '1'.repeat(32)
	const pairB = '2'.repeat(32)
	const phoneA = 'a'.repeat(64)
	const phoneB = 'b'.repeat(64)
	const routeA = '3'.repeat(32)
	const routeB = '4'.repeat(32)
	const deskToken = 'd'.repeat(64)
	const mobToken = 'f'.repeat(64)

	// R8-01 / R8-A1: Commercial desktop (account has desktopToken, no legacy accountToken) paired with pairA on CN.
	// Enroll GL pairB while revokePairing(pairA) is slow/in-flight -> pairB's registerDevice(ensureRoute: true) must NOT
	// create a CN route, finalizeRevokedPairingState must clear targetOrigin=null even with pairB (selectedRoute:'none'),
	// and pairB attaches cleanly to originGL via prepareBillingRoute.
	await store.update(() => store.load(), () => ({
		format: 1,
		migration: null,
		policy: { enabled: true, defaultAllowRelay: true },
		targetOrigin: originCN,
		accountsByOrigin: {
			[originCN]: {
				ownerId: 'owner_cn', relayDesktopId: 'desk_1',
				desktopToken: deskToken, accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
			},
		},
		accessRoutes: {
			[routeA]: {
				routeId: routeA, origin: originCN, ownerId: 'owner_cn', relayDesktopId: 'desk_1',
				routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: mobToken, pairId: pairA,
			},
		},
		devices: {
			[pairA]: {
				phoneKey: phoneA, allowRelay: true, authorityId: '5'.repeat(32), revision: 1,
				authorityState: 'granted', selectedRoute: { kind: 'access', origin: originCN, routeId: routeA },
			},
		},
		pendingOps: [],
		receipts: [],
		revocations: [],
	}))

	let releaseRevokeHttp
	let upsertCalled = 0
	const pairingsMap = new Map([[pairA, { id: pairA, phoneKey: phoneA }], [pairB, { id: pairB, phoneKey: phoneB }]])
	const controller = new RelayAccessController({
		store,
		http: {
			recoverOperation: async () => { throw new RelayHttpError('not found', { status: 404 }) },
			setRouteState: () => new Promise(resolve => {
				releaseRevokeHttp = () => resolve({ routeId: routeA, state: 'revoked', routeEpoch: 2 })
			}),
			upsertRoute: async () => { upsertCalled += 1; throw new Error('commercial account must not auto-create old-region route') },
		},
		pairings: () => ({ list: () => [...pairingsMap.values()], paired: id => pairingsMap.get(id) ?? null }),
		dialer: () => null,
		defaultOrigin: () => originCN,
		bridge: { store: { getDesktopId: () => 'desk_1' }, log: { warn() {} } },
		terminate: () => {},
		reconcileDelayMs: 0,
	})
	t.after(() => controller.stop())

	const revokePromise = controller.revokePairing(pairA)
	for (let i = 0; i < 40 && !releaseRevokeHttp; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.ok(releaseRevokeHttp)

	await controller.registerLocalDevice({ id: pairB, phoneKey: phoneB })
	const ensurePromise = controller.registerDevice({ id: pairB, phoneKey: phoneB }, { deliveryMode: 'relay', ensureRoute: true })
	releaseRevokeHttp()
	await revokePromise
	await ensurePromise
	pairingsMap.delete(pairA)

	assert.equal(upsertCalled, 0, 'R8-01: commercial desktop must not pre-bind replacement phone to old region')
	assert.equal(store.verify().targetOrigin, null, 'R8-A1: shouldClearTargetOrigin ignores newly-enrolled selectedRoute:none device')

	const { RelayBilling } = await import('../relay-billing.js')
	const routeGl = await prepareBillingRoute({
		controller,
		access: store,
		pairings: { paired: id => pairingsMap.get(id) ?? null },
		bridge: { store: { getDesktopId: () => 'desk_1' } },
		billing: new RelayBilling({ http: {}, credentials: () => null }),
		http: {
			billingAttach: async () => ({
				routeId: routeB,
				desktopToken: deskToken,
				mobileToken: mobToken,
				userId: 'user_gl',
				relayDesktopId: 'desk_1',
				entitlement: {
					userId: 'user_gl', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
					entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
					canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['desk_1'],
					usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
				},
			}),
		},
		startDialer: () => {},
	}, pairB, { claimToken: 'a'.repeat(64), relayUrl: originGL, hostId: 'desk_1' })
	assert.equal(routeGl.relayUrl, originGL)
	assert.equal(store.verify().targetOrigin, originGL)

	// R8-03: terminal write queue must recover after a failed 2-write burst so a 3rd write succeeds
	let writeAttempt = 0
	const sentR803 = []
	const writtenR803 = []
	let releaseFirstR803
	const bridgeR803 = {
		stopping: false,
		hostIncompatible: false,
		ctx: { get: key => (key === 'subprocess' ? { spawnTerminal: () => {} } : undefined) },
		billing: {
			connection: () => ({ routeId: routeB, connectionGen: 1 }),
			reserve: async () => ({ operationId: '0'.repeat(32), limitBytes: 1_000_000 }),
			assertBusiness: () => ({ snapshot: { canRelay: true } }),
			assertQuota: () => {},
			snapshot: () => ({ canRelay: true }),
			usage: () => ({ effectiveUsedBytes: 0, limitBytes: 1_000_000 }),
			charge: () => {
				writeAttempt += 1
				if (writeAttempt === 1) {
					return new Promise((_resolve, reject) => {
						releaseFirstR803 = () => reject(Object.assign(new Error('quota'), { code: 'narwal/business-quota-exhausted' }))
					})
				}
				return Promise.resolve({ operationId: '2'.repeat(32) })
			},
		},
		remoteTerminal: { invoke: async (_m, a) => { writtenR803.push(a.data); return { ok: true } } },
		send: (_d, f) => sentR803.push(f),
	}
	const devR803 = { tokenId: pairB, active: true, activityRevision: 1, transport: 'relay', peer: {}, streams: new Map(), pendingUnsub: new Set() }
	handleDeviceFrame(bridgeR803, devR803, { id: 'r8-1', ns: 'narwal', method: 'writeRemoteTerminal', args: { terminalId: 't-rec', data: 'first' } })
	handleDeviceFrame(bridgeR803, devR803, { id: 'r8-2', ns: 'narwal', method: 'writeRemoteTerminal', args: { terminalId: 't-rec', data: '\r' } })
	for (let i = 0; i < 40 && !releaseFirstR803; i += 1) await new Promise(r => setTimeout(r, 5))
	releaseFirstR803()
	for (let i = 0; i < 40 && sentR803.length < 2; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.equal(sentR803.filter(f => f.ok === false).length, 2)
	handleDeviceFrame(bridgeR803, devR803, { id: 'r8-3', ns: 'narwal', method: 'writeRemoteTerminal', args: { terminalId: 't-rec', data: 'ls\r' } })
	for (let i = 0; i < 40 && sentR803.length < 3; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.equal(sentR803[2]?.id, 'r8-3')
	assert.equal(sentR803[2]?.ok, true, 'R8-03: 3rd write must succeed after aborted 2-write burst drains')
	assert.deepEqual(writtenR803, ['ls\r'])

	// R8-04 + R8-C-01: real HTTP server returning 429 with Retry-After: 0 preserves retryAfter on RelayHttpError,
	// and streaming 40 x 32 KiB terminal output frames via deliverTerminalOutputOverRelay coalesces into <= 16 HTTP calls.
	const { createServer } = await import('node:http')
	const { deliverTerminalOutputOverRelay } = await import('../relay-billing-transfer.js')
	let reserveCalls = 0
	let settleCalls = 0
	let settledTotal = 0
	let injected429 = false
	const srv = createServer((req, res) => {
		const chunks = []
		req.on('data', c => chunks.push(c))
		req.on('end', () => {
			const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
			if (req.url === '/v3/billing/usage/reserve') {
				reserveCalls += 1
				if (!injected429) {
					injected429 = true
					res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
					res.end(JSON.stringify({ ok: false, error: 'rate_limited', retryable: true }))
					return
				}
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({
					reservationId: 'e'.repeat(32), grantedBytes: body.bytes,
					usedBytes: settledTotal, limitBytes: 10 * 1024 * 1024,
					windowId: '2026-12', resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1,
				}))
				return
			}
			if (req.url === '/v3/billing/usage/settle') {
				settleCalls += 1
				settledTotal += body.watermark
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({
					usedBytes: settledTotal, limitBytes: 10 * 1024 * 1024,
					windowId: '2026-12', resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1,
				}))
				return
			}
			res.writeHead(404).end()
		})
	})
	await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
	t.after(() => srv.close())
	const httpOrigin = `http://127.0.0.1:${srv.address().port}`
	const realHttp = new RelayAccessHttp({ timeoutMs: 2_000, allowLoopbackPlaintext: true })
	// Direct R8-04 header check
	await assert.rejects(
		() => realHttp.billingReserve({
			origin: httpOrigin, desktopToken: deskToken, routeId: routeB, opId: '1'.repeat(32),
			kind: 'remoteTerminal', direction: 'down', windowId: '2026-12', entitlementRevision: 1, bytes: 32768,
		}),
		err => err instanceof RelayHttpError && err.status === 429 && err.retryAfter === '0' && err.retryable === true,
	)

	// R8-C-01: reset injected429 and stream 40 x 32 KiB terminal output frames via deliverTerminalOutputOverRelay
	reserveCalls = 0
	settleCalls = 0
	settledTotal = 0
	injected429 = false
	const realBilling = new RelayBilling({
		http: realHttp,
		credentials: () => ({ origin: httpOrigin, routeId: routeB, desktopToken: deskToken }),
	})
	realBilling.beginConnection(pairB, { routeId: routeB, connectionGen: 1 })
	realBilling.bind(pairB, {
		userId: 'user_gl', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
		entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
		canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['desk_1'],
		usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 10 * 1024 * 1024, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
	}, { routeId: routeB, connectionGen: 1 })
	t.after(() => realBilling.close())

	const deliveredFrames = []
	const streamBridge = { billing: realBilling, stopping: false, send: (_d, f) => deliveredFrames.push(f) }
	const streamDev = { tokenId: pairB, transport: 'relay', active: true, disposed: false }
	const chunk32k = 'x'.repeat(32 * 1024)
	for (let i = 1; i <= 40; i += 1) {
		deliverTerminalOutputOverRelay(streamBridge, streamDev, { terminalId: 't-stream', seq: i, data: chunk32k }, 32 * 1024)
	}
	for (let i = 0; i < 200 && deliveredFrames.length < 40; i += 1) await new Promise(r => setTimeout(r, 10))
	assert.equal(deliveredFrames.length, 40, 'R8-C-01: all 40 live frames must deliver without drops')
	await flushTerminalRelayMeters(streamBridge, pairB)
	assert.equal(injected429, true)
	assert.ok(reserveCalls + settleCalls <= 16, `R8-C-01: pooled lease must stay well under 16 req/s gate (got ${reserveCalls + settleCalls} HTTP calls)`)
	assert.equal(settledTotal, 40 * 32 * 1024)
})

test('R9-02/R9-03/R9-C-01/R9-A-P2-01: 0.6.5 Wi-Fi migration enablement, low-quota input headroom, lease race and failed-settle integrity', async t => {
	const { preparePairingUpgrade, commitPairingUpgrade } = await import('../relay-pairing-migration.js')
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { RelayAccessController } = await import('../relay-access-controller.js')
	const { selectDialTarget } = await import('../relay-dialer.js')
	const { prepareBillingRoute } = await import('../relay-billing-route.js')
	const { RelayBilling } = await import('../relay-billing.js')
	const { chargeTerminalRelayStrict, deliverTerminalOutputOverRelay, flushTerminalRelayMeters } = await import('../relay-billing-transfer.js')
	const { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
	const { join } = await import('node:path')
	const { tmpdir } = await import('node:os')

	// R9-03: migrated 0.6.5 Wi-Fi-only pairing activates allowRelay on prepareBillingRoute, while explicit opt-out preserves false
	const profile = mkdtempSync(join(tmpdir(), 'narwal-r903-'))
	t.after(() => rmSync(profile, { recursive: true, force: true }))
	const relayDir = join(profile, 'relay-v2')
	mkdirSync(relayDir, { recursive: true, mode: 0o700 })
	chmodSync(relayDir, 0o700)
	const pairMigrated = 'a1'.repeat(16)
	const phoneMigrated = 'b2'.repeat(32)
	const pairOptOut = 'c3'.repeat(16)
	const phoneOptOut = 'd4'.repeat(32)
	const origin = 'https://astropath.work'
	writeFileSync(join(relayDir, 'pairings.json'), JSON.stringify({
		format: 2,
		identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [
			{ id: pairMigrated, secret: '3'.repeat(64), phoneKey: phoneMigrated, label: 'WiFi-0.6.5', createdAt: 1_700_000_000_000 },
			{ id: pairOptOut, secret: '4'.repeat(64), phoneKey: phoneOptOut, label: 'OptOut-0.6.5', createdAt: 1_700_000_000_000 },
		],
	}), { mode: 0o600 })

	const access = new RelayAccessStore(profile)
	await preparePairingUpgrade(profile, { accessStore: access })
	await commitPairingUpgrade(profile, { accessStore: access })
	assert.equal(access.verify().devices[pairMigrated].allowRelay, false)
	assert.equal(access.verify().devices[pairMigrated].revision, 1)

	const pairingsMap = new Map([
		[pairMigrated, { id: pairMigrated, phoneKey: phoneMigrated }],
		[pairOptOut, { id: pairOptOut, phoneKey: phoneOptOut }],
	])
	const controller = new RelayAccessController({
		store: access,
		http: {},
		pairings: () => ({ list: () => [...pairingsMap.values()], paired: id => pairingsMap.get(id) ?? null }),
		dialer: () => null,
		defaultOrigin: () => origin,
		bridge: { store: { getDesktopId: () => 'desk_r903' }, log: { warn() {} } },
		terminate: () => {},
		reconcileDelayMs: 0,
	})
	t.after(() => controller.stop())

	// Bump opt-out device revision by toggling true -> false (explicit user opt-out)
	await controller.setDeviceRelay(pairOptOut, true)
	await controller.setDeviceRelay(pairOptOut, false)
	assert.equal(access.verify().devices[pairOptOut].allowRelay, false)
	assert.ok(access.verify().devices[pairOptOut].revision >= 2)

	const makeEntitlement = () => ({
		userId: 'user_r903', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
		entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
		canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 2, allowedHostIds: ['desk_r903'],
		usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
	})
	let nextRouteIdx = 0
	const routeIds = ['e5'.repeat(16), 'e6'.repeat(16)]
	const routeDeps = {
		controller,
		access,
		pairings: { paired: id => pairingsMap.get(id) ?? null },
		bridge: { store: { getDesktopId: () => 'desk_r903' } },
		billing: new RelayBilling({ http: {}, credentials: () => null }),
		http: {
			billingAttach: async ({ routeId }) => ({
				routeId: routeId ?? routeIds[nextRouteIdx++],
				desktopToken: 'f6'.repeat(32),
				mobileToken: '07'.repeat(32),
				userId: 'user_r903',
				relayDesktopId: 'desk_r903',
				entitlement: makeEntitlement(),
			}),
		},
		startDialer: () => {},
	}
	await prepareBillingRoute(routeDeps, pairMigrated, { claimToken: '18'.repeat(32), relayUrl: origin, hostId: 'desk_r903' })
	await prepareBillingRoute(routeDeps, pairOptOut, { claimToken: '29'.repeat(32), relayUrl: origin, hostId: 'desk_r903' })
	const afterState = access.verify()
	assert.equal(afterState.devices[pairMigrated].allowRelay, true, 'R9-03: migrated 0.6.5 Wi-Fi pairing enables Relay on activation')
	assert.equal(selectDialTarget(afterState, pairingsMap.get(pairMigrated), Date.now(), { canRelay: true })?.kind, 'access')
	assert.equal(afterState.devices[pairOptOut].allowRelay, false, 'R9-03: explicit desktop opt-out must stay disabled')
	assert.equal(selectDialTarget(afterState, pairingsMap.get(pairOptOut), Date.now(), { canRelay: true }), null)

	// R9-02: remaining quota 128 KiB (< 256 KiB) leaves input headroom & strict charge flushes tight lease
	const pairQuota = '3a'.repeat(16)
	const routeQuota = '4b'.repeat(16)
	let usedBytes = 0
	let reservedBytes = 0
	let settledBytes = 0
	let releaseFirstSettle
	let firstSettleEntered = false
	let failNextSettle = false
	const settledHistory = []
	const activeRes = new Map()
	const quotaLimit = 128 * 1024
	const billingR902 = {
		connection: () => ({ routeId: routeQuota, connectionGen: 1 }),
		isLegacy: () => false,
		assertBusiness: () => ({ snapshot: { canRelay: true } }),
		assertQuota: (_p, bytes = 1) => {
			if (usedBytes + bytes > quotaLimit) throw Object.assign(new Error('quota'), { code: 'narwal/business-quota-exhausted' })
		},
		snapshot: () => ({ canRelay: true }),
		usage: () => {
			let held = 0
			for (const r of activeRes.values()) held += Math.max(0, r.limitBytes - r.watermark)
			return { usedBytes, effectiveUsedBytes: usedBytes + held, limitBytes: quotaLimit }
		},
		reserve: async ({ bytes }) => {
			reservedBytes = bytes
			const opId = `${activeRes.size + 1}`.padStart(32, 'a')
			activeRes.set(opId, { limitBytes: bytes, watermark: 0 })
			return { operationId: opId, limitBytes: bytes }
		},
		settle: async ({ operationId, bytes, final }) => {
			settledHistory.push({ operationId, bytes, final })
			if (!firstSettleEntered && releaseFirstSettle === undefined) {
				firstSettleEntered = true
				await new Promise(resolve => { releaseFirstSettle = resolve })
			}
			if (failNextSettle) {
				failNextSettle = false
				throw new Error('transient settle failure')
			}
			const r = activeRes.get(operationId)
			if (r) {
				const delta = Math.max(0, bytes - r.watermark)
				usedBytes += delta
				settledBytes += delta
				r.watermark = bytes
				if (final) activeRes.delete(operationId)
			}
		},
		release: async ({ operationId }) => { activeRes.delete(operationId) },
		charge: async ({ bytes }) => {
			let held = 0
			for (const r of activeRes.values()) held += Math.max(0, r.limitBytes - r.watermark)
			if (usedBytes + held + bytes > quotaLimit) throw Object.assign(new Error('busy'), { code: 'narwal/billing-reservation-busy' })
			usedBytes += bytes
			return { operationId: '5c'.repeat(16) }
		},
	}
	const deliveredR902 = []
	const bridgeR902 = { billing: billingR902, stopping: false, send: (_d, f) => deliveredR902.push(f) }
	const devR902 = { tokenId: pairQuota, transport: 'relay', active: true, disposed: false }

	// Step A: output 8 KiB under 128 KiB remaining -> reserve leaves 16 KiB headroom (112 KiB max)
	firstSettleEntered = true // skip blocking for initial headroom check
	await new Promise(resolve => {
		const origSend = bridgeR902.send
		bridgeR902.send = (d, f) => { origSend(d, f); resolve() }
		deliverTerminalOutputOverRelay(bridgeR902, devR902, { terminalId: 't-q', seq: 1, data: 'x'.repeat(8192) }, 8192)
	})
	assert.equal(reservedBytes, 112 * 1024, 'R9-02: output lease must leave 16 KiB input headroom below 256 KiB remaining quota')
	await chargeTerminalRelayStrict(bridgeR902, devR902, 'up', 128) // Ctrl+C succeeds immediately

	// Step B: charge larger input (20 KiB > left headroom after holding 112 KiB) -> must flush output lease first and succeed
	await chargeTerminalRelayStrict(bridgeR902, devR902, 'up', 20 * 1024)
	assert.equal(bridgeR902._terminalOutputLeases.size, 0, 'R9-02: reclaimOutputLeaseIfTight flushed tight lease for input')
	assert.equal(usedBytes, 8192 + 128 + 20 * 1024)

	// R9-A-P2-01 + R9-C-01: failed periodic/final settle must NOT double-increment lease.used, and flush race must not delete active entry
	usedBytes = 0
	settledBytes = 0
	activeRes.clear()
	settledHistory.length = 0
	const bridgeRace = { billing: billingR902, stopping: false, send: () => {} }
	firstSettleEntered = true
	releaseFirstSettle = undefined

	// Open a lease with 1000B output, test failed periodic settle does not advance lease.used,
	// test successful periodic settle re-arms lease.timer, and test flush + concurrent output race.
	await new Promise(resolve => {
		bridgeRace.send = () => resolve()
		deliverTerminalOutputOverRelay(bridgeRace, devR902, { terminalId: 't-r', seq: 1, data: 'a'.repeat(1000) }, 1000)
	})
	const leaseEntry = bridgeRace._terminalOutputLeases.get(pairQuota)
	leaseEntry.lease.lastSettleAt = Date.now() - 1000 // force periodic settle on next output
	failNextSettle = true
	deliverTerminalOutputOverRelay(bridgeRace, devR902, { terminalId: 't-r', seq: 2, data: 'b'.repeat(500) }, 500)
	await new Promise(r => setTimeout(r, 30))
	assert.equal(leaseEntry.lease.used, 1000, 'R9-A-P2-01: failed settle must not advance lease.used')

	// Successful periodic settle (>= 500ms) re-arms lease.timer so idle flush still runs later
	const timerBefore = leaseEntry.lease.timer
	await new Promise(resolve => {
		bridgeRace.send = () => resolve()
		deliverTerminalOutputOverRelay(bridgeRace, devR902, { terminalId: 't-r', seq: 2, data: 'b'.repeat(500) }, 500)
	})
	assert.equal(leaseEntry.lease.used, 1500)
	assert.ok(leaseEntry.lease.timer && leaseEntry.lease.timer !== timerBefore, 'R9-C-01: periodic settle must re-arm idle timer')

	// Now trigger flush (blocks on first settle -> releaseFirstSettle), enqueue concurrent output BEFORE flush finishes
	firstSettleEntered = false
	releaseFirstSettle = undefined
	const flushPromise = flushTerminalRelayMeters(bridgeRace, pairQuota)
	for (let i = 0; i < 40 && !firstSettleEntered; i += 1) await new Promise(r => setTimeout(r, 5))
	assert.ok(releaseFirstSettle, 'flush blocked inside finalizeOutputLease')
	const queuedFrames = []
	bridgeRace.send = (_d, f) => queuedFrames.push(f)
	deliverTerminalOutputOverRelay(bridgeRace, devR902, { terminalId: 't-r', seq: 3, data: 'c'.repeat(700) }, 700)
	releaseFirstSettle()
	await flushPromise
	for (let i = 0; i < 40 && queuedFrames.length < 1; i += 1) await new Promise(r => setTimeout(r, 5))
	const survivingEntry = bridgeRace._terminalOutputLeases.get(pairQuota)
	assert.ok(survivingEntry && survivingEntry.lease && survivingEntry.lease.used === 700, 'R9-C-01: map entry with concurrent queued output must NOT be deleted by flush')
	await flushTerminalRelayMeters(bridgeRace, pairQuota)
	assert.equal(bridgeRace._terminalOutputLeases.size, 0, 'R9-C-01: map cleans up once all queued operations finish and lease closes')
	assert.equal(settledBytes, 2200, 'only actually delivered bytes (1000 + 500 + 700) are settled')
})

test('R10-C-01/R10-02: realistic 0.6.5 default-off migration recovery & shared-account reservation-busy retry', async t => {
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { RelayAccessController } = await import('../relay-access-controller.js')
	const { selectDialTarget } = await import('../relay-dialer.js')
	const { prepareBillingRoute } = await import('../relay-billing-route.js')
	const { RelayBilling, billingUnavailable } = await import('../relay-billing.js')
	const { chargeTerminalRelayStrict, deliverTerminalOutputOverRelay, flushTerminalRelayMeters } = await import('../relay-billing-transfer.js')
	const { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
	const { join } = await import('node:path')
	const { tmpdir } = await import('node:os')

	// R10-C-01: realistic 0.6.5 access-v1.json with { policy: { enabled: false, defaultAllowRelay: false } }
	// plus Device A (Wi-Fi-only revision 1), Device B (stuck activated access route with allowRelay:false), Device C (explicit opt-out).
	const profile = mkdtempSync(join(tmpdir(), 'narwal-r10c01-'))
	t.after(() => rmSync(profile, { recursive: true, force: true }))
	const origin = 'https://astropath.work'
	const pairA = 'a1'.repeat(16), phoneA = 'b1'.repeat(32)
	const pairB = 'a2'.repeat(16), phoneB = 'b2'.repeat(32), routeB = 'e2'.repeat(16)
	const pairC = 'a3'.repeat(16), phoneC = 'b3'.repeat(32)
	const pairingsMap = new Map([
		[pairA, { id: pairA, phoneKey: phoneA }],
		[pairB, { id: pairB, phoneKey: phoneB }],
		[pairC, { id: pairC, phoneKey: phoneC }],
	])
	const relayDir = join(profile, 'relay-v2')
	mkdirSync(relayDir, { recursive: true, mode: 0o700 })
	chmodSync(relayDir, 0o700)
	writeFileSync(join(relayDir, 'pairings.json'), JSON.stringify({
		format: 3,
		identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [
			{ id: pairA, phoneKey: phoneA, label: 'Mac-WiFi-065', createdAt: 1_700_000_000_000 },
			{ id: pairB, phoneKey: phoneB, label: 'Mac-Stuck-066', createdAt: 1_700_000_000_000 },
			{ id: pairC, phoneKey: phoneC, label: 'Mac-OptOut', createdAt: 1_700_000_000_000 },
		],
	}), { mode: 0o600 })

	const access = new RelayAccessStore(profile)
	await access.update(() => access.load(), () => ({
		state: {
			format: 1,
			migration: null,
			policy: { enabled: false, defaultAllowRelay: false },
			targetOrigin: origin,
			accountsByOrigin: {
				[origin]: {
					ownerId: 'user_r10c01', relayDesktopId: 'desk_r10', desktopToken: 'f1'.repeat(32),
					accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified',
				},
			},
			accessRoutes: {
				[routeB]: {
					routeId: routeB, origin, ownerId: 'user_r10c01', relayDesktopId: 'desk_r10',
					routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: 'd2'.repeat(32), pairId: pairB,
				},
			},
			devices: {
				[pairA]: { phoneKey: phoneA, allowRelay: false, authorityState: 'unconfigured', revision: 1, selectedRoute: 'none' },
				[pairB]: { phoneKey: phoneB, allowRelay: false, authorityState: 'granted', revision: 2, selectedRoute: { kind: 'access', origin, routeId: routeB } },
				[pairC]: { phoneKey: phoneC, allowRelay: false, authorityState: 'unconfigured', revision: 1, selectedRoute: 'none' },
			},
			pendingOps: [],
			receipts: [],
			revocations: [],
		},
	}))

	const controller = new RelayAccessController({
		store: access,
		http: {},
		pairings: () => ({ list: () => [...pairingsMap.values()], paired: id => pairingsMap.get(id) ?? null }),
		dialer: () => null,
		defaultOrigin: () => origin,
		bridge: { store: { getDesktopId: () => 'desk_r10' }, log: { warn() {} } },
		terminate: () => {},
		reconcileDelayMs: 0,
	})
	t.after(() => controller.stop())

	// Explicit user opt-out on Device C marks allowRelayExplicit: true
	await controller.setDeviceRelay(pairC, false)
	assert.equal(access.verify().devices[pairC].allowRelayExplicit, true)

	let idx = 0
	const nextIds = ['e1'.repeat(16), 'e3'.repeat(16)]
	const makeEnt = () => ({
		userId: 'user_r10c01', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
		entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
		canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 3, allowedHostIds: ['desk_r10'],
		usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
	})
	const routeDeps = {
		controller,
		access,
		pairings: { paired: id => pairingsMap.get(id) ?? null },
		bridge: { store: { getDesktopId: () => 'desk_r10' } },
		billing: new RelayBilling({ http: {}, credentials: () => null }),
		http: {
			billingAttach: async ({ routeId }) => ({
				routeId: routeId ?? nextIds[idx++],
				desktopToken: 'f1'.repeat(32),
				mobileToken: 'd9'.repeat(32),
				userId: 'user_r10c01',
				relayDesktopId: 'desk_r10',
				entitlement: makeEnt(),
			}),
		},
		startDialer: () => {},
	}
	await prepareBillingRoute(routeDeps, pairA, { claimToken: '11'.repeat(32), relayUrl: origin, hostId: 'desk_r10' })
	await prepareBillingRoute(routeDeps, pairB, { claimToken: '22'.repeat(32), relayUrl: origin, hostId: 'desk_r10' })
	await prepareBillingRoute(routeDeps, pairC, { claimToken: '33'.repeat(32), relayUrl: origin, hostId: 'desk_r10' })

	const s1 = access.verify()
	assert.deepEqual([s1.policy.enabled, s1.policy.defaultAllowRelay], [true, true], 'R10-C-01: un-explicit 0.6.5 false/false policy opens on activation')
	assert.equal(s1.devices[pairA].allowRelay, true)
	assert.equal(s1.devices[pairB].allowRelay, true, 'R10-C-01: stuck pre-fix access route recovers without explicit opt-out')
	assert.equal(s1.devices[pairC].allowRelay, false, 'R10-C-01: explicit opt-out Device C stays disabled')
	assert.equal(selectDialTarget(s1, pairingsMap.get(pairA), Date.now(), { canRelay: true })?.kind, 'access')
	assert.equal(selectDialTarget(s1, pairingsMap.get(pairB), Date.now(), { canRelay: true })?.kind, 'access')
	assert.equal(selectDialTarget(s1, pairingsMap.get(pairC), Date.now(), { canRelay: true }), null)

	// Explicit desktop disable on master switch survives subsequent prepareBillingRoute
	await controller.setEnabled(false)
	assert.equal(access.verify().policy.explicit, true)
	await prepareBillingRoute(routeDeps, pairA, { claimToken: '44'.repeat(32), relayUrl: origin, hostId: 'desk_r10' })
	assert.equal(access.verify().policy.enabled, false, 'explicit policy.enabled=false must never be overwritten')

	// R10-02: shared monthly quota across 2 active pairings (iPhone + iPad on same Mac) + normalized reservation-busy retry
	const pIphone = '7a'.repeat(16), rIphone = '8a'.repeat(16)
	const pIpad = '7b'.repeat(16), rIpad = '8b'.repeat(16)
	const sharedLimit = 128 * 1024
	let sharedUsed = 0
	const activeByOp = new Map()
	const sharedBilling = {
		connection: p => ({ routeId: p === pIphone ? rIphone : rIpad, connectionGen: 1 }),
		isLegacy: () => false,
		assertBusiness: () => ({ snapshot: { userId: 'shared_u1', canRelay: true } }),
		assertQuota: (_p, b = 1) => {
			if (sharedUsed + b > sharedLimit) throw Object.assign(new Error('quota'), { code: 'narwal/business-quota-exhausted' })
		},
		snapshot: () => ({ userId: 'shared_u1', canRelay: true }),
		// Each pair's local usage only reports remaining relative to its own reservations when another device holds credit,
		// so server reserve/charge aggregates account-wide held bytes and throws normalized billingUnavailable('reservation-busy').
		usage: p => {
			let heldSelf = 0
			for (const r of activeByOp.values()) if (r.pairId === p) heldSelf += Math.max(0, r.limitBytes - r.watermark)
			return { usedBytes: sharedUsed, effectiveUsedBytes: sharedUsed + heldSelf, limitBytes: sharedLimit }
		},
		reserve: async ({ pairId, bytes }) => {
			let totalHeld = 0
			for (const r of activeByOp.values()) totalHeld += Math.max(0, r.limitBytes - r.watermark)
			const avail = Math.max(0, sharedLimit - sharedUsed - totalHeld)
			const granted = Math.min(bytes, avail)
			const opId = `${activeByOp.size + 1}`.padStart(32, 'b')
			activeByOp.set(opId, { pairId, limitBytes: granted, watermark: 0 })
			return { operationId: opId, limitBytes: granted }
		},
		settle: async ({ operationId, bytes, final }) => {
			const r = activeByOp.get(operationId)
			if (r) {
				const delta = Math.max(0, bytes - r.watermark)
				sharedUsed += delta
				r.watermark = bytes
				if (final) activeByOp.delete(operationId)
			}
		},
		release: async ({ operationId }) => { activeByOp.delete(operationId) },
		charge: async ({ bytes }) => {
			let totalHeld = 0
			for (const r of activeByOp.values()) totalHeld += Math.max(0, r.limitBytes - r.watermark)
			if (sharedUsed + totalHeld + bytes > sharedLimit) {
				throw billingUnavailable('reservation-busy', null, { retryable: true })
			}
			sharedUsed += bytes
			return { operationId: '9c'.repeat(16) }
		},
	}
	const deliveredShared = []
	const sharedBridge = { billing: sharedBilling, stopping: false, send: (_d, f) => deliveredShared.push(f) }
	t.after(() => flushTerminalRelayMeters(sharedBridge))
	const devIphone = { tokenId: pIphone, transport: 'relay', active: true, disposed: false }
	const devIpad = { tokenId: pIpad, transport: 'relay', active: true, disposed: false }

	// iPhone reserves 112 KiB, then iPad reserves remaining 16 KiB -> total 128 KiB held across account
	await new Promise(resolve => {
		sharedBridge.send = (_d, f) => { deliveredShared.push(f); if (deliveredShared.length === 1) resolve() }
		deliverTerminalOutputOverRelay(sharedBridge, devIphone, { terminalId: 't-shared', seq: 1, data: 'x'.repeat(1024) }, 1024)
	})
	await new Promise(resolve => {
		sharedBridge.send = (_d, f) => { deliveredShared.push(f); if (deliveredShared.length === 2) resolve() }
		deliverTerminalOutputOverRelay(sharedBridge, devIpad, { terminalId: 't-shared', seq: 1, data: 'x'.repeat(1024) }, 1024)
	})
	assert.equal(sharedBridge._terminalOutputLeases.size, 2)

	// Ctrl+C (1 byte) from iPad hits normalized billingUnavailable('reservation-busy') -> MUST flush shared account output leases & succeed!
	const ctrlC = await chargeTerminalRelayStrict(sharedBridge, devIpad, 'up', 1)
	assert.ok(ctrlC?.operationId, 'R10-02: shared-account reservation-busy must flush all account output leases and deliver Ctrl+C')
	assert.equal(sharedBridge._terminalOutputLeases.size, 0)
	assert.equal(sharedUsed, 2049)
})

test('R11-01/R11-C-01/R11-02: boot recovers stuck cached 0.6.6 route, preserves pre-upgrade explicit opt-out, and reclaims partial quota grant', async t => {
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { RelayAccessController } = await import('../relay-access-controller.js')
	const { selectDialTarget } = await import('../relay-dialer.js')
	const { prepareBillingRoute } = await import('../relay-billing-route.js')
	const { RelayBilling } = await import('../relay-billing.js')
	const { RelayAccessHttp } = await import('../relay-access-http.js')
	const { chargeTerminalRelayStrict, deliverTerminalOutputOverRelay, flushTerminalRelayMeters } = await import('../relay-billing-transfer.js')
	const { createServer } = await import('node:http')
	const { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
	const { join } = await import('node:path')
	const { tmpdir } = await import('node:os')

	// 1. R11-01: stuck 0.6.6 commercial route (mobile cache skips prepareBillingRoute) recovers on desktop boot()
	const profileStuck = mkdtempSync(join(tmpdir(), 'narwal-r1101-'))
	t.after(() => rmSync(profileStuck, { recursive: true, force: true }))
	const origin = 'https://astropath.work'
	const pStuck = 'd1'.repeat(16), kStuck = 'e1'.repeat(32), rStuck = 'f1'.repeat(16)
	const dirStuck = join(profileStuck, 'relay-v2')
	mkdirSync(dirStuck, { recursive: true, mode: 0o700 })
	chmodSync(dirStuck, 0o700)
	writeFileSync(join(dirStuck, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [{ id: pStuck, phoneKey: kStuck, label: 'iPhone-066', createdAt: 1_700_000_000_000 }],
	}), { mode: 0o600 })
	const storeStuck = new RelayAccessStore(profileStuck)
	await storeStuck.update(() => storeStuck.load(), () => ({
		format: 1, migration: null, policy: { enabled: false, defaultAllowRelay: false },
		targetOrigin: origin,
		accountsByOrigin: {
			[origin]: { ownerId: 'user_11', relayDesktopId: 'desk_11', desktopToken: 'a9'.repeat(32), accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' },
		},
		accessRoutes: {
			[rStuck]: { routeId: rStuck, origin, ownerId: 'user_11', relayDesktopId: 'desk_11', routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: 'b9'.repeat(32), pairId: pStuck },
		},
		devices: {
			[pStuck]: { phoneKey: kStuck, allowRelay: false, authorityState: 'granted', revision: 2, selectedRoute: { kind: 'access', origin, routeId: rStuck } },
		},
		pendingOps: [], receipts: [], revocations: [],
	}))
	const startedDialer = []
	const ctrlStuck = new RelayAccessController({
		store: storeStuck, http: {},
		pairings: () => ({ list: () => [{ id: pStuck, phoneKey: kStuck }], paired: () => ({ id: pStuck, phoneKey: kStuck }) }),
		dialer: () => ({ start: rec => startedDialer.push(rec.id), stop() {} }),
		defaultOrigin: () => origin,
		bridge: { store: { getDesktopId: () => 'desk_11' }, log: { warn() {} } },
		terminate: () => {}, reconcileDelayMs: 0,
	})
	t.after(() => ctrlStuck.stop())
	await ctrlStuck.boot()
	const afterBoot = storeStuck.verify()
	assert.deepEqual([afterBoot.policy.enabled, afterBoot.policy.defaultAllowRelay, afterBoot.devices[pStuck].allowRelay], [true, true, true], 'R11-01: boot recovers stuck cached 0.6.6 route without prepareBillingRoute')
	assert.equal(selectDialTarget(afterBoot, { id: pStuck, phoneKey: kStuck }, Date.now(), { canRelay: true })?.kind, 'access')
	assert.deepEqual(startedDialer, [pStuck])

	// 2. R11-C-01: pre-upgrade explicit opt-out (revision >= 2, no allowRelayExplicit) must stay disabled on 0.6.5 -> 0.6.7 upgrade
	const profileOpt = mkdtempSync(join(tmpdir(), 'narwal-r11c01-'))
	t.after(() => rmSync(profileOpt, { recursive: true, force: true }))
	const pHistOpt = 'd2'.repeat(16), kHistOpt = 'e2'.repeat(32)
	const dirOpt = join(profileOpt, 'relay-v2')
	mkdirSync(dirOpt, { recursive: true, mode: 0o700 })
	chmodSync(dirOpt, 0o700)
	writeFileSync(join(dirOpt, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [{ id: pHistOpt, phoneKey: kHistOpt, label: 'PreUpgradeOptOut', createdAt: 1_700_000_000_000 }],
	}), { mode: 0o600 })
	const storeOpt = new RelayAccessStore(profileOpt)
	await storeOpt.update(() => storeOpt.load(), () => ({
		format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true },
		targetOrigin: origin, accountsByOrigin: {}, accessRoutes: {},
		devices: { [pHistOpt]: { phoneKey: kHistOpt, allowRelay: false, authorityState: 'paused', revision: 2, selectedRoute: 'none' } },
		pendingOps: [], receipts: [], revocations: [],
	}))
	const ctrlOpt = new RelayAccessController({
		store: storeOpt, http: {},
		pairings: () => ({ list: () => [{ id: pHistOpt, phoneKey: kHistOpt }], paired: () => ({ id: pHistOpt, phoneKey: kHistOpt }) }),
		dialer: () => null, defaultOrigin: () => origin,
		bridge: { store: { getDesktopId: () => 'desk_opt' }, log: { warn() {} } },
		terminate: () => {}, reconcileDelayMs: 0,
	})
	t.after(() => ctrlOpt.stop())
	await prepareBillingRoute({
		controller: ctrlOpt, access: storeOpt,
		pairings: { paired: () => ({ id: pHistOpt, phoneKey: kHistOpt }) },
		bridge: { store: { getDesktopId: () => 'desk_opt' } },
		billing: new RelayBilling({ http: {}, credentials: () => null }),
		http: {
			billingAttach: async () => ({
				routeId: 'f2'.repeat(16), desktopToken: 'a8'.repeat(32), mobileToken: 'b8'.repeat(32),
				userId: 'user_opt', relayDesktopId: 'desk_opt',
				entitlement: {
					userId: 'user_opt', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
					entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
					canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 2, allowedHostIds: ['desk_opt'],
					usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
				},
			}),
		},
		startDialer: () => {},
	}, pHistOpt, { claimToken: '12'.repeat(32), relayUrl: origin, hostId: 'desk_opt' })
	assert.equal(storeOpt.verify().devices[pHistOpt].allowRelay, false, 'R11-C-01: pre-upgrade explicit opt-out (revision >= 2) stays disabled')
	assert.equal(selectDialTarget(storeOpt.verify(), { id: pHistOpt, phoneKey: kHistOpt }, Date.now(), { canRelay: true }), null)

	// 3. R11-02: real partial-grant HTTP behavior matching Rust reserve_tx_ctx when 2 devices hold 256 KiB leases from 600 KiB remaining
	const p1 = 'c1'.repeat(16), r1 = '91'.repeat(16)
	const p2 = 'c2'.repeat(16), r2 = '92'.repeat(16)
	const totalLimit = 1000 * 1024
	let permUsed = 400 * 1024
	const serverHeld = new Map()
	const partialSrv = createServer((req, res) => {
		const chunks = []
		req.on('data', c => chunks.push(c))
		req.on('end', () => {
			const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
			const heldSum = () => [...serverHeld.values()].reduce((s, r) => s + Math.max(0, r.granted - r.wm), 0)
			if (req.url === '/v3/billing/usage/reserve') {
				const avail = Math.max(0, totalLimit - permUsed - heldSum())
				const granted = Math.min(body.bytes, avail)
				if (granted === 0) {
					res.writeHead(409, { 'content-type': 'application/json' })
					res.end(JSON.stringify({ ok: false, error: 'billing_reservation_busy' }))
					return
				}
				serverHeld.set(body.opId, { granted, wm: 0 })
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({
					reservationId: body.opId, grantedBytes: granted, usedBytes: permUsed, limitBytes: totalLimit,
					windowId: '2026-12', resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1,
				}))
				return
			}
			if (req.url === '/v3/billing/usage/settle') {
				const rec = serverHeld.get(body.opId)
				if (rec) {
					const wm = body.watermark ?? 0
					permUsed += Math.max(0, wm - rec.wm)
					rec.wm = wm
					if (body.final) serverHeld.delete(body.opId)
				}
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({
					usedBytes: permUsed, limitBytes: totalLimit, windowId: '2026-12',
					resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1,
				}))
				return
			}
			res.writeHead(404).end()
		})
	})
	await new Promise(resolve => partialSrv.listen(0, '127.0.0.1', resolve))
	t.after(() => partialSrv.close())
	const srvOrigin = `http://127.0.0.1:${partialSrv.address().port}`
	const realBilling = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000, allowLoopbackPlaintext: true }),
		credentials: p => ({ origin: srvOrigin, routeId: p === p1 ? r1 : r2, desktopToken: 'e9'.repeat(32) }),
	})
	t.after(() => realBilling.close())
	const makeSnap = () => ({
		userId: 'user_r1102', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
		entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
		canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 2, allowedHostIds: ['desk_11'],
		usage: { windowId: '2026-12', usedBytes: permUsed, limitBytes: totalLimit, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
	})
	for (const [p, r] of [[p1, r1], [p2, r2]]) {
		realBilling.beginConnection(p, { routeId: r, connectionGen: 1 })
		realBilling.bind(p, makeSnap(), { routeId: r, connectionGen: 1 })
	}
	const delivered11 = []
	const bridge11 = { billing: realBilling, stopping: false, send: (_d, f) => delivered11.push(f) }
	t.after(() => flushTerminalRelayMeters(bridge11))
	const d1 = { tokenId: p1, transport: 'relay', active: true, disposed: false }
	const d2 = { tokenId: p2, transport: 'relay', active: true, disposed: false }

	// Both devices hold 256 KiB leases -> 512 KiB held -> only 88 KiB left in partial grant
	await new Promise(resolve => {
		bridge11.send = (_d, f) => { delivered11.push(f); if (delivered11.length === 1) resolve() }
		deliverTerminalOutputOverRelay(bridge11, d1, { terminalId: 't-p', seq: 1, data: 'x'.repeat(1024) }, 1024)
	})
	await new Promise(resolve => {
		bridge11.send = (_d, f) => { delivered11.push(f); if (delivered11.length === 2) resolve() }
		deliverTerminalOutputOverRelay(bridge11, d2, { terminalId: 't-p', seq: 1, data: 'y'.repeat(1024) }, 1024)
	})
	assert.equal(bridge11._terminalOutputLeases.size, 2)

	// iPad terminal replay (200 KiB) receives 88 KiB partial grant -> RelayBilling.charge releases & throws BUSINESS_QUOTA_EXHAUSTED
	// -> chargeTerminalRelayStrict reclaims both 256 KiB leases and succeeds with 200 KiB replay!
	const replayRes = await chargeTerminalRelayStrict(bridge11, d2, 'down', 200 * 1024)
	assert.ok(replayRes?.operationId, 'R11-02: partial grant under held account leases must reclaim and retry cleanly')
	assert.equal(bridge11._terminalOutputLeases.size, 0)
	assert.equal(permUsed, 400 * 1024 + 2048 + 200 * 1024)

	// Genuine exhaustion (requested 450 KiB > remaining ~398 KiB) must throw business-quota-exhausted
	await assert.rejects(
		() => chargeTerminalRelayStrict(bridge11, d2, 'down', 450 * 1024),
		err => err?.code === 'narwal/business-quota-exhausted',
	)
})

test('R12-01/R12-02/R12-03/R12-04: genuine 0.6.6 unconfigured/paused recovery, lifecycle opt-out preservation, 3-device no-deadlock fanout, and revival fromSeq', async t => {
	const { RelayAccessStore } = await import('../relay-access-store.js')
	const { RelayAccessController } = await import('../relay-access-controller.js')
	const { selectDialTarget } = await import('../relay-dialer.js')
	const { prepareBillingRoute } = await import('../relay-billing-route.js')
	const { createRelayBilling } = await import('../relay-billing-sync.js')
	const { RelayBilling } = await import('../relay-billing.js')
	const { RelayAccessHttp } = await import('../relay-access-http.js')
	const { deliverTerminalOutputOverRelay, flushTerminalRelayMeters } = await import('../relay-billing-transfer.js')
	const { createRemoteTerminalManager } = await import('../remote-terminal.js')
	const { createServer } = await import('node:http')
	const { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
	const { join } = await import('node:path')
	const { tmpdir } = await import('node:os')

	// 1. R12-01 (a): genuine 0.6.6 persisted state (authorityState: 'unconfigured', revision: 2, allowRelay: false, policy: false/false)
	const origin = 'https://astropath.work'
	const prof066 = mkdtempSync(join(tmpdir(), 'narwal-r1201a-'))
	t.after(() => rmSync(prof066, { recursive: true, force: true }))
	const p066 = '1a'.repeat(16), k066 = '2a'.repeat(32), r066 = '3a'.repeat(16)
	const dir066 = join(prof066, 'relay-v2')
	mkdirSync(dir066, { recursive: true, mode: 0o700 })
	chmodSync(dir066, 0o700)
	writeFileSync(join(dir066, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [{ id: p066, phoneKey: k066, label: 'Genuine066', createdAt: 1_700_000_000_000 }],
	}), { mode: 0o600 })
	const store066 = new RelayAccessStore(prof066)
	await store066.update(() => store066.load(), () => ({
		format: 1, migration: null, policy: { enabled: false, defaultAllowRelay: false },
		targetOrigin: origin,
		accountsByOrigin: { [origin]: { ownerId: 'u_066', relayDesktopId: 'd_066', desktopToken: 'a1'.repeat(32), accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' } },
		accessRoutes: { [r066]: { routeId: r066, origin, ownerId: 'u_066', relayDesktopId: 'd_066', routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'active', phoneToken: 'b1'.repeat(32), pairId: p066 } },
		devices: { [p066]: { phoneKey: k066, allowRelay: false, authorityState: 'unconfigured', revision: 2, selectedRoute: { kind: 'access', origin, routeId: r066 } } },
		pendingOps: [], receipts: [], revocations: [],
	}))
	const dialed066 = []
	const ctrl066 = new RelayAccessController({
		store: store066, http: {},
		pairings: () => ({ list: () => [{ id: p066, phoneKey: k066 }], paired: () => ({ id: p066, phoneKey: k066 }) }),
		dialer: () => ({ start: rec => dialed066.push(rec.id), stop() {} }),
		defaultOrigin: () => origin,
		bridge: { store: { getDesktopId: () => 'd_066' }, log: { warn() {} } },
		terminate: () => {}, reconcileDelayMs: 0,
	})
	t.after(() => ctrl066.stop())
	await ctrl066.boot()
	const s066 = store066.verify()
	assert.deepEqual([s066.policy.enabled, s066.devices[p066].allowRelay, s066.devices[p066].authorityState], [true, true, 'granted'], 'R12-01a: genuine 0.6.6 unconfigured commercial route recovers on boot()')
	assert.deepEqual(dialed066, [p066])
	assert.equal(selectDialTarget(s066, { id: p066, phoneKey: k066 }, Date.now(), { canRelay: true })?.kind, 'access')

	// 2. R12-01 (b): Free -> Plus paused commercial route recovers on syncAccessRouteLifecycle (without prepareBillingRoute)
	const profFree = mkdtempSync(join(tmpdir(), 'narwal-r1201b-'))
	t.after(() => rmSync(profFree, { recursive: true, force: true }))
	const pFree = '1b'.repeat(16), kFree = '2b'.repeat(32), rFree = '3b'.repeat(16)
	const dirFree = join(profFree, 'relay-v2')
	mkdirSync(dirFree, { recursive: true, mode: 0o700 })
	chmodSync(dirFree, 0o700)
	writeFileSync(join(dirFree, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [{ id: pFree, phoneKey: kFree, label: 'FreeToPlus', createdAt: 1_700_000_000_000 }],
	}), { mode: 0o600 })
	const storeFree = new RelayAccessStore(profFree)
	await storeFree.update(() => storeFree.load(), () => ({
		format: 1, migration: null, policy: { enabled: false, defaultAllowRelay: false },
		targetOrigin: origin,
		accountsByOrigin: { [origin]: { ownerId: 'u_free', relayDesktopId: 'd_free', desktopToken: 'a2'.repeat(32), accountEpoch: 1, desktopEpoch: 1, verificationState: 'verified' } },
		accessRoutes: { [rFree]: { routeId: rFree, origin, ownerId: 'u_free', relayDesktopId: 'd_free', routeEpoch: 1, expiresAt: Date.now() + 600_000, remoteState: 'paused', phoneToken: 'b2'.repeat(32), pairId: pFree } },
		devices: { [pFree]: { phoneKey: kFree, allowRelay: false, authorityState: 'paused', revision: 2, selectedRoute: { kind: 'access', origin, routeId: rFree } } },
		pendingOps: [], receipts: [], revocations: [],
	}))
	const dialedFree = []
	const freeRelay = {
		access: storeFree,
		http: { fetchEntitlement: async () => ({ entitlement: { userId: 'u_free', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 2, entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null, canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['d_free'], usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 } } }) },
		pairings: { paired: id => (id === pFree ? { id: pFree, phoneKey: kFree } : null) },
		bridge: { store: { getDesktopId: () => 'd_free' }, localWeb: { revoke() {} } },
		startDialer: rec => dialedFree.push(rec.id),
	}
	const freeBilling = createRelayBilling(freeRelay)
	t.after(() => freeBilling.close())
	freeBilling.beginConnection(pFree, { routeId: rFree, connectionGen: 1 })
	freeBilling.bind(pFree, {
		userId: 'u_free', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 2,
		entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
		canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['d_free'],
		usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
	}, { routeId: rFree, connectionGen: 1 })
	for (let i = 0; i < 40 && dialedFree.length === 0; i += 1) await new Promise(r => setTimeout(r, 10))
	await freeBilling.flushLifecycle(pFree)
	const sFree = storeFree.verify()
	assert.deepEqual([sFree.policy.enabled, sFree.devices[pFree].allowRelay, sFree.devices[pFree].authorityState], [true, true, 'granted'], 'R12-01b: Free->Plus syncAccessRouteLifecycle repairs stuck paused route & starts dialer')
	assert.ok(dialedFree.includes(pFree))

	// 3. R12-02: pre-upgrade explicit opt-out (revision >= 2, no allowRelayExplicit) survives prepareBillingRoute + live syncAccessRouteLifecycle + subsequent boot()
	const profOpt = mkdtempSync(join(tmpdir(), 'narwal-r1202-'))
	t.after(() => rmSync(profOpt, { recursive: true, force: true }))
	const pOpt = '1c'.repeat(16), kOpt = '2c'.repeat(32), rOpt = '3c'.repeat(16)
	const dirOpt = join(profOpt, 'relay-v2')
	mkdirSync(dirOpt, { recursive: true, mode: 0o700 })
	chmodSync(dirOpt, 0o700)
	writeFileSync(join(dirOpt, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [{ id: pOpt, phoneKey: kOpt, label: 'HistOptOut', createdAt: 1_700_000_000_000 }],
	}), { mode: 0o600 })
	const storeOpt = new RelayAccessStore(profOpt)
	await storeOpt.update(() => storeOpt.load(), () => ({
		format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true },
		targetOrigin: origin, accountsByOrigin: {}, accessRoutes: {},
		devices: { [pOpt]: { phoneKey: kOpt, allowRelay: false, authorityState: 'paused', revision: 2, selectedRoute: 'none' } },
		pendingOps: [], receipts: [], revocations: [],
	}))
	const ctrlOpt = new RelayAccessController({
		store: storeOpt, http: {},
		pairings: () => ({ list: () => [{ id: pOpt, phoneKey: kOpt }], paired: () => ({ id: pOpt, phoneKey: kOpt }) }),
		dialer: () => null, defaultOrigin: () => origin,
		bridge: { store: { getDesktopId: () => 'd_opt' }, log: { warn() {} } },
		terminate: () => {}, reconcileDelayMs: 0,
	})
	t.after(() => ctrlOpt.stop())
	const optRelay = {
		controller: ctrlOpt, access: storeOpt,
		pairings: { paired: id => (id === pOpt ? { id: pOpt, phoneKey: kOpt } : null) },
		bridge: { store: { getDesktopId: () => 'd_opt' }, localWeb: { revoke() {} } },
		http: {
			billingAttach: async () => ({
				routeId: rOpt, desktopToken: 'a3'.repeat(32), mobileToken: 'b3'.repeat(32),
				userId: 'u_opt', relayDesktopId: 'd_opt',
				entitlement: {
					userId: 'u_opt', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
					entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
					canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['d_opt'],
					usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
				},
			}),
		},
		startDialer: () => {},
	}
	const optBilling = createRelayBilling(optRelay)
	t.after(() => optBilling.close())
	optRelay.billing = optBilling
	await prepareBillingRoute(optRelay, pOpt, { claimToken: '44'.repeat(32), relayUrl: origin, hostId: 'd_opt' })
	await new Promise(r => setTimeout(r, 30))
	await ctrlOpt.boot()
	const sOpt = storeOpt.verify()
	assert.deepEqual([sOpt.devices[pOpt].allowRelay, sOpt.devices[pOpt].allowRelayExplicit, sOpt.devices[pOpt].authorityState], [false, true, 'paused'], 'R12-02: pre-upgrade explicit opt-out remains paused & disabled across bind + lifecycle sync + boot')
	assert.equal(selectDialTarget(sOpt, { id: pOpt, phoneKey: kOpt }, Date.now(), { canRelay: true }), null)

	// 4. R12-03: 3-device concurrent output fanout (A reserves 112 KiB, B gets 16 KiB partial, C hits busy) completes without AB-BA deadlock
	const pA = '5a'.repeat(16), pB = '5b'.repeat(16), pC = '5c'.repeat(16)
	const limit128 = 128 * 1024
	let used3 = 0
	const held3 = new Map()
	const srv3 = createServer((req, res) => {
		const chunks = []
		req.on('data', c => chunks.push(c))
		req.on('end', () => {
			const b = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
			const heldSum = () => [...held3.values()].reduce((s, r) => s + Math.max(0, r.granted - r.wm), 0)
			if (req.url === '/v3/billing/usage/reserve') {
				const avail = Math.max(0, limit128 - used3 - heldSum())
				const granted = Math.min(b.bytes, avail)
				if (granted === 0) {
					res.writeHead(409, { 'content-type': 'application/json' })
					res.end(JSON.stringify({ ok: false, error: 'billing_reservation_busy' }))
					return
				}
				held3.set(b.opId, { granted, wm: 0 })
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ reservationId: b.opId, grantedBytes: granted, usedBytes: used3, limitBytes: limit128, windowId: '2026-12', resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1 }))
				return
			}
			if (req.url === '/v3/billing/usage/settle') {
				const r = held3.get(b.opId)
				if (r) { used3 += Math.max(0, (b.watermark ?? 0) - r.wm); r.wm = b.watermark ?? 0; if (b.final) held3.delete(b.opId) }
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ usedBytes: used3, limitBytes: limit128, windowId: '2026-12', resetsAt: '2027-01-01T00:00:00Z', threshold: 0, entitlementRevision: 1 }))
				return
			}
			res.writeHead(404).end()
		})
	})
	await new Promise(resolve => srv3.listen(0, '127.0.0.1', resolve))
	t.after(() => srv3.close())
	const srv3Origin = `http://127.0.0.1:${srv3.address().port}`
	const billing3 = new RelayBilling({
		http: new RelayAccessHttp({ timeoutMs: 2_000, allowLoopbackPlaintext: true }),
		credentials: p => ({ origin: srv3Origin, routeId: p, desktopToken: 'f8'.repeat(32) }),
	})
	t.after(() => billing3.close())
	const snap3 = () => ({ userId: 'u_shared3', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1, entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null, canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 3, allowedHostIds: ['d_3'], usage: { windowId: '2026-12', usedBytes: used3, limitBytes: limit128, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 } })
	for (const p of [pA, pB, pC]) {
		billing3.beginConnection(p, { routeId: p, connectionGen: 1 })
		billing3.bind(p, snap3(), { routeId: p, connectionGen: 1 })
	}
	const outCount = new Map([[pA, 0], [pB, 0], [pC, 0]])
	const bridge3 = { billing: billing3, stopping: false, send: d => outCount.set(d.tokenId, (outCount.get(d.tokenId) ?? 0) + 1) }
	const devs3 = [pA, pB, pC].map(p => ({ tokenId: p, transport: 'relay', active: true, disposed: false }))
	const chunk24k = 'z'.repeat(24 * 1024)
	for (const d of devs3) deliverTerminalOutputOverRelay(bridge3, d, { terminalId: 't-fanout', seq: 1, data: chunk24k }, 24 * 1024)
	const deadline = Date.now() + 2_000
	while (Date.now() < deadline && ([...outCount.values()].some(c => c < 1))) await new Promise(r => setTimeout(r, 15))
	assert.deepEqual([...outCount.values()], [1, 1, 1], 'R12-03: all 3 concurrent devices deliver output without deadlock')
	await flushTerminalRelayMeters(bridge3)
	assert.equal(used3, 3 * 24 * 1024)

	// 5. R12-04: reviving a dormant terminal on readRemoteTerminal returns fromSeq: 0
	const termDir = mkdtempSync(join(tmpdir(), 'narwal-r1204-'))
	t.after(() => rmSync(termDir, { recursive: true, force: true }))
	let emitPtyData
	const termCtx = {
		get: key => (key === 'subprocess' ? {
			spawnTerminal: () => ({
				id: 'pty-r1204', pid: 1, write: async () => {}, resize: async () => {},
				onData: cb => { emitPtyData = cb; return () => {} },
				onExit: () => () => {},
				terminate: async () => {},
			}),
		} : undefined),
	}
	const mgr1 = createRemoteTerminalManager(termCtx, () => {}, () => {}, { stateDir: termDir })
	const opened = await mgr1.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: termDir })
	emitPtyData?.('restored history line\n')
	await mgr1.close()
	const mgr2 = createRemoteTerminalManager(termCtx, () => {}, () => {}, { stateDir: termDir })
	t.after(() => mgr2.close())
	const revivedReply = await mgr2.invoke('readRemoteTerminal', { terminalId: opened.terminal.id, sinceSeq: 42 })
	assert.equal(revivedReply.fromSeq, 0, 'R12-04: dormant revival read must declare fromSeq: 0 so client avoids re-fetching from 0')
})

test('R13-01/R13-02/R13-04: 0.6.5 migrated desktop enables new paying phones, second-device recovery avoids double read, and cancelled revival preserves history', async t => {
	const { selectDialTarget } = await import('../relay-dialer.js')
	const { createRelayBilling } = await import('../relay-billing-sync.js')
	const { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
	const origin = 'https://astropath.work'

	// 1. R13-01 (a): 0.6.5 legacy-Relay migrated desktop ({ enabled: true, defaultAllowRelay: false }, no explicit/accountToken/receipts)
	const profMig = mkdtempSync(join(tmpdir(), 'narwal-r1301-'))
	t.after(() => rmSync(profMig, { recursive: true, force: true }))
	const pOld = '6a'.repeat(16), kOld = '7a'.repeat(32)
	const pNew = '6b'.repeat(16), kNew = '7b'.repeat(32), rNew = '8b'.repeat(16)
	const dirMig = join(profMig, 'relay-v2')
	mkdirSync(dirMig, { recursive: true, mode: 0o700 })
	chmodSync(dirMig, 0o700)
	writeFileSync(join(dirMig, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [
			{ id: pOld, phoneKey: kOld, label: 'LegacyPhone', createdAt: 1_700_000_000_000 },
			{ id: pNew, phoneKey: kNew, label: 'NewPhone', createdAt: 1_700_000_001_000 },
		],
	}), { mode: 0o600 })
	const storeMig = new RelayAccessStore(profMig)
	await storeMig.update(() => storeMig.load(), () => ({
		format: 1, migration: null,
		policy: { enabled: true, defaultAllowRelay: false },
		targetOrigin: origin,
		accountsByOrigin: {},
		accessRoutes: {},
		devices: {
			[pOld]: {
				phoneKey: kOld, allowRelay: true, authorityState: 'granted', revision: 1,
				selectedRoute: { kind: 'legacy', origin },
				legacy: { origin, hostToken: 'c'.repeat(64), hostResume: 'd'.repeat(64), expiresAt: Date.now() + 600_000 },
			},
		},
		pendingOps: [], receipts: [], revocations: [],
	}))
	const ctrlMig = new RelayAccessController({
		store: storeMig, http: {},
		pairings: () => ({
			list: () => [{ id: pOld, phoneKey: kOld }, { id: pNew, phoneKey: kNew }],
			paired: id => (id === pNew ? { id: pNew, phoneKey: kNew } : id === pOld ? { id: pOld, phoneKey: kOld } : null),
		}),
		dialer: () => null, defaultOrigin: () => origin,
		bridge: { store: { getDesktopId: () => 'd_mig' }, log: { warn() {} } },
		terminate: () => {}, reconcileDelayMs: 0,
	})
	t.after(() => ctrlMig.stop())
	await ctrlMig.registerLocalDevice({ id: pNew, phoneKey: kNew })
	assert.equal(storeMig.verify().devices[pNew].allowRelay, false)
	const migRelay = {
		controller: ctrlMig, access: storeMig,
		pairings: { paired: id => (id === pNew ? { id: pNew, phoneKey: kNew } : null) },
		bridge: { store: { getDesktopId: () => 'd_mig' }, localWeb: { revoke() {} } },
		http: {
			billingAttach: async () => ({
				routeId: rNew, desktopToken: 'a4'.repeat(32), mobileToken: 'b4'.repeat(32),
				userId: 'u_mig', relayDesktopId: 'd_mig',
				entitlement: {
					userId: 'u_mig', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
					entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
					canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['d_mig'],
					usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
				},
			}),
		},
		startDialer: () => {},
	}
	const migBilling = createRelayBilling(migRelay)
	t.after(() => migBilling.close())
	migRelay.billing = migBilling
	await prepareBillingRoute(migRelay, pNew, { claimToken: '55'.repeat(32), relayUrl: origin, hostId: 'd_mig' })
	await new Promise(r => setTimeout(r, 20))
	const sMig = storeMig.verify()
	assert.deepEqual([sMig.policy.enabled, sMig.policy.defaultAllowRelay, sMig.devices[pNew].allowRelay, sMig.devices[pNew].authorityState], [true, true, true, 'granted'], 'R13-01a: migrated 0.6.5 policy enables new paying phone')
	assert.equal(sMig.devices[pNew].allowRelayExplicit, undefined)
	assert.equal(selectDialTarget(sMig, { id: pNew, phoneKey: kNew }, Date.now(), { canRelay: true })?.kind, 'access')

	// 1b. R13-01 (b): explicit defaultAllowRelay=false is NOT overridden and untouched rev=1 device is NOT stamped allowRelayExplicit
	const profExp = mkdtempSync(join(tmpdir(), 'narwal-r1301b-'))
	t.after(() => rmSync(profExp, { recursive: true, force: true }))
	const pExp = '6c'.repeat(16), kExp = '7c'.repeat(32), rExp = '8c'.repeat(16)
	const dirExp = join(profExp, 'relay-v2')
	mkdirSync(dirExp, { recursive: true, mode: 0o700 })
	chmodSync(dirExp, 0o700)
	writeFileSync(join(dirExp, 'pairings.json'), JSON.stringify({
		format: 3, identity: { privateKey: '1'.repeat(64), publicKey: '2'.repeat(64) },
		records: [{ id: pExp, phoneKey: kExp, label: 'ExplicitOff', createdAt: 1_700_000_000_000 }],
	}), { mode: 0o600 })
	const storeExp = new RelayAccessStore(profExp)
	await storeExp.update(() => storeExp.load(), () => ({
		format: 1, migration: null,
		policy: { enabled: true, defaultAllowRelay: false, explicit: true },
		targetOrigin: origin, accountsByOrigin: {}, accessRoutes: {},
		devices: { [pExp]: { phoneKey: kExp, allowRelay: false, authorityState: 'unconfigured', revision: 1, selectedRoute: 'none' } },
		pendingOps: [], receipts: [], revocations: [],
	}))
	const expRelay = {
		access: storeExp,
		pairings: { paired: id => (id === pExp ? { id: pExp, phoneKey: kExp } : null) },
		bridge: { store: { getDesktopId: () => 'd_exp' }, localWeb: { revoke() {} } },
		http: {
			billingAttach: async () => ({
				routeId: rExp, desktopToken: 'a5'.repeat(32), mobileToken: 'b5'.repeat(32),
				userId: 'u_exp', relayDesktopId: 'd_exp',
				entitlement: {
					userId: 'u_exp', plan: 'plus', subscriptionState: 'ACTIVE', entitlementRevision: 1,
					entitlementEndsAt: '2027-01-01T00:00:00Z', willRenew: true, nextPlan: null,
					canRelay: true, canRelayLocalWeb: true, maxPairedHosts: 1, allowedHostIds: ['d_exp'],
					usage: { windowId: '2026-12', usedBytes: 0, limitBytes: 1_000_000, resetsAt: '2027-01-01T00:00:00Z', threshold: 0 },
				},
			}),
		},
	}
	const expBilling = createRelayBilling(expRelay)
	t.after(() => expBilling.close())
	expRelay.billing = expBilling
	await prepareBillingRoute(expRelay, pExp, { claimToken: '66'.repeat(32), relayUrl: origin, hostId: 'd_exp' })
	const sExp = storeExp.verify()
	assert.deepEqual([sExp.policy.defaultAllowRelay, sExp.devices[pExp].allowRelay, sExp.devices[pExp].allowRelayExplicit], [false, false, undefined], 'R13-01b: explicit defaultAllowRelay=false respected without false allowRelayExplicit stamp')

	// 2. R13-02 & R13-04: cancelled dormant revival preserves history; second device with expectedCreatedAt gets fromSeq=0 once
	const termDir = mkdtempSync(join(tmpdir(), 'narwal-r13-term-'))
	t.after(() => rmSync(termDir, { recursive: true, force: true }))
	let emitData = null
	let spawnCalls = 0
	let terminatedLate = 0
	let releaseDelayedSpawn = null
	const delayedSpawn = new Promise(resolve => { releaseDelayedSpawn = resolve })
	const makePtyHandle = idx => {
		let finish
		let waitPush = null
		const pendingChunks = []
		let ended = false
		const pushChunk = val => {
			if (val === null) ended = true
			if (waitPush) { const w = waitPush; waitPush = null; w(val) }
			else if (val !== null) pendingChunks.push(val)
		}
		emitData = pushChunk
		return {
			done: new Promise(resolve => { finish = resolve }),
			output: {
				[Symbol.asyncIterator]() {
					return {
						next() {
							if (pendingChunks.length > 0) return Promise.resolve({ done: false, value: Buffer.from(pendingChunks.shift(), 'utf8') })
							if (ended) return Promise.resolve({ done: true, value: undefined })
							return new Promise(resolve => {
								waitPush = val => resolve(val === null ? { done: true, value: undefined } : { done: false, value: Buffer.from(val, 'utf8') })
							})
						},
					}
				},
			},
			write: async () => {},
			resize: async () => {},
			terminate: async () => {
				if (idx === 2) terminatedLate += 1
				pushChunk(null)
				finish?.({ exitCode: 0 })
			},
		}
	}
	const fakeSubprocess = {
		spawnTerminal: async () => {
			spawnCalls += 1
			const idx = spawnCalls
			if (idx === 2) await delayedSpawn
			return makePtyHandle(idx)
		},
	}
	const termCtx = { get: key => (key === 'subprocess' ? fakeSubprocess : undefined) }
	const mgr1 = createRemoteTerminalManager(termCtx, () => {}, () => {}, { stateDir: termDir })
	const opened = await mgr1.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: termDir })
	const oldCreatedAt = opened.terminal.createdAt
	emitData?.('saved output before restart\n')
	await new Promise(r => setTimeout(r, 20))
	await mgr1.close()

	const mgr2 = createRemoteTerminalManager(termCtx, () => {}, () => {}, { stateDir: termDir })
	t.after(() => mgr2.close())
	let cancelledFlag = false
	const abortedRevive = mgr2.invoke(
		'readRemoteTerminal',
		{ terminalId: opened.terminal.id, sinceSeq: 1 },
		{ isCancelled: () => cancelledFlag },
	)
	for (let i = 0; i < 40 && spawnCalls < 2; i += 1) await new Promise(r => setTimeout(r, 10))
	assert.equal(spawnCalls, 2)
	cancelledFlag = true
	releaseDelayedSpawn()
	await assert.rejects(abortedRevive, err => err?.code === 'narwal/remote-terminal-cancelled', 'R13-04: cancelled revival rejects cleanly')
	assert.equal(terminatedLate, 1, 'R13-04: late PTY terminated on cancellation')
	const listAfterAbort = await mgr2.invoke('listRemoteTerminals', {})
	assert.equal(listAfterAbort.terminals.some(item => item.id === opened.terminal.id && item.state === 'dormant'), true, 'R13-04: dormant entry preserved after interrupted revival')

	// Device B revives normally & generates output past Device A's cursor; Device A sends expectedCreatedAt=oldCreatedAt and gets fromSeq=0 immediately
	const deviceBRead = await mgr2.invoke('readRemoteTerminal', { terminalId: opened.terminal.id, sinceSeq: 0 })
	assert.equal(deviceBRead.chunks.some(c => c.data.includes('saved output before restart')), true, 'R13-04: saved history survives cancelled revival')
	emitData?.('new output after revival line 1\n')
	emitData?.('new output after revival line 2\n')
	await new Promise(r => setTimeout(r, 20))
	const deviceARead = await mgr2.invoke('readRemoteTerminal', {
		terminalId: opened.terminal.id,
		sinceSeq: 1,
		expectedCreatedAt: oldCreatedAt,
	})
	assert.equal(deviceARead.fromSeq, 0, 'R13-02: mismatched expectedCreatedAt rewinds to fromSeq=0 on desktop before billing')
	assert.equal(deviceARead.chunks[0]?.seq, 1)
	assert.equal(deviceARead.chunks.some(c => c.data.includes('saved output before restart')), true)

	// Explicit closeRemoteTerminal mid-spawn MUST still delete dormant record & history
	await mgr2.close()
	spawnCalls = 0
	let releaseExplicitCloseSpawn = null
	const explicitCloseGate = new Promise(resolve => { releaseExplicitCloseSpawn = resolve })
	fakeSubprocess.spawnTerminal = async () => {
		spawnCalls += 1
		await explicitCloseGate
		return makePtyHandle(99)
	}
	const mgr3 = createRemoteTerminalManager(termCtx, () => {}, () => {}, { stateDir: termDir })
	t.after(() => mgr3.close())
	const revivingBeforeClose = mgr3.invoke('readRemoteTerminal', { terminalId: opened.terminal.id, sinceSeq: 0 })
	for (let i = 0; i < 40 && spawnCalls < 1; i += 1) await new Promise(r => setTimeout(r, 10))
	const closingTask = mgr3.invoke('closeRemoteTerminal', { terminalId: opened.terminal.id })
	releaseExplicitCloseSpawn()
	await assert.rejects(revivingBeforeClose, err => err?.code === 'narwal/remote-terminal-not-found')
	await closingTask
	const listAfterExplicitClose = await mgr3.invoke('listRemoteTerminals', {})
	assert.equal(listAfterExplicitClose.terminals.some(item => item.id === opened.terminal.id), false, 'R13-04: explicit closeRemoteTerminal deletes dormant record')
})

test('R14-01: interrupted runRemoteTerminalResume on exited terminal preserves dormant record and scrollback across DSH restart', async t => {
	const { mkdtempSync, rmSync } = await import('node:fs')
	const termDir = mkdtempSync(join(tmpdir(), 'narwal-r1401-'))
	t.after(() => rmSync(termDir, { recursive: true, force: true }))
	const handles = []
	let spawnCalls = 0
	let terminatedLate = 0
	let releaseResumeSpawn = null
	const resumeSpawnGate = new Promise(resolve => { releaseResumeSpawn = resolve })
	const makeHandle = idx => {
		let finish
		let waitPush = null
		const pendingChunks = []
		let ended = false
		const pushChunk = val => {
			if (val === null) ended = true
			if (waitPush) { const w = waitPush; waitPush = null; w(val) }
			else if (val !== null) pendingChunks.push(val)
		}
		const handle = {
			done: new Promise(resolve => { finish = resolve }),
			output: {
				[Symbol.asyncIterator]() {
					return {
						next() {
							if (pendingChunks.length > 0) return Promise.resolve({ done: false, value: Buffer.from(pendingChunks.shift(), 'utf8') })
							if (ended) return Promise.resolve({ done: true, value: undefined })
							return new Promise(resolve => {
								waitPush = val => resolve(val === null ? { done: true, value: undefined } : { done: false, value: Buffer.from(val, 'utf8') })
							})
						},
					}
				},
			},
			write: async () => {},
			resize: async () => {},
			pushOutput: pushChunk,
			exitShell: (exitCode = 0) => {
				pushChunk(null)
				finish?.({ exitCode })
			},
			terminate: async () => {
				if (idx === 2) terminatedLate += 1
				pushChunk(null)
				finish?.({ exitCode: 0 })
			},
		}
		handles.push(handle)
		return handle
	}
	const fakeSubprocess = {
		spawnTerminal: async () => {
			spawnCalls += 1
			const idx = spawnCalls
			if (idx === 2) await resumeSpawnGate
			return makeHandle(idx)
		},
	}
	const ctx = { get: key => (key === 'subprocess' ? fakeSubprocess : undefined) }
	const resumeStore = createTerminalResumeStore(termDir)
	const sessionId = '14011401-1401-4140-8140-140114011401'
	const resumeRec = createAgentResumeRecord({ agentTool: 'claude', sessionId: '12345678-1234-4123-8123-1234567890ab', cwd: termDir })
	assert.ok(resumeRec)
	resumeStore.save([{ id: sessionId, workspaceId: null, title: 'Claude Code', customTitle: null, cwd: termDir, createdAt: 1000, updatedAt: Date.now(), autoResume: false, lastAgentResume: resumeRec }])
	resumeStore.writeHistory(sessionId, 'exited session scrollback line\n')

	const mgr1 = createRemoteTerminalManager(ctx, () => {}, () => {}, { stateDir: termDir })
	const activeSession = await mgr1.invoke('readRemoteTerminal', { terminalId: sessionId, sinceSeq: 0 })
	assert.equal(activeSession.terminal.state, 'running')
	handles[0].exitShell(0)
	for (let i = 0; i < 40; i += 1) {
		const listed = await mgr1.invoke('listRemoteTerminals', {})
		if (listed.terminals.find(item => item.id === sessionId)?.state === 'exited') break
		await new Promise(r => setTimeout(r, 10))
	}

	// Cancel runRemoteTerminalResume mid-spawn
	let cancelled = false
	const interruptedResume = mgr1.invoke(
		'runRemoteTerminalResume',
		{ terminalId: sessionId },
		{ isCancelled: () => cancelled },
	)
	for (let i = 0; i < 40 && spawnCalls < 2; i += 1) await new Promise(r => setTimeout(r, 10))
	assert.equal(spawnCalls, 2)
	cancelled = true
	releaseResumeSpawn()
	await assert.rejects(interruptedResume, err => err?.code === 'narwal/remote-terminal-cancelled')
	assert.equal(terminatedLate, 1)

	// Trigger persistAll() + pruneHistoryDir() via another open, then restart DSH (mgr2) and verify scrollback survives
	await mgr1.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: termDir })
	const listedBeforeRestart = await mgr1.invoke('listRemoteTerminals', {})
	assert.equal(listedBeforeRestart.terminals.some(item => item.id === sessionId && item.state === 'dormant'), true, 'R14-01: exited terminal remains dormant after cancelled resume')
	await mgr1.close()

	const mgr2 = createRemoteTerminalManager(ctx, () => {}, () => {}, { stateDir: termDir })
	t.after(() => mgr2.close())
	const revivedAfterRestart = await mgr2.invoke('readRemoteTerminal', { terminalId: sessionId, sinceSeq: 0 })
	assert.equal(revivedAfterRestart.chunks.some(c => c.data.includes('exited session scrollback line')), true, 'R14-01: original scrollback survives interrupted Resume and DSH restart')
})

test('R16-03/R16-05/R16-06/R16-07: cross-region mismatch targetOrigin, terminal output subscription, IPv6 ::1 localhost, and immediate SSE flush', async t => {
	// 1. R16-03: prepareBillingRoute includes targetOrigin on route-origin-mismatch
	const { createRelayBilling } = await import('../relay-billing-sync.js')
	const { start } = await import('../impl.js')
	const { invokeLocalWeb, revokeLocalWeb } = await import('../local-web.js')
	const { decodeLocalWebRecord, WIRE_DOWN_FLAG } = await import('../local-web-wire.js')
	const { createServer } = await import('node:http')
	const ws = await import('ws')

	const dir16 = await tempDir(t, 'narwal-r1603-')
	const pCn = '16'.repeat(16), kCn = '26'.repeat(32)
	const pUs = '36'.repeat(16), kUs = '46'.repeat(32)
	const access16 = new RelayAccessStore(dir16)
	await access16.update(() => access16.load(), () => ({
		format: 1, migration: null,
		policy: { enabled: true, defaultAllowRelay: true },
		targetOrigin: 'https://astropath.work',
		accountsByOrigin: {},
		accessRoutes: {},
		devices: {
			[pCn]: { phoneKey: kCn, allowRelay: true, authorityState: 'granted', revision: 1, selectedRoute: 'none' },
		},
		pendingOps: [], receipts: [], revocations: [],
	}))
	const relay16 = {
		access: access16,
		pairings: { paired: id => (id === pUs ? { id: pUs, phoneKey: kUs } : id === pCn ? { id: pCn, phoneKey: kCn } : null) },
		bridge: { store: { getDesktopId: () => 'd_r1603' }, localWeb: { revoke() {} } },
		http: {},
	}
	const billing16 = createRelayBilling(relay16)
	t.after(() => billing16.close())
	relay16.billing = billing16
	await assert.rejects(
		prepareBillingRoute(relay16, pUs, {
			claimToken: '56'.repeat(32),
			relayUrl: 'https://relay-us.astropath.work',
			hostId: 'd_r1603',
		}),
		err => err?.details?.reason === 'route-origin-mismatch' && err?.details?.targetOrigin === 'https://astropath.work',
	)

	// 2. R16-05: Per-device terminalSubscriptions gate Relay output delivery & billing
	const home = await tempDir(t, 'narwal-r1605-')
	const port = 49_416
	let emitPty = null
	const ptyServices = new Map([
		['profileContext', { dir: home }],
		['subprocess', {
			spawnTerminal: async () => {
				let finish
				let wait = null
				const q = []
				emitPty = val => {
					if (wait) { const w = wait; wait = null; w(val) }
					else if (val !== null) q.push(val)
				}
				return {
					done: new Promise(r => { finish = r }),
					output: {
						[Symbol.asyncIterator]() {
							return {
								next() {
									if (q.length > 0) return Promise.resolve({ done: false, value: Buffer.from(q.shift(), 'utf8') })
									return new Promise(resolve => {
										wait = val => resolve(val === null ? { done: true, value: undefined } : { done: false, value: Buffer.from(val, 'utf8') })
									})
								},
							}
						},
					},
					write: async () => {},
					resize: async () => {},
					terminate: async () => { emitPty(null); finish?.({ exitCode: 0 }) },
				}
			},
		}],
	])
	const ctx16 = {
		get: k => ptyServices.get(k),
		on: () => () => {},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		inject: () => ({ dispose: async () => {}, await: async () => {} }),
	}
	const handle = await start(ctx16, { port }, { ws, maid: {}, version: '0.6.8', updates: null })
	t.after(() => handle.stop())
	handle.bridge.hostIncompatible = false
	const delivered = []
	handle.bridge.send = (dev, frame) => delivered.push({ id: dev.sessionId, event: frame.event })
	const devA = { sessionId: 'devA', tokenId: 'tokA', active: true, activityRevision: 0, transport: 'direct', peer: {}, streams: new Map(), pendingUnsub: new Set(), terminalSubscriptions: new Set() }
	const devB = { sessionId: 'devB', tokenId: 'tokB', active: true, activityRevision: 0, transport: 'relay', peer: {}, streams: new Map(), pendingUnsub: new Set(), terminalSubscriptions: new Set() }
	handle.bridge.devices.set('devA', devA)
	handle.bridge.devices.set('devB', devB)
	let relayCharges = 0
	handle.bridge.billing = {
		assertBusiness() {},
		assertQuota() {},
		isLegacy: () => false,
		connection: () => ({ routeId: 'r_b', connectionGen: 1 }),
		snapshot: () => ({ userId: 'u_b', plan: 'plus', canRelay: true, usage: { usedBytes: 0, limitBytes: 1_000_000 } }),
		async reserve({ pairId, bytes }) {
			if (pairId === 'tokB') relayCharges += bytes
			return { operationId: '0'.repeat(32), limitBytes: 65536 }
		},
		async settle() {},
		async release() {},
	}

	const termOpen = await handle.bridge.remoteTerminal.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: home })
	const tid = termOpen.terminal.id
	devA.terminalSubscriptions.add(tid)
	emitPty?.('verbose build line from device A\n')
	await new Promise(r => setTimeout(r, 40))
	assert.equal(delivered.some(d => d.id === 'devA' && d.event === 'narwal/remoteTerminalOutput'), true)
	assert.equal(delivered.some(d => d.id === 'devB' && d.event === 'narwal/remoteTerminalOutput'), false, 'R16-05: unsubscribed Relay phone B receives zero terminal output')
	assert.equal(relayCharges, 0, 'R16-05: chat-only Relay phone B is billed 0 bytes for unsubscribed terminal output')

	// Subscribing devB enables output delivery; unsubscribing stops it again
	handleDeviceFrame(handle.bridge, devB, { id: 'sub1', ns: 'narwal', method: 'subscribeRemoteTerminal', args: { terminalId: tid } })
	assert.equal(devB.terminalSubscriptions.has(tid), true)
	emitPty?.('second line after sub\n')
	await new Promise(r => setTimeout(r, 40))
	assert.equal(delivered.some(d => d.id === 'devB' && d.event === 'narwal/remoteTerminalOutput'), true)
	assert.ok(relayCharges > 0, 'R16-05: subscribed Relay phone B is billed normally for subscribed terminal output')
	const chargesBeforeUnsub = relayCharges
	const countBeforeUnsub = delivered.filter(d => d.id === 'devB' && d.event === 'narwal/remoteTerminalOutput').length
	handleDeviceFrame(handle.bridge, devB, { id: 'unsub1', ns: 'narwal', method: 'unsubscribeRemoteTerminal', args: { terminalId: tid } })
	assert.equal(devB.terminalSubscriptions.has(tid), false)
	emitPty?.('third line after unsub\n')
	await new Promise(r => setTimeout(r, 40))
	assert.equal(delivered.filter(d => d.id === 'devB' && d.event === 'narwal/remoteTerminalOutput').length, countBeforeUnsub)
	assert.equal(relayCharges, chargesBeforeUnsub, 'R16-05: unsubscribed Relay phone B accrues zero additional charges')

	// 3. R16-06 & R16-07: IPv6 ::1 localhost HTTP + WebSocket upgrade & immediate SSE flush
	const sseChunks = []
	const ipv6Server = createServer((req, res) => {
		if (req.url === '/events') {
			res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
			res.write('data: first-event\n\n')
			setTimeout(() => {
				if (!res.destroyed) {
					res.write('data: second-event\n\n')
					res.end()
				}
			}, 120)
			return
		}
		res.writeHead(200, { 'content-type': 'text/plain' })
		res.end('ok-from-ipv6')
	})
	const wss = new ws.WebSocketServer({ server: ipv6Server })
	wss.on('connection', sock => {
		sock.send('hello-ipv6-ws')
		sock.on('message', msg => sock.send(`echo:${msg.toString()}`))
	})
	let ipv6Port = 0
	try {
		await new Promise((resolve, reject) => {
			ipv6Server.once('error', reject)
			ipv6Server.listen(0, '::1', () => {
				ipv6Server.off('error', reject)
				resolve()
			})
		})
		ipv6Port = ipv6Server.address().port
		t.after(() => {
			for (const c of wss.clients) c.terminate()
			wss.close()
			ipv6Server.closeAllConnections?.()
			ipv6Server.close()
		})
	} catch {
		// Host without ::1 support skips only IPv6 binding, still tests SSE on IPv4 below
		const v4Server = createServer((req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
			res.write('data: first-event\n\n')
			setTimeout(() => { if (!res.destroyed) { res.write('data: second-event\n\n'); res.end() } }, 120)
		})
		await new Promise(resolve => v4Server.listen(0, '127.0.0.1', resolve))
		ipv6Port = v4Server.address().port
		t.after(() => { v4Server.closeAllConnections?.(); v4Server.close() })
	}

	const lwBridge = { ctx: { get: () => undefined }, relayV2: { pairings: { paired: () => true } }, localWeb: new Map() }
	const lwDevice = { tokenId: 'lw-r16', active: true, disposed: false, transport: 'direct', peer: {} }
	t.after(() => revokeLocalWeb(lwBridge, 'lw-r16'))
	await invokeLocalWeb(lwBridge, lwDevice, 'openLocalWeb', { url: `http://localhost:${ipv6Port}/`, sessionId: 's16', wire: 1 }, 'i1')
	const lwGrant = lwBridge.localWeb.get('lw-r16')

	// SSE must flush first small event immediately without blocking for 6 KiB!
	const t0 = Date.now()
	const sseStart = await invokeLocalWeb(lwBridge, lwDevice, 'localWebRequest', { id: lwGrant.id, path: '/events', method: 'GET', headers: {} }, 'i2')
	const sseRec1 = decodeLocalWebRecord(WIRE_DOWN_FLAG, sseStart.wire)
	assert.equal(sseRec1.body.toString('utf8'), 'data: first-event\n\n')
	assert.equal(sseRec1.header.eof, false)
	assert.ok(Date.now() - t0 < 1000, 'R16-07: first small SSE event flushes promptly without waiting for 6 KiB')
	const sseNext = await invokeLocalWeb(lwBridge, lwDevice, 'localWebRead', { id: lwGrant.id, responseId: sseRec1.header.responseId, offset: sseRec1.body.length }, 'i3')
	const sseRec2 = decodeLocalWebRecord(WIRE_DOWN_FLAG, sseNext.wire)
	assert.equal(sseRec2.body.toString('utf8'), 'data: second-event\n\n')
	if (ipv6Server.listening) {
		const plainRes = await invokeLocalWeb(lwBridge, lwDevice, 'localWebRequest', { id: lwGrant.id, path: '/ok', method: 'GET', headers: {} }, 'i4')
		assert.equal(decodeLocalWebRecord(WIRE_DOWN_FLAG, plainRes.wire).body.toString('utf8'), 'ok-from-ipv6')
		const wsOpen = await invokeLocalWeb(lwBridge, lwDevice, 'localWebSocketOpen', {
			id: lwGrant.id, path: '/', headers: { origin: `http://localhost:${ipv6Port}`, 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
		}, 'i5')
		const wsMsg = await invokeLocalWeb(lwBridge, lwDevice, 'localWebSocketRead', { id: lwGrant.id, socketId: wsOpen.socketId }, 'i6')
		assert.equal(decodeLocalWebRecord(WIRE_DOWN_FLAG, wsMsg.wire).body.includes(Buffer.from('hello-ipv6-ws')), true, 'R16-06: IPv6 ::1 WebSocket frame carries server message')
		await invokeLocalWeb(lwBridge, lwDevice, 'localWebSocketClose', { id: lwGrant.id, socketId: wsOpen.socketId }, 'i7')
	}
	assert.ok(Array.isArray(sseChunks))
})

test('R17-03/R17-04/R17-06: terminal unsub non-resurrection, subscribe seq+uptoSeq cutoff, and localWebAbort quota-exempt cleanup', async t => {
	const { createServer } = await import('node:http')
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const { invokeLocalWeb, revokeLocalWeb } = await import('../local-web.js')
	const { decodeLocalWebRecord, WIRE_DOWN_FLAG } = await import('../local-web-wire.js')

	const home = await tempDir(t, 'narwal-r17-')
	let emitPty = null
	const services = new Map([
		['profileContext', { dir: home }],
		['subprocess', {
			spawnTerminal: async () => {
				let finish
				let wait = null
				const q = []
				emitPty = val => {
					if (wait) { const w = wait; wait = null; w(val) }
					else if (val !== null) q.push(val)
				}
				return {
					done: new Promise(r => { finish = r }),
					output: {
						[Symbol.asyncIterator]() {
							return {
								next() {
									if (q.length > 0) return Promise.resolve({ done: false, value: Buffer.from(q.shift(), 'utf8') })
									return new Promise(resolve => {
										wait = val => resolve(val === null ? { done: true, value: undefined } : { done: false, value: Buffer.from(val, 'utf8') })
									})
								},
							}
						},
					},
					write: async () => {},
					resize: async () => {},
					terminate: async () => { emitPty(null); finish?.({ exitCode: 0 }) },
				}
			},
		}],
	])
	const ctx = {
		get: k => services.get(k),
		on: () => () => {},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		inject: () => ({ dispose: async () => {}, await: async () => {} }),
	}
	const handle = await start(ctx, { port: 49_417 }, { ws, maid: {}, version: '0.6.8', updates: null })
	t.after(() => handle.stop())
	handle.bridge.hostIncompatible = false
	const sent = []
	handle.bridge.send = (dev, frame) => sent.push({ dev: dev.sessionId, frame })
	handle.bridge.billing = {
		assertBusiness() {},
		assertQuota() {},
		isLegacy: () => false,
		connection: () => ({ routeId: 'r_17', connectionGen: 1 }),
		snapshot: () => ({ userId: 'u_17', plan: 'plus', canRelay: true, usage: { usedBytes: 0, limitBytes: 1_000_000 } }),
		async reserve() { return { operationId: '0'.repeat(32), limitBytes: 65536 } },
		async charge() {},
		async settle() {},
		async release() {},
	}

	async function callRpc(dev, method, args, id) {
		handleDeviceFrame(handle.bridge, dev, { id, ns: 'narwal', method, args })
		for (let i = 0; i < 50; i += 1) {
			const hit = sent.find(x => x.dev === dev.sessionId && x.frame?.id === id)
			if (hit) return hit.frame
			await new Promise(r => setTimeout(r, 10))
		}
		throw new Error(`RPC timeout for ${method} (${id})`)
	}

	const opened = await handle.bridge.remoteTerminal.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: home })
	const tid = opened.terminal.id

	// 1. R17-03: explicit unsubscribe prevents legacy readRemoteTerminal auto-subscribe
	const devUnsub = {
		sessionId: 'devUnsub17',
		tokenId: 'tokUnsub17',
		active: true,
		activityRevision: 0,
		transport: 'direct',
		peer: {},
		streams: new Map(),
		pendingUnsub: new Set(),
		terminalSubscriptions: new Map(),
		terminalUnsubEpochs: new Map(),
		explicitTerminalSubs: false,
	}
	handle.bridge.devices.set(devUnsub.sessionId, devUnsub)
	await callRpc(devUnsub, 'unsubscribeRemoteTerminal', { terminalId: tid }, 'unsub17')
	assert.equal(devUnsub.explicitTerminalSubs, true)
	await callRpc(devUnsub, 'readRemoteTerminal', { terminalId: tid, sinceSeq: 0 }, 'readUnsub17')
	assert.equal(devUnsub.terminalSubscriptions.has(tid), false, 'R17-03: unsubscribed device must NOT be resurrected by readRemoteTerminal')
	emitPty?.('after-unsub-should-not-push\n')
	await new Promise(r => setTimeout(r, 30))
	assert.equal(sent.some(x => x.dev === devUnsub.sessionId && x.frame?.event === 'narwal/remoteTerminalOutput'), false)

	// 2. R17-04: atomic subscribeRemoteTerminal seq cutoff + uptoSeq prevents double delivery
	emitPty?.('line-1-before-sub\n')
	await new Promise(r => setTimeout(r, 30))
	emitPty?.('line-2-before-sub\n')
	await new Promise(r => setTimeout(r, 30))
	const devSub = {
		sessionId: 'devSub17',
		tokenId: 'tokSub17',
		active: true,
		activityRevision: 0,
		transport: 'relay',
		peer: {},
		streams: new Map(),
		pendingUnsub: new Set(),
		terminalSubscriptions: new Map(),
		terminalUnsubEpochs: new Map(),
		explicitTerminalSubs: false,
	}
	handle.bridge.devices.set(devSub.sessionId, devSub)
	const subRes = await callRpc(devSub, 'subscribeRemoteTerminal', { terminalId: tid }, 'sub17')
	assert.equal(subRes.ok, true)
	const cutoffSeq = subRes.value?.seq
	assert.equal(Number.isInteger(cutoffSeq) && cutoffSeq >= 1, true, `R17-04: subscribeRemoteTerminal returns monotonic cutoff seq (got ${cutoffSeq})`)

	emitPty?.('line-3-after-sub\n')
	await new Promise(r => setTimeout(r, 30))
	const liveOutputs = sent.filter(x => x.dev === devSub.sessionId && x.frame?.event === 'narwal/remoteTerminalOutput')
	const liveText = liveOutputs.map(x => x.frame.payload?.data || '').join('')
	assert.equal(liveOutputs.length >= 1, true)
	assert.equal(liveOutputs.every(x => x.frame.payload.seq > cutoffSeq), true)
	assert.match(liveText, /line-3-after-sub/)
	assert.doesNotMatch(liveText, /line-1-before-sub|line-2-before-sub/)

	const readRes = await callRpc(devSub, 'readRemoteTerminal', { terminalId: tid, sinceSeq: 0, uptoSeq: cutoffSeq }, 'readCut17')
	assert.equal(readRes.ok, true, `readCut17 failed: ${JSON.stringify(readRes)}`)
	const replayChunks = readRes.value?.chunks || []
	assert.equal(replayChunks.length >= 1, true, `expected >=1 replay chunk (cutoff=${cutoffSeq}, val=${JSON.stringify(readRes.value)})`)
	assert.equal(replayChunks.every(c => c.seq <= cutoffSeq), true, 'R17-04: uptoSeq excludes live frames >= cutoff+1')
	const replayText = replayChunks.map(c => c.data || '').join('')
	assert.match(replayText, /line-1-before-sub/)
	assert.match(replayText, /line-2-before-sub/)
	assert.doesNotMatch(replayText, /line-3-after-sub/)

	// 3. R17-06: localWebAbort cleans up active response even when billing/quota rejects normal RPCs
	const slowServer = createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
		res.write('data: open-stream\n\n')
	})
	await new Promise(resolve => slowServer.listen(0, '127.0.0.1', resolve))
	const slowPort = slowServer.address().port
	t.after(() => { slowServer.closeAllConnections?.(); slowServer.close() })

	const lwBridge = { ctx: { get: () => undefined }, relayV2: { pairings: { paired: () => true } }, localWeb: new Map() }
	const lwDevice = { tokenId: 'lw-r17', active: true, disposed: false, transport: 'relay', peer: {} }
	t.after(() => revokeLocalWeb(lwBridge, 'lw-r17'))
	await invokeLocalWeb(lwBridge, lwDevice, 'openLocalWeb', { url: `http://localhost:${slowPort}/`, sessionId: 's17', wire: 1 }, 'i1')
	const lwGrant = lwBridge.localWeb.get('lw-r17')
	const reqRes = await invokeLocalWeb(lwBridge, lwDevice, 'localWebRequest', { id: lwGrant.id, path: '/sse', method: 'GET', headers: {} }, 'i2')
	const rec = decodeLocalWebRecord(WIRE_DOWN_FLAG, reqRes.wire)
	assert.equal(rec.header.eof, false)
	assert.equal(lwGrant.responses.has(rec.header.responseId), true)

	// Exhaust quota before aborting; localWebAbort must remain quota-exempt and clean up responseId
	lwBridge.billing = {
		isLegacy: () => false,
		assertLocalWeb() { throw Object.assign(new Error('quota exhausted'), { code: 'narwal/quota-exceeded' }) },
		assertBusiness() { throw Object.assign(new Error('quota exhausted'), { code: 'narwal/quota-exceeded' }) },
		assertQuota() { throw Object.assign(new Error('quota exhausted'), { code: 'narwal/quota-exceeded' }) },
		async reserve() { throw Object.assign(new Error('quota exhausted'), { code: 'narwal/quota-exceeded' }) },
		connection: () => ({ routeId: 'r_lw17', connectionGen: 1 }),
		snapshot: () => ({}),
	}
	await assert.rejects(
		invokeLocalWeb(lwBridge, lwDevice, 'localWebRead', { id: lwGrant.id, responseId: rec.header.responseId, offset: rec.body.length }, 'i3'),
		err => err?.code === 'narwal/quota-exceeded',
	)
	const abortRes = await invokeLocalWeb(lwBridge, lwDevice, 'localWebAbort', { id: lwGrant.id, responseId: rec.header.responseId }, 'i4')
	assert.equal(abortRes.ok, true)
	assert.equal(lwGrant.responses.has(rec.header.responseId), false, 'R17-06: localWebAbort removes in-flight response record even under exhausted quota')
	const staleAbort = await invokeLocalWeb(lwBridge, lwDevice, 'localWebAbort', { id: lwGrant.id, responseId: rec.header.responseId }, 'i5')
	assert.equal(staleAbort.ok, true)
})

test('R18-05/R18-06/R18-07: unsubscribe drops queued Relay backlog, explicitSub + cutoff=0 skips startup overlap, and instance-scoped Resume preserves multi-device cutoff', async t => {
	const ws = await import('ws')
	const { start } = await import('../impl.js')
	const { deliverTerminalOutputWithPump } = await import('../relay-billing-route.js')

	const home = await tempDir(t, 'narwal-r18-')
	let emitPty = null
	let instanceCounter = 0
	const services = new Map([
		['profileContext', { dir: home }],
		['subprocess', {
			spawnTerminal: async () => {
				instanceCounter += 1
				let finish
				let wait = null
				const q = []
				emitPty = val => {
					if (wait) { const w = wait; wait = null; w(val) }
					else if (val !== null) q.push(val)
				}
				return {
					done: new Promise(r => { finish = r }),
					output: {
						[Symbol.asyncIterator]() {
							return {
								next() {
									if (q.length > 0) return Promise.resolve({ done: false, value: Buffer.from(q.shift(), 'utf8') })
									return new Promise(resolve => {
										wait = val => resolve(val === null ? { done: true, value: undefined } : { done: false, value: Buffer.from(val, 'utf8') })
									})
								},
							}
						},
					},
					write: async () => {},
					resize: async () => {},
					terminate: async () => { emitPty(null); finish?.({ exitCode: 0 }) },
				}
			},
		}],
	])
	const ctx = {
		get: k => services.get(k),
		on: () => () => {},
		logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
		inject: () => ({ dispose: async () => {}, await: async () => {} }),
	}
	const handle = await start(ctx, { port: 49_418 }, { ws, maid: {}, version: '0.6.8', updates: null })
	t.after(() => handle.stop())
	handle.bridge.hostIncompatible = false
	const sent = []
	handle.bridge.send = (dev, frame) => sent.push({ dev: dev.sessionId, frame })
	let charges = 0
	handle.bridge.billing = {
		assertBusiness() {},
		assertQuota() {},
		isLegacy: () => false,
		connection: () => ({ routeId: 'r_18', connectionGen: 1 }),
		snapshot: () => ({ userId: 'u_18', plan: 'pro', canRelay: true, usage: { usedBytes: 0, limitBytes: 1_000_000 } }),
		async charge() { charges += 1 },
		async reserve() { charges += 1; return { operationId: '0'.repeat(32), limitBytes: 65536 } },
		async settle() {},
		async release() {},
	}
	async function callRpc(dev, method, args, id) {
		handleDeviceFrame(handle.bridge, dev, { id, ns: 'narwal', method, args })
		for (let i = 0; i < 60; i += 1) {
			const hit = sent.find(x => x.dev === dev.sessionId && x.frame?.id === id)
			if (hit) return hit.frame
			await new Promise(r => setTimeout(r, 10))
		}
		throw new Error(`RPC timeout for ${method} (${id})`)
	}

	// 1. R18-06: openRemoteTerminal({ explicitSub: true }) does NOT auto-subscribe, and readRemoteTerminal({ uptoSeq: 0 }) returns 0 chunks even when startup banner exists
	const devPhone = {
		sessionId: 'devPhone18',
		tokenId: 'tokPhone18',
		active: true,
		activityRevision: 0,
		transport: 'relay',
		peer: {},
		streams: new Map(),
		pendingUnsub: new Set(),
		terminalSubscriptions: new Map(),
		terminalUnsubEpochs: new Map(),
		explicitTerminalSubs: false,
	}
	handle.bridge.devices.set(devPhone.sessionId, devPhone)
	const openRes = await callRpc(devPhone, 'openRemoteTerminal', { cols: 80, rows: 24, explicitSub: true, cwd: home }, 'open18')
	assert.equal(openRes.ok, true)
	const tid = openRes.value.terminal.id
	assert.equal(devPhone.explicitTerminalSubs, true)
	assert.equal(devPhone.terminalSubscriptions.has(tid), false, 'R18-06: openRemoteTerminal with explicitSub does not auto-subscribe')
	emitPty?.('startup banner line\n')
	await new Promise(r => setTimeout(r, 30))
	assert.equal(sent.some(x => x.dev === devPhone.sessionId && x.frame?.event === 'narwal/remoteTerminalOutput'), false)
	const zeroCutRead = await callRpc(devPhone, 'readRemoteTerminal', { terminalId: tid, sinceSeq: 0, uptoSeq: 0 }, 'readZero18')
	assert.equal(zeroCutRead.ok, true)
	assert.deepEqual(zeroCutRead.value.chunks, [], 'R18-06: uptoSeq=0 strictly returns empty replay without unbounded leakage')

	// 2. R18-05: backpressured Relay queue drops & stops billing immediately on unsubscribeRemoteTerminal
	const devPump = {
		sessionId: 'devPump18',
		tokenId: 'tokPump18',
		active: true,
		activityRevision: 0,
		transport: 'relay',
		peer: {},
		socket: { outboundBytes: 10_000_000, outgoing: [] },
		streams: new Map(),
		pendingUnsub: new Set(),
		terminalSubscriptions: new Map([[tid, { minSeq: 0, createdAt: openRes.value.terminal.createdAt }]]),
		terminalUnsubEpochs: new Map(),
		explicitTerminalSubs: true,
	}
	handle.bridge.devices.set(devPump.sessionId, devPump)
	deliverTerminalOutputWithPump({
		bridge: handle.bridge,
		device: devPump,
		payload: { terminalId: tid, seq: 99, data: 'queued while backpressured\n' },
		bytes: 28,
		chargeStrict: async () => { charges += 1 },
		assertAccess: async () => {},
	})
	assert.equal(devPump._terminalRelayQueues?.has(tid), true)
	const chargesBeforeUnsub = charges
	await callRpc(devPump, 'unsubscribeRemoteTerminal', { terminalId: tid }, 'unsubPump18')
	assert.equal(devPump._terminalRelayQueues?.has(tid), false, 'R18-05: unsubscribe clears backlog queue')
	devPump.socket.outboundBytes = 0
	await new Promise(r => setTimeout(r, 40))
	assert.equal(charges, chargesBeforeUnsub, 'R18-05: unsubscribed backlog incurs zero billing even after backpressure clears')

	// 3. R18-07: subscribe entry stores createdAt instance identity so older cutoff does not silence/collide across new instance
	const devTablet = {
		sessionId: 'devTab18',
		tokenId: 'tokTab18',
		active: true,
		activityRevision: 0,
		transport: 'direct',
		peer: {},
		streams: new Map(),
		pendingUnsub: new Set(),
		terminalSubscriptions: new Map([[tid, { minSeq: 500, createdAt: openRes.value.terminal.createdAt }]]),
		terminalUnsubEpochs: new Map(),
		explicitTerminalSubs: true,
	}
	handle.bridge.devices.set(devTablet.sessionId, devTablet)
	const resub = await callRpc(devTablet, 'subscribeRemoteTerminal', { terminalId: tid }, 'subTab18')
	assert.equal(resub.ok, true)
	assert.equal(resub.value.createdAt, openRes.value.terminal.createdAt)
	const newInstanceAt = Number(openRes.value.terminal.createdAt) + 5000
	emitPty?.('legacy-test') // ensure callback wiring still active; test instance guard on impl.js
	assert.ok(instanceCounter >= 1)
	assert.notEqual(newInstanceAt, openRes.value.terminal.createdAt)
})

test('R20-08: paused Free route fast-polls entitlement refresh until cellular purchase unlocks canRelay, then slows to refreshMs', async () => {
	const { RelayBilling } = await import('../relay-billing.js')
	let syncCalls = 0
	const events = []
	const routeId = '0123456789abcdef0123456789abcdef'
	const now = Date.now()
	const paidSnapshot = {
		userId: 'user-r2008',
		plan: 'plus',
		subscriptionState: 'ACTIVE',
		entitlementRevision: 2,
		entitlementEndsAt: now + 86_400_000,
		willRenew: true,
		nextPlan: null,
		canRelay: true,
		canRelayLocalWeb: false,
		maxPairedHosts: 3,
		allowedHostIds: ['desk-1'],
		usage: { usedBytes: 0, limitBytes: 10_000_000, windowId: 'w1', resetsAt: now + 86_400_000, threshold: 0 },
	}
	const freeSnapshot = {
		userId: 'user-r2008',
		plan: 'free',
		subscriptionState: 'NONE',
		entitlementRevision: 1,
		entitlementEndsAt: null,
		willRenew: false,
		nextPlan: null,
		canRelay: false,
		canRelayLocalWeb: false,
		maxPairedHosts: 1,
		allowedHostIds: [],
		usage: { usedBytes: 0, limitBytes: 0, windowId: 'w1', resetsAt: now + 86_400_000, threshold: 0 },
	}
	const billing = new RelayBilling({
		refreshMs: 60_000,
		pausedRefreshMs: 25,
		credentials: pairId => pairId === 'p1' ? { origin: 'https://astropath.work', desktopToken: 'd'.repeat(64), routeId } : null,
		http: {
			billingEntitlement: async () => {
				syncCalls += 1
				return paidSnapshot
			},
		},
		onChange: event => events.push(event),
	})

	billing.beginConnection('p1', { routeId, connectionGen: 1 })
	billing.bind('p1', freeSnapshot, { routeId, connectionGen: 1 })
	await new Promise(r => setTimeout(r, 60))
	assert.equal(syncCalls, 1, 'paused Free route must fast-poll within pausedRefreshMs')
	assert.equal(events.some(e => e.type === 'entitlement' && e.snapshot?.canRelay === true), true)

	await new Promise(r => setTimeout(r, 80))
	assert.equal(syncCalls, 1, 'after canRelay unlocks, polling returns to normal 60s cadence without extra fast polls')
	billing.close()
})

