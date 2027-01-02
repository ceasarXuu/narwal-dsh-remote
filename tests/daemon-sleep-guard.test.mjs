import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { NarwalDaemon } from '../daemon/daemon.js'
import { detectDshInstallation, resolveDshPathFromExecPath } from '../daemon/dsh-launcher.js'
import { createIpcClient } from '../daemon/ipc.js'
import { resolveDaemonPaths } from '../daemon/paths.js'
import { createRelayStandby } from '../daemon/relay-standby.js'
import {
	buildSleepGuardCommand,
	createSleepGuard,
	DEFAULT_PREVENT_SLEEP_ON_AC,
} from '../daemon/sleep-guard.js'
import { buildTrayModel, SUPPORTED_TRAY_LOCALES } from '../daemon/tray-model.js'

function makeFakeChild(pid = 4242) {
	const child = new EventEmitter()
	child.pid = pid
	child.killed = false
	child.signals = []
	child.kill = (sig) => {
		child.killed = true
		child.signals.push(sig ?? 'DEFAULT')
	}
	return child
}

test('sleep-guard: builds OS-native AC-only commands for darwin, win32, and linux', () => {
	const mac = buildSleepGuardCommand({
		platform: 'darwin',
		parentPid: 1234,
		exists: p => p === '/usr/bin/caffeinate',
	})
	assert.deepEqual(mac, {
		command: '/usr/bin/caffeinate',
		args: ['-s', '-w', '1234'],
		mode: 'ac-only',
	})

	assert.equal(buildSleepGuardCommand({
		platform: 'darwin',
		parentPid: 1234,
		exists: () => false,
	}), null)

	const win = buildSleepGuardCommand({
		platform: 'win32',
		parentPid: 5678,
		winHelperScript: 'C:\\Narwal\\sleep-guard-windows.ps1',
		exists: p => p === 'C:\\Narwal\\sleep-guard-windows.ps1',
	})
	assert.equal(win.command, 'powershell.exe')
	assert.equal(win.mode, 'ac-only')
	assert.ok(win.args.includes('C:\\Narwal\\sleep-guard-windows.ps1'))
	assert.ok(win.args.includes('-ParentPid'))
	assert.ok(win.args.includes('5678'))

	const linux = buildSleepGuardCommand({
		platform: 'linux',
		parentPid: 999,
		exists: p => p === '/usr/bin/systemd-inhibit',
	})
	assert.equal(linux.command, '/usr/bin/systemd-inhibit')
	assert.equal(linux.mode, 'ac-only')
	assert.ok(linux.args.includes('--what=sleep'))
})

test('sleep-guard: manages start, toggle, unexpected exit restart, refresh, and clean stop', async () => {
	const spawned = []
	const guard = createSleepGuard({
		enabled: DEFAULT_PREVENT_SLEEP_ON_AC,
		platform: 'darwin',
		parentPid: 1001,
		exists: p => p === '/usr/bin/caffeinate',
		restartDelayMs: 60,
		maxRestarts: 1,
		spawnImpl: (cmd, args) => {
			const child = makeFakeChild(2000 + spawned.length)
			spawned.push({ cmd, args, child })
			return child
		},
	})

	const s1 = guard.start()
	assert.equal(s1.enabled, true)
	assert.equal(s1.active, true)
	assert.equal(s1.mode, 'ac-only')
	assert.equal(s1.reason, 'running')
	assert.equal(spawned.length, 1)

	// Unexpected exit triggers one automatic restart.
	spawned[0].child.emit('exit', 1, null)
	assert.equal(guard.snapshot().active, false)
	await new Promise(resolve => setTimeout(resolve, 120))
	assert.equal(spawned.length, 2)
	assert.equal(guard.snapshot().active, true)

	// Second unexpected exit hits maxRestarts until wake refresh.
	spawned[1].child.emit('exit', 1, null)
	await new Promise(resolve => setTimeout(resolve, 120))
	assert.equal(spawned.length, 2)
	assert.equal(guard.snapshot().reason, 'exited')

	// System wake refresh resets retry budget and restarts cleanly.
	const refreshed = guard.refresh()
	assert.equal(refreshed.active, true)
	assert.equal(spawned.length, 3)

	// Disabling terminates active helper.
	const disabled = guard.setEnabled(false)
	assert.equal(disabled.enabled, false)
	assert.equal(disabled.active, false)
	assert.equal(disabled.mode, 'off')
	assert.equal(spawned[2].child.killed, true)
	assert.deepEqual(spawned[2].child.signals, ['SIGTERM'])

	// Refresh while disabled must stay disabled.
	assert.equal(guard.refresh().active, false)

	// Re-enable and stop cleanly.
	guard.setEnabled(true)
	assert.equal(spawned.length, 4)
	guard.stop()
	assert.equal(spawned[3].child.killed, true)
	assert.equal(guard.snapshot().reason, 'stopped')
})

test('relay-standby: reconnectNow aborts stalled fetch/backoff and immediately re-polls', async () => {
	let attempts = 0
	let sawSecondPoll = false
	let resolveSecondPoll
	const secondPollPromise = new Promise(resolve => { resolveSecondPoll = resolve })

	const handle = createRelayStandby({
		targets: [{ origin: 'https://relay.example.test', routeId: 'r-1', desktopToken: 'tok-1' }],
		onWake: () => {},
		baseBackoffMs: 10_000,
		maxBackoffMs: 30_000,
		fetchImpl: async (_url, init) => {
			attempts += 1
			if (attempts === 1) {
				// Simulate a failed poll entering long 10s backoff.
				throw new Error('network down after sleep')
			}
			sawSecondPoll = true
			resolveSecondPoll()
			return new Promise((_resolve, reject) => {
				init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
			})
		},
	})

	await new Promise(resolve => setTimeout(resolve, 40))
	assert.equal(attempts, 1)

	const t0 = Date.now()
	assert.equal(handle.reconnectNow(), true)
	await secondPollPromise
	const elapsed = Date.now() - t0
	assert.equal(sawSecondPoll, true)
	assert.ok(elapsed < 1000, `expected immediate reconnect after wake, took ${elapsed}ms`)

	await handle.stop()
	assert.equal(handle.reconnectNow(), false)
})

test('NarwalDaemon: persists toggle-prevent-sleep, exposes 13-locale tray switch, and handles wake + clock-jump', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-sleep-guard-daemon-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const paths = resolveDaemonPaths({ env: { NARWAL_PROFILE_HOME: dir } })

	let nowMs = 1_700_000_000_000
	let probeCalls = 0
	let relayReconnectCalls = 0
	let sleepRefreshCalls = 0
	const sleepToggleHistory = []

	const makeDaemon = () => new NarwalDaemon({
		paths,
		enableTray: false,
		enableAutoUpdateCheck: false,
		enableWakeWatchdog: false,
		launchOnBoot: false,
		clock: () => nowMs,
		autostart: {
			getStatus: async () => ({ installed: false }),
			install: async () => ({ ok: true }),
			uninstall: async () => ({ ok: true }),
		},
		launcher: {
			probeProcess: async () => {
				probeCalls += 1
				return { running: false, pid: null }
			},
			probeHealth: async () => ({ healthy: false, port: 48317, deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true, pid: 100 }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => false,
		},
		relayStandbyFactory: () => ({
			active: true,
			targetCount: 1,
			reconnectNow: () => {
				relayReconnectCalls += 1
				return true
			},
			stop: async () => {},
		}),
		sleepGuardFactory: ({ enabled }) => {
			let cur = Boolean(enabled)
			return {
				start: () => ({ enabled: cur, active: cur, mode: cur ? 'ac-only' : 'off', reason: cur ? 'running' : 'disabled', pid: cur ? 999 : null }),
				setEnabled: (next) => {
					cur = Boolean(next)
					sleepToggleHistory.push(cur)
					return { enabled: cur, active: cur, mode: cur ? 'ac-only' : 'off', reason: cur ? 'running' : 'disabled', pid: cur ? 999 : null }
				},
				refresh: () => {
					sleepRefreshCalls += 1
					return { enabled: cur, active: cur, mode: cur ? 'ac-only' : 'off', reason: cur ? 'running' : 'disabled', pid: cur ? 999 : null }
				},
				stop: () => ({ enabled: cur, active: false, mode: cur ? 'ac-only' : 'off', reason: 'stopped', pid: null }),
				snapshot: () => ({ enabled: cur, active: cur, mode: cur ? 'ac-only' : 'off', reason: cur ? 'running' : 'disabled', pid: cur ? 999 : null }),
			}
		},
	})

	const daemon = makeDaemon()
	const snap = await daemon.start()
	assert.equal(snap.preventSleepOnAc, true)
	assert.equal(snap.sleepGuard.active, true)

	// Toggle off over IPC and verify config.json persistence.
	const client = createIpcClient({ stateFile: paths.stateFile })
	const toggleRes = await client.sendAction('toggle-prevent-sleep', { enabled: false })
	assert.equal(toggleRes.ok, true)
	assert.equal(toggleRes.result.preventSleepOnAc, false)
	assert.deepEqual(sleepToggleHistory, [false])
	const savedConfig = JSON.parse(readFileSync(paths.configFile, 'utf8'))
	assert.equal(savedConfig.preventSleepOnAc, false)

	// Wake triggers refresh, immediate relay reconnect, and probe; immediate repeat is debounced.
	const probesBeforeWake = probeCalls
	const wakeRes = await client.sendAction('system-wake', { source: 'macos-workspace' })
	assert.equal(wakeRes.ok, true)
	assert.equal(wakeRes.result.relayReconnected, true)
	assert.equal(sleepRefreshCalls, 1)
	assert.equal(relayReconnectCalls, 1)
	assert.equal(probeCalls, probesBeforeWake + 1)

	const debounced = await client.sendAction('system-wake', { source: 'clock-jump' })
	assert.equal(debounced.result.debounced, true)
	assert.equal(relayReconnectCalls, 1)

	// After debounce window, another wake goes through.
	nowMs += 5_000
	const wakeRes2 = await daemon.handleSystemWake({ source: 'clock-jump', sleepDurationMs: 60_000 })
	assert.equal(wakeRes2.relayReconnected, true)
	assert.equal(relayReconnectCalls, 2)

	// Toggle wake-reconnect off over IPC and verify config.json persistence + gating.
	assert.equal(snap.wakeReconnectEnabled, true)
	const wakeToggleRes = await client.sendAction('toggle-wake-reconnect', { enabled: false })
	assert.equal(wakeToggleRes.ok, true)
	assert.equal(wakeToggleRes.result.wakeReconnectEnabled, false)
	const savedConfig2 = JSON.parse(readFileSync(paths.configFile, 'utf8'))
	assert.equal(savedConfig2.wakeReconnectEnabled, false)

	nowMs += 5_000
	const wakeDisabled = await client.sendAction('system-wake', { source: 'macos-workspace' })
	assert.equal(wakeDisabled.result.disabled, true)
	assert.equal(relayReconnectCalls, 2)

	await daemon.stop({ writeMarker: false })

	// Fresh daemon instance reloads preventSleepOnAc=false and wakeReconnectEnabled=false from config.json.
	const daemon2 = makeDaemon()
	const snap2 = await daemon2.start()
	assert.equal(snap2.preventSleepOnAc, false)
	assert.equal(snap2.sleepGuard.active, false)
	assert.equal(snap2.wakeReconnectEnabled, false)
	await daemon2.stop({ writeMarker: false })

	// Tray switch parity across all 13 locales.
	for (const locale of SUPPORTED_TRAY_LOCALES) {
		const mOff = buildTrayModel({ dshRunning: false, preventSleepOnAc: false, wakeReconnectEnabled: false }, { locale })
		const sw = mOff.items.find(i => i.id === 'toggle-prevent-sleep')
		assert.ok(sw, `missing toggle-prevent-sleep for ${locale}`)
		assert.equal(sw.checked, false)
		assert.equal(sw.action, 'toggle-prevent-sleep')
		const wakeSw = mOff.items.find(i => i.id === 'toggle-wake-reconnect')
		assert.ok(wakeSw, `missing toggle-wake-reconnect for ${locale}`)
		assert.equal(wakeSw.checked, false)
		assert.equal(wakeSw.action, 'toggle-wake-reconnect')
	}
})

test('dsh-launcher: discovers custom Windows DSH executable from persisted path and status.json while ignoring node.exe', t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-dsh-detect-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const customWinExe = 'D:\\DeepSeekHarness\\DeepSeek Harness.exe'
	const statusFile = join(dir, 'status.json')

	assert.equal(resolveDshPathFromExecPath('C:\\Program Files\\nodejs\\node.exe', 'win32'), null)
	assert.equal(resolveDshPathFromExecPath(customWinExe, 'win32'), customWinExe)
	assert.equal(
		resolveDshPathFromExecPath('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', 'darwin'),
		'/Applications/DeepSeek Harness.app',
	)

	writeFileSync(statusFile, JSON.stringify({ execPath: customWinExe }), 'utf8')
	const fromStatus = detectDshInstallation({
		platform: 'win32',
		env: {},
		statusFile,
		exists: p => p === customWinExe,
	})
	assert.equal(fromStatus.found, true)
	assert.equal(fromStatus.appPath, customWinExe)
	assert.equal(fromStatus.source, 'status-file')

	writeFileSync(statusFile, JSON.stringify({ execPath: 'C:\\Program Files\\nodejs\\node.exe' }), 'utf8')
	const fromPersisted = detectDshInstallation({
		platform: 'win32',
		env: {},
		statusFile,
		persistedAppPath: customWinExe,
		exists: p => p === customWinExe,
	})
	assert.equal(fromPersisted.found, true)
	assert.equal(fromPersisted.appPath, customWinExe)
	assert.equal(fromPersisted.source, 'persisted')
})

test('sleep-guard: Windows native helper and PS1 fallback acquire PowerRequestExecutionRequired for Modern Standby S0', () => {
	const cs = readFileSync(new URL('../daemon/tray-windows.cs', import.meta.url), 'utf8')
	const ps1 = readFileSync(new URL('../daemon/sleep-guard-windows.ps1', import.meta.url), 'utf8')
	for (const [label, src] of [['tray-windows.cs', cs], ['sleep-guard-windows.ps1', ps1]]) {
		assert.match(src, /PowerCreateRequest/, `${label} must call PowerCreateRequest`)
		assert.match(src, /PowerRequestExecutionRequired/, `${label} must hold PowerRequestExecutionRequired`)
		assert.match(src, /PowerClearRequest/, `${label} must clear PowerRequest on battery/exit`)
	}
})
