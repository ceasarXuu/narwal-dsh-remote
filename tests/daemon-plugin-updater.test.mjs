import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { NarwalDaemon } from '../daemon/daemon.js'
import { ALLOWED_IPC_ACTIONS, createIpcClient } from '../daemon/ipc.js'
import { DAEMON_STATES } from '../daemon/lifecycle.js'
import {
	createPluginUpdater,
	DEFAULT_REGISTRIES,
	isDshVersionCompatible,
	isTarballUrlAllowed,
	readInstalledPluginMeta,
	resolveInstalledPluginDir,
	validateTarEntries,
	verifyTarballIntegrity,
} from '../daemon/plugin-updater.js'
import { buildTrayModel, SUPPORTED_TRAY_LOCALES } from '../daemon/tray-model.js'

function makeTempDir(t, prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}

function makePaths(root) {
	const daemonHome = join(root, 'daemon')
	const pluginStatusDir = join(root, 'narwal-server')
	return {
		profileHome: root,
		pluginStatusDir,
		pluginStatusFile: join(pluginStatusDir, 'status.json'),
		daemonHome,
		stateFile: join(daemonHome, 'daemon.json'),
		lockFile: join(daemonHome, 'daemon.lock'),
		shutdownMarkerFile: join(daemonHome, 'shutdown-marker.json'),
		logFile: join(daemonHome, 'daemon.log'),
		binDir: join(daemonHome, 'bin'),
	}
}

function streamResponse(bytes, { status = 200, headers = {} } = {}) {
	const buf = Buffer.from(bytes)
	let sent = false
	const body = new ReadableStream({
		pull(controller) {
			if (!sent) {
				sent = true
				controller.enqueue(new Uint8Array(buf))
			}
			controller.close()
		},
	})
	return new Response(body, { status, headers })
}

function buildRealTgz(t, { version = '0.6.12', name = 'narwal-dsh-remote', includeCli = true, includeIndex = true } = {}) {
	const work = makeTempDir(t, 'narwal-tgz-src-')
	const pkgDir = join(work, 'package')
	mkdirSync(join(pkgDir, 'daemon'), { recursive: true })
	writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }), 'utf8')
	if (includeIndex) writeFileSync(join(pkgDir, 'index.js'), `export const version = ${JSON.stringify(version)}\n`, 'utf8')
	if (includeCli) writeFileSync(join(pkgDir, 'daemon', 'cli.js'), `// cli ${version}\n`, 'utf8')
	const tgzPath = join(work, 'pkg.tgz')
	execFileSync('tar', ['-czf', tgzPath, '-C', work, 'package'])
	const bytes = readFileSync(tgzPath)
	const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
	const shasum = createHash('sha1').update(bytes).digest('hex')
	return { bytes, integrity, shasum }
}

function installFakePlugin(dir, { version = '0.6.11', isGit = false } = {}) {
	mkdirSync(join(dir, 'daemon'), { recursive: true })
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'narwal-dsh-remote', version }), 'utf8')
	writeFileSync(join(dir, 'index.js'), `export const version = ${JSON.stringify(version)}\n`, 'utf8')
	writeFileSync(join(dir, 'daemon', 'cli.js'), `// cli ${version}\n`, 'utf8')
	if (isGit) mkdirSync(join(dir, '.git'), { recursive: true })
}

/* ---------------- Pure Helpers ---------------- */

test('plugin-updater helpers: resolveInstalledPluginDir and readInstalledPluginMeta', t => {
	const realDir = resolveInstalledPluginDir()
	assert.equal(existsSync(join(realDir, 'package.json')), true)
	const realMeta = readInstalledPluginMeta(realDir)
	assert.equal(realMeta.name, 'narwal-dsh-remote')
	assert.ok(typeof realMeta.version === 'string' && realMeta.version.length > 0)

	const tmp = makeTempDir(t, 'narwal-meta-')
	installFakePlugin(tmp, { version: '0.6.11', isGit: true })
	assert.deepEqual(readInstalledPluginMeta(tmp), {
		name: 'narwal-dsh-remote',
		version: '0.6.11',
		isGitCheckout: true,
	})
})

test('plugin-updater helpers: isTarballUrlAllowed enforces HTTPS allowlist without credentials', () => {
	assert.equal(isTarballUrlAllowed('https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz'), true)
	assert.equal(isTarballUrlAllowed('https://registry.npmmirror.com/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz'), true)
	assert.equal(isTarballUrlAllowed('https://cdn.npmmirror.com/packages/narwal-dsh-remote/0.6.12/narwal-dsh-remote-0.6.12.tgz'), true)

	assert.equal(isTarballUrlAllowed('http://registry.npmjs.org/narwal-dsh-remote/-/a.tgz'), false)
	assert.equal(isTarballUrlAllowed('https://evil.example.com/a.tgz'), false)
	assert.equal(isTarballUrlAllowed('https://user:pass@registry.npmjs.org/a.tgz'), false)
	assert.equal(isTarballUrlAllowed('https://token@registry.npmjs.org/a.tgz'), false)
	assert.equal(isTarballUrlAllowed('https://registry.npmjs.org.evil.com/a.tgz'), false)
	assert.equal(isTarballUrlAllowed('not-a-url'), false)
	assert.equal(isTarballUrlAllowed(''), false)
	assert.equal(isTarballUrlAllowed(null), false)
})

test('plugin-updater helpers: verifyTarballIntegrity validates sha512 SRI, sha1 shasum, and fails closed', () => {
	const payload = Buffer.from('narwal-plugin-archive-payload')
	const sha512 = `sha512-${createHash('sha512').update(payload).digest('base64')}`
	const sha1 = createHash('sha1').update(payload).digest('hex')

	assert.equal(verifyTarballIntegrity(payload, { integrity: sha512 }), true)
	assert.equal(verifyTarballIntegrity(payload, { integrity: sha512, shasum: '0'.repeat(40) }), true)
	assert.equal(verifyTarballIntegrity(payload, { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` }), false)
	assert.equal(verifyTarballIntegrity(payload, { integrity: 'sha256-abc', shasum: sha1 }), false)
	assert.equal(verifyTarballIntegrity(payload, { shasum: sha1 }), true)
	assert.equal(verifyTarballIntegrity(payload, { shasum: 'f'.repeat(40) }), false)
	assert.equal(verifyTarballIntegrity(payload, { shasum: 'not-hex' }), false)
	assert.equal(verifyTarballIntegrity(payload, {}), false)
	assert.equal(verifyTarballIntegrity(payload, { integrity: '', shasum: '' }), false)
	assert.equal(verifyTarballIntegrity('not-bytes', { integrity: sha512 }), false)
})

test('plugin-updater helpers: isDshVersionCompatible compares DSH engines ranges accurately', () => {
	assert.equal(isDshVersionCompatible('>=0.2.1-rc.1 <0.4.0-0', null), true)
	assert.equal(isDshVersionCompatible('>=0.2.1-rc.1 <0.4.0-0', ''), true)
	assert.equal(isDshVersionCompatible(null, '0.3.0-rc.4'), true)
	assert.equal(isDshVersionCompatible('>=0.2.1-rc.1 <0.4.0-0', '0.3.0-rc.4'), true)
	assert.equal(isDshVersionCompatible('>=0.2.1-rc.1 <0.4.0-0', '0.2.1-rc.1'), true)
	assert.equal(isDshVersionCompatible('>=0.2.1-rc.1 <0.4.0-0', '0.2.0'), false)
	assert.equal(isDshVersionCompatible('>=0.2.1-rc.1 <0.4.0-0', '0.4.0-rc.1'), false)
	assert.equal(isDshVersionCompatible('>=0.3.0-rc.1', '0.2.9'), false)
	assert.equal(isDshVersionCompatible('>=0.3.0-rc.1', '0.3.0-rc.4'), true)
})

test('plugin-updater helpers: validateTarEntries rejects traversal, absolute, drive letters, null bytes, empty', () => {
	assert.equal(validateTarEntries(['package/package.json', 'package/index.js', 'package/daemon/cli.js']), true)

	assert.equal(validateTarEntries([]), false)
	assert.equal(validateTarEntries(null), false)
	assert.equal(validateTarEntries([123]), false)
	assert.equal(validateTarEntries(['']), false)
	assert.equal(validateTarEntries(['package/../evil.js']), false)
	assert.equal(validateTarEntries(['../evil.js']), false)
	assert.equal(validateTarEntries(['package\\..\\evil.js']), false)
	assert.equal(validateTarEntries(['/etc/passwd']), false)
	assert.equal(validateTarEntries(['\\Windows\\System32\\cmd.exe']), false)
	assert.equal(validateTarEntries(['C:\\evil.exe']), false)
	assert.equal(validateTarEntries(['c:/evil.exe']), false)
	assert.equal(validateTarEntries(['package/good.js\0evil']), false)
})

/* ---------------- Check & Registry Fallback ---------------- */

test('createPluginUpdater: registry fallback cancels non-OK body and reports available/up-to-date/incompatible', async t => {
	const dir = makeTempDir(t, 'narwal-updater-check-')
	installFakePlugin(dir, { version: '0.6.11' })

	let firstBodyCancelled = false
	const calls = []
	let now = 1_000_000
	let dshVersion = '0.3.0-rc.4'
	let mirrorPayload = {
		name: 'narwal-dsh-remote',
		version: '0.6.12',
		engines: { dsh: '>=0.2.1-rc.1 <0.4.0-0' },
		dist: {
			tarball: 'https://registry.npmmirror.com/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
			integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
		},
	}

	const updater = createPluginUpdater({
		pluginDir: dir,
		clock: () => now,
		getDshVersion: () => dshVersion,
		registries: DEFAULT_REGISTRIES,
		checkCooldownMs: 5_000,
		fetchImpl: async (url) => {
			calls.push(url)
			if (url.startsWith('https://registry.npmjs.org/')) {
				return {
					ok: false,
					status: 503,
					body: { cancel: async () => { firstBodyCancelled = true } },
					json: async () => { throw new Error('must not parse non-OK body') },
				}
			}
			return streamResponse(Buffer.from(JSON.stringify(mirrorPayload), 'utf8'))
		},
	})

	const snap1 = await updater.checkForUpdate({ force: true })
	assert.equal(firstBodyCancelled, true, 'non-OK response body must be cancelled')
	assert.deepEqual(calls, [
		'https://registry.npmjs.org/narwal-dsh-remote/latest',
		'https://registry.npmmirror.com/narwal-dsh-remote/latest',
	])
	assert.equal(snap1.state, 'available')
	assert.equal(snap1.currentVersion, '0.6.11')
	assert.equal(snap1.latestVersion, '0.6.12')
	assert.equal(snap1.compatible, true)

	// Respects cooldown unless forced
	const callCountBefore = calls.length
	await updater.checkForUpdate({ force: false })
	assert.equal(calls.length, callCountBefore)

	// Incompatible DSH version
	dshVersion = '0.2.0'
	const snapIncompat = await updater.checkForUpdate({ force: true })
	assert.equal(snapIncompat.state, 'error')
	assert.equal(snapIncompat.errorCode, 'dsh-incompatible')
	assert.equal(snapIncompat.compatible, false)

	// Up-to-date when version equals current
	dshVersion = '0.3.0-rc.4'
	mirrorPayload = { ...mirrorPayload, version: '0.6.11' }
	const snapUp = await updater.checkForUpdate({ force: true })
	assert.equal(snapUp.state, 'up-to-date')
	assert.equal(snapUp.errorCode, null)
})

test('createPluginUpdater: coalesces concurrent checkForUpdate calls (single-flight)', async t => {
	const dir = makeTempDir(t, 'narwal-updater-coalesce-')
	installFakePlugin(dir, { version: '0.6.11' })
	let fetchCalls = 0
	let release
	const gate = new Promise(resolve => { release = resolve })

	const updater = createPluginUpdater({
		pluginDir: dir,
		fetchImpl: async () => {
			fetchCalls += 1
			await gate
			return streamResponse(Buffer.from(JSON.stringify({
					version: '0.6.12',
					dist: {
						tarball: 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
						shasum: 'a'.repeat(40),
					},
				}), 'utf8'))
		},
	})

	const p1 = updater.checkForUpdate({ force: true })
	const p2 = updater.checkForUpdate({ force: true })
	release()
	const [r1, r2] = await Promise.all([p1, p2])
	assert.equal(fetchCalls, 1)
	assert.equal(r1.state, 'available')
	assert.equal(r2.state, 'available')
})

/* ---------------- Git Checkout Protection ---------------- */

test('createPluginUpdater: refuses to overwrite git checkout plugin directory', async t => {
	const dir = makeTempDir(t, 'narwal-updater-git-')
	installFakePlugin(dir, { version: '0.6.11', isGit: true })
	let fetchCalls = 0
	const updater = createPluginUpdater({
		pluginDir: dir,
		fetchImpl: async () => { fetchCalls += 1; throw new Error('must not fetch') },
	})
	const res = await updater.applyUpdate()
	assert.equal(res.ok, false)
	assert.equal(res.errorCode, 'git-checkout-protected')
	assert.equal(fetchCalls, 0)
	assert.equal(updater.snapshot().isGitCheckout, true)
})

/* ---------------- End-to-End Real Tarball Atomic Swap & Rollback ---------------- */

test('createPluginUpdater: end-to-end atomic swap with real tgz, integrity check, redirect allowlist, and restartDsh', async t => {
	const root = makeTempDir(t, 'narwal-updater-e2e-')
	const pluginDir = join(root, 'plugin')
	const stagingRoot = join(root, 'staging')
	installFakePlugin(pluginDir, { version: '0.6.11' })

	const { bytes, integrity } = buildRealTgz(t, { version: '0.6.12' })
	const events = []
	let downloadCount = 0

	const updater = createPluginUpdater({
		pluginDir,
		stagingRoot,
		platform: 'darwin',
		isDshRunning: () => true,
		stopDsh: async () => { events.push('stop-dsh'); return { ok: true } },
		restartDsh: async () => { events.push('restart-dsh'); return { ok: true } },
		fetchImpl: async (url) => {
			if (url.endsWith('/latest')) {
				return streamResponse(Buffer.from(JSON.stringify({
						version: '0.6.12',
						engines: { dsh: '>=0.2.1-rc.1 <0.4.0-0' },
						dist: {
							tarball: 'https://registry.npmmirror.com/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
							integrity,
						},
					}), 'utf8'))
			}
			downloadCount += 1
			if (url.includes('registry.npmmirror.com')) {
				return new Response(null, {
					status: 302,
					headers: { location: 'https://cdn.npmmirror.com/packages/narwal-dsh-remote/0.6.12/pkg.tgz' },
				})
			}
			return streamResponse(bytes)
		},
	})

	const [r1, r2] = await Promise.all([updater.applyUpdate(), updater.applyUpdate()])
	assert.equal(r1.ok, true)
	assert.equal(r1.updated, true)
	assert.equal(r1.from, '0.6.11')
	assert.equal(r1.to, '0.6.12')
	assert.deepEqual(r2, r1)
	assert.equal(downloadCount, 2) // 1 redirect hop + 1 actual tarball stream
	assert.deepEqual(events, ['restart-dsh'])

	const updatedMeta = readInstalledPluginMeta(pluginDir)
	assert.equal(updatedMeta.version, '0.6.12')
	assert.equal(existsSync(join(pluginDir, 'index.js')), true)
	assert.equal(existsSync(join(pluginDir, 'daemon', 'cli.js')), true)
	assert.equal(updater.snapshot().state, 'updated')
	assert.equal(updater.snapshot().currentVersion, '0.6.12')
	assert.ok(typeof updater.snapshot().updatedAt === 'number')
})

test('createPluginUpdater: rolls back cleanly when second rename fails during swap', async t => {
	const root = makeTempDir(t, 'narwal-updater-rollback-')
	const pluginDir = join(root, 'plugin')
	const stagingRoot = join(root, 'staging')
	installFakePlugin(pluginDir, { version: '0.6.11' })

	const { bytes, shasum } = buildRealTgz(t, { version: '0.6.12' })
	let renameCalls = 0
	const updater = createPluginUpdater({
		pluginDir,
		stagingRoot,
		renameImpl: async (from, to) => {
			renameCalls += 1
			if (renameCalls === 2) {
				throw Object.assign(new Error('simulated swap failure'), { code: 'EIO' })
			}
			return rename(from, to)
		},
		fetchImpl: async (url) => {
			if (url.endsWith('/latest')) {
				return streamResponse(Buffer.from(JSON.stringify({
						version: '0.6.12',
						dist: {
							tarball: 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
							shasum,
						},
					}), 'utf8'))
			}
			return streamResponse(bytes)
		},
	})

	const res = await updater.applyUpdate()
	assert.equal(res.ok, false)
	assert.equal(res.errorCode, 'swap-failed')
	assert.equal(readInstalledPluginMeta(pluginDir).version, '0.6.11', 'rollback must restore original plugin directory')
	assert.equal(updater.snapshot().state, 'error')
	// Candidate preserved for retry on transient swap failure
	assert.equal(updater.snapshot().latestVersion, '0.6.12')
	assert.ok(updater.snapshot().tarballUrl)
})

test('createPluginUpdater: rejects bad integrity and unsafe tar paths before extraction', async t => {
	const root = makeTempDir(t, 'narwal-updater-sec-')
	const pluginDir = join(root, 'plugin')
	installFakePlugin(pluginDir, { version: '0.6.11' })
	const { bytes } = buildRealTgz(t, { version: '0.6.12' })

	const badIntegrityUpdater = createPluginUpdater({
		pluginDir,
		fetchImpl: async (url) => {
			if (url.endsWith('/latest')) {
				return streamResponse(Buffer.from(JSON.stringify({
						version: '0.6.12',
						dist: {
							tarball: 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
							shasum: '0'.repeat(40),
						},
					}), 'utf8'))
			}
			return streamResponse(bytes)
		},
	})
	const badRes = await badIntegrityUpdater.applyUpdate()
	assert.equal(badRes.ok, false)
	assert.equal(badRes.errorCode, 'integrity-mismatch')
	assert.equal(readInstalledPluginMeta(pluginDir).version, '0.6.11')
	assert.equal(badIntegrityUpdater.snapshot().tarballUrl, null)
})

test('createPluginUpdater: win32 stops DSH before swapping plugin directory', async t => {
	const root = makeTempDir(t, 'narwal-updater-win32-')
	const pluginDir = join(root, 'plugin')
	installFakePlugin(pluginDir, { version: '0.6.11' })
	const { bytes, integrity } = buildRealTgz(t, { version: '0.6.12' })
	const events = []

	const updater = createPluginUpdater({
		pluginDir,
		platform: 'win32',
		isDshRunning: () => true,
		stopDsh: async () => { events.push('stop-dsh'); return { ok: true } },
		restartDsh: async () => { events.push('restart-dsh'); return { ok: true } },
		renameImpl: async (from, to) => {
			events.push('rename')
			return rename(from, to)
		},
		fetchImpl: async (url) => {
			if (url.endsWith('/latest')) {
				return streamResponse(Buffer.from(JSON.stringify({
						version: '0.6.12',
						dist: {
							tarball: 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
							integrity,
						},
					}), 'utf8'))
			}
			return streamResponse(bytes)
		},
	})

	const res = await updater.applyUpdate()
	assert.equal(res.ok, true)
	assert.deepEqual(events, ['stop-dsh', 'rename', 'rename', 'restart-dsh'])
})

/* ---------------- IPC Integration on NarwalDaemon ---------------- */

test('NarwalDaemon: exposes check-plugin-update and apply-plugin-update over IPC', async t => {
	const dir = makeTempDir(t, 'narwal-daemon-updater-ipc-')
	const paths = makePaths(dir)
	assert.equal(ALLOWED_IPC_ACTIONS.has('check-plugin-update'), true)
	assert.equal(ALLOWED_IPC_ACTIONS.has('apply-plugin-update'), true)

	let updaterState = {
		state: 'idle',
		currentVersion: '0.6.11',
		latestVersion: null,
		compatible: true,
		tarballUrl: null,
		integrity: null,
		shasum: null,
		checkedAt: null,
		updatedAt: null,
		error: null,
		errorCode: null,
		isGitCheckout: false,
	}

	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		bridgePort: 0,
		pollIntervalMs: 60_000,
		enableTray: false,
		enableStandby: false,
		enableAutoUpdateCheck: false,
		launchOnBoot: false,
		pluginUpdater: {
			snapshot: () => ({ ...updaterState }),
			checkForUpdate: async () => {
				updaterState = {
					...updaterState,
					state: 'available',
					latestVersion: '0.6.12',
					tarballUrl: 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
					checkedAt: Date.now(),
				}
				return { ...updaterState }
			},
			applyUpdate: async () => {
				updaterState = {
					...updaterState,
					state: 'updated',
					currentVersion: '0.6.12',
					latestVersion: '0.6.12',
					tarballUrl: null,
					updatedAt: Date.now(),
				}
				return { ok: true, updated: true, from: '0.6.11', to: '0.6.12' }
			},
		},
		launcher: {
			probeProcess: async () => ({ running: false, pid: null, source: 'mock' }),
			probeHealth: async () => ({ healthy: false, deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => false,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()

	const client = createIpcClient({ stateFile: paths.stateFile })
	const st0 = await client.getStatus({ locale: 'zh' })
	assert.equal(st0.ok, true)
	assert.equal(st0.status.pluginUpdate.state, 'idle')
	assert.equal(st0.status.tray.items.find(i => i.id === 'plugin-update'), undefined)

	const checkResp = await client.sendAction('check-plugin-update')
	assert.equal(checkResp.ok, true)
	assert.equal(checkResp.result.pluginUpdate.state, 'available')

	const st1 = await client.getStatus({ locale: 'zh' })
	const row1 = st1.status.tray.items.find(i => i.id === 'plugin-update')
	assert.equal(row1, undefined, 'available (not yet pre-downloaded) must remain hidden in tray menu')

	updaterState = {
		...updaterState,
		state: 'ready',
		stagedVersion: '0.6.12',
		stagedReady: true,
	}
	const stReady = await client.getStatus({ locale: 'zh' })
	const rowReady = stReady.status.tray.items.find(i => i.id === 'plugin-update')
	assert.equal(rowReady.action, 'apply-plugin-update')
	assert.match(rowReady.label, /0\.6\.12/)

	const applyResp = await client.sendAction('apply-plugin-update')
	assert.equal(applyResp.ok, true)
	assert.equal(applyResp.result.to, '0.6.12')
	assert.equal(applyResp.result.pluginUpdate.state, 'updated')

	const st2 = await client.getStatus({ locale: 'zh' })
	assert.equal(st2.status.tray.items.find(i => i.id === 'plugin-update'), undefined)
})

/* ---------------- Tray Model: All 13 Locales & All Update States ---------------- */

test('tray-model: hides plugin-update row unless actionable across all 13 locales with zero DSH controls', () => {
	const forbidden = new Set(['start-dsh', 'open-dsh', 'restart-dsh', 'stop-dsh', 'reset-breaker'])
	const stateCases = [
		{ name: 'idle', pluginUpdate: { state: 'idle', currentVersion: '0.6.11' }, visible: false },
		{ name: 'up-to-date', pluginUpdate: { state: 'up-to-date', currentVersion: '0.6.11' }, visible: false },
		{ name: 'checking', pluginUpdate: { state: 'checking', currentVersion: '0.6.11' }, visible: false },
		{ name: 'available', pluginUpdate: { state: 'available', currentVersion: '0.6.11', latestVersion: '0.6.12', compatible: true, tarballUrl: 'https://registry.npmjs.org/a.tgz' }, visible: false },
		{ name: 'downloading', pluginUpdate: { state: 'downloading', currentVersion: '0.6.11', latestVersion: '0.6.12', compatible: true, tarballUrl: 'https://registry.npmjs.org/a.tgz' }, visible: false },
		{ name: 'ready', pluginUpdate: { state: 'ready', currentVersion: '0.6.11', latestVersion: '0.6.12', compatible: true, stagedVersion: '0.6.12', stagedReady: true }, visible: true, action: 'apply-plugin-update', enabled: true },
		{ name: 'updating', pluginUpdate: { state: 'updating', currentVersion: '0.6.11', latestVersion: '0.6.12' }, visible: true, action: null, enabled: false },
		{ name: 'updated', pluginUpdate: { state: 'updated', currentVersion: '0.6.12', latestVersion: '0.6.12' }, visible: false },
		{ name: 'error-check', pluginUpdate: { state: 'error', currentVersion: '0.6.11', errorCode: 'registry-unavailable' }, visible: false },
		{ name: 'error-check-with-stale-candidate', pluginUpdate: { state: 'error', currentVersion: '0.6.11', latestVersion: '0.6.12', compatible: true, tarballUrl: 'https://registry.npmjs.org/a.tgz', errorCode: 'registry-unavailable' }, visible: false },
		{ name: 'error-apply', pluginUpdate: { state: 'error', currentVersion: '0.6.11', latestVersion: '0.6.12', compatible: true, tarballUrl: 'https://registry.npmjs.org/a.tgz', errorCode: 'swap-failed' }, visible: true, action: 'apply-plugin-update', enabled: true },
	]

	assert.equal(SUPPORTED_TRAY_LOCALES.length, 13)
	for (const locale of SUPPORTED_TRAY_LOCALES) {
		for (const c of stateCases) {
			const model = buildTrayModel({
				dshRunning: true,
				autostartEnabled: false,
				plugin: { healthy: true },
				pluginUpdate: c.pluginUpdate,
				lifecycle: { state: DAEMON_STATES.RUNNING },
			}, { locale })
			assert.equal(model.items.filter(i => i.kind === 'switch').length, 3)
			const item = model.items.find(i => i.id === 'plugin-update')
			if (!c.visible) {
				assert.equal(item, undefined, `expected hidden plugin-update item for ${locale}/${c.name}`)
			} else {
				assert.ok(item, `missing plugin-update item for ${locale}/${c.name}`)
				assert.equal(item.kind, 'action')
				assert.equal(item.action, c.action, `wrong action for ${locale}/${c.name}`)
				assert.equal(item.enabled, c.enabled, `wrong enabled for ${locale}/${c.name}`)
				assert.ok(typeof item.label === 'string' && item.label.length > 0, `empty label for ${locale}/${c.name}`)
				// Positioned between separator/devices and toggle-autostart switch
				const updateIdx = model.items.findIndex(i => i.id === 'plugin-update')
				const switchIdx = model.items.findIndex(i => i.id === 'toggle-autostart')
				assert.ok(updateIdx > 0 && updateIdx < switchIdx, `plugin-update must appear before toggle-autostart in ${locale}`)
			}
			for (const entry of model.items) {
				assert.equal(forbidden.has(entry.id), false)
				assert.equal(forbidden.has(entry.action), false)
			}
		}
	}
})

/* ---------------- Pre-Download (autoStage) & Async Non-Blocking IPC ---------------- */

test('createPluginUpdater: autoStage pre-downloads in background and applyUpdate swaps with zero extra downloads', async t => {
	const root = makeTempDir(t, 'narwal-updater-autostage-')
	const pluginDir = join(root, 'plugin')
	const stagingRoot = join(root, 'staging')
	installFakePlugin(pluginDir, { version: '0.6.11' })

	const { bytes, integrity } = buildRealTgz(t, { version: '0.6.12' })
	let downloadCount = 0
	let restarted = 0
	const seenStates = []

	const updater = createPluginUpdater({
		pluginDir,
		stagingRoot,
		platform: 'darwin',
		autoStage: true,
		isDshRunning: () => true,
		restartDsh: async () => { restarted += 1; return { ok: true } },
		onStateChange: (snap) => seenStates.push(snap.state),
		fetchImpl: async (url) => {
			if (url.endsWith('/latest')) {
				return streamResponse(Buffer.from(JSON.stringify({
					name: 'narwal-dsh-remote',
					version: '0.6.12',
					engines: { dsh: '>=0.2.1-rc.1 <0.4.0-0' },
					dist: {
						tarball: 'https://registry.npmjs.org/narwal-dsh-remote/-/narwal-dsh-remote-0.6.12.tgz',
						integrity,
					},
				}), 'utf8'))
			}
			downloadCount += 1
			return streamResponse(bytes)
		},
	})

	await updater.checkForUpdate({ force: true })
	for (let i = 0; i < 100 && updater.snapshot().state !== 'ready'; i += 1) {
		await new Promise(resolve => setTimeout(resolve, 20))
	}
	assert.equal(updater.snapshot().state, 'ready')
	assert.equal(updater.snapshot().stagedReady, true)
	assert.equal(updater.snapshot().stagedVersion, '0.6.12')
	assert.equal(downloadCount, 1)
	assert.equal(seenStates.includes('downloading'), true)
	assert.equal(seenStates.includes('ready'), true)
	assert.equal('stageDir' in updater.snapshot(), false)

	const downloadsBeforeApply = downloadCount
	const res = await updater.applyUpdate()
	assert.equal(res.ok, true)
	assert.equal(res.from, '0.6.11')
	assert.equal(res.to, '0.6.12')
	assert.equal(restarted, 1)
	assert.equal(downloadCount, downloadsBeforeApply, 'applyUpdate must reuse pre-staged package with 0 network downloads')
	assert.equal(readInstalledPluginMeta(pluginDir).version, '0.6.12')
	assert.equal(updater.snapshot().state, 'updated')
	assert.equal(updater.snapshot().stagedReady, false)
})

test('NarwalDaemon: apply-plugin-update with async:true returns accepted immediately without blocking IPC', async t => {
	const dir = makeTempDir(t, 'narwal-daemon-updater-async-')
	const paths = makePaths(dir)
	let finishApply
	const gate = new Promise(resolve => { finishApply = resolve })
	let state = {
		state: 'ready',
		currentVersion: '0.6.11',
		latestVersion: '0.6.12',
		compatible: true,
		stagedVersion: '0.6.12',
		stagedReady: true,
		tarballUrl: 'https://registry.npmjs.org/a.tgz',
		integrity: null,
		shasum: null,
		checkedAt: Date.now(),
		updatedAt: null,
		error: null,
		errorCode: null,
		isGitCheckout: false,
	}

	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		bridgePort: 0,
		pollIntervalMs: 60_000,
		enableTray: false,
		enableStandby: false,
		enableAutoUpdateCheck: false,
		launchOnBoot: false,
		pluginUpdater: {
			snapshot: () => ({ ...state }),
			checkForUpdate: async () => ({ ...state }),
			applyUpdate: async () => {
				state = { ...state, state: 'updating' }
				await gate
				state = { ...state, state: 'updated', currentVersion: '0.6.12', stagedVersion: null, stagedReady: false }
				return { ok: true, updated: true, from: '0.6.11', to: '0.6.12' }
			},
		},
		launcher: {
			probeProcess: async () => ({ running: false, pid: null, source: 'mock' }),
			probeHealth: async () => ({ healthy: false, deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => false,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()

	const client = createIpcClient({ stateFile: paths.stateFile })
	const startedAt = Date.now()
	const resp = await client.sendAction('apply-plugin-update', { async: true })
	const elapsedMs = Date.now() - startedAt
	assert.equal(resp.ok, true)
	assert.equal(resp.result.accepted, true)
	assert.ok(elapsedMs < 1_000, `expected immediate non-blocking IPC response, got ${elapsedMs}ms`)

	finishApply()
	for (let i = 0; i < 50 && state.state !== 'updated'; i += 1) {
		await new Promise(resolve => setTimeout(resolve, 10))
	}
	assert.equal(state.state, 'updated')
})
