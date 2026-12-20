import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
	generateMacLaunchAgentPlist,
	generateWindowsPowerShellScript,
	generateWindowsSchtasksArgs,
	generateWindowsVbsLauncher,
	getMacLaunchAgentStatus,
	getWindowsAutostartStatus,
	installMacLaunchAgent,
	installWindowsAutostart,
	MAC_LAUNCH_AGENT_LABEL,
	uninstallMacLaunchAgent,
	uninstallWindowsAutostart,
	WIN_TASK_NAME,
} from '../daemon/autostart.js'
import { NarwalDaemon } from '../daemon/daemon.js'
import {
	buildLaunchCommand,
	detectDshInstallation,
	probePluginHealth,
	stopDsh,
} from '../daemon/dsh-launcher.js'
import { createIpcClient } from '../daemon/ipc.js'
import {
	computeBackoffDelayMs,
	createLifecycleMachine,
	DAEMON_STATES,
	isCleanExit,
} from '../daemon/lifecycle.js'
import {
	readShutdownMarker,
	resolveDaemonPaths,
	writeShutdownMarker,
} from '../daemon/paths.js'
import { buildTrayModel, renderTrayStatusText } from '../daemon/tray-model.js'
import { buildTrayLaunchSpec, resolveTrayAssets } from '../daemon/tray.js'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const CLI_PATH = join(REPO_ROOT, 'daemon', 'cli.js')

function makeTempDir(t, prefix = 'narwal-daemon-test-') {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}

function makePaths(baseDir) {
	return resolveDaemonPaths({
		env: {
			NARWAL_PROFILE_HOME: baseDir,
			NARWAL_DAEMON_HOME: join(baseDir, 'narwal-server', 'daemon'),
		},
		home: baseDir,
	})
}

function mockExecFile(calls, handler = () => ({ stdout: '', stderr: '' })) {
	return (cmd, args, _opts, cb) => {
		calls.push({ cmd, args: [...args] })
		try {
			const res = handler(cmd, args)
			if (res instanceof Error) cb(res, '', res.message)
			else cb(null, res?.stdout ?? '', res?.stderr ?? '')
		} catch (error) {
			cb(error, '', String(error?.message ?? error))
		}
	}
}

/* ---------------- Lifecycle State Machine ---------------- */

test('lifecycle: clean user quit, clean marker, and exit code 0 never auto-restart', () => {
	const now = 1_000_000
	assert.equal(isCleanExit({ code: 1, userQuitRequested: true, now }).clean, true)
	assert.equal(isCleanExit({ code: 0, signal: null, now }).clean, true)
	assert.equal(isCleanExit({
		code: null,
		pid: 1234,
		cleanMarker: { kind: 'plugin-dispose', pid: 1234, atMs: now - 5_000 },
		now,
	}).clean, true)
	assert.equal(isCleanExit({
		code: null,
		pid: 1234,
		cleanMarker: { kind: 'dsh-quit', pid: 1234, atMs: now - 1_000 },
		now,
	}).clean, true)

	// Stale or mismatched marker must NOT suppress crash recovery.
	assert.equal(isCleanExit({
		code: 1,
		pid: 1234,
		cleanMarker: { kind: 'user-quit', pid: 9999, atMs: now - 1_000 },
		now,
	}).clean, false)
	assert.equal(isCleanExit({
		code: 1,
		pid: 1234,
		cleanMarker: { kind: 'user-quit', pid: 1234, atMs: now - 500_000 },
		now,
		markerTtlMs: 120_000,
	}).clean, false)
	assert.equal(isCleanExit({ code: null, signal: 'SIGSEGV', now }).clean, false)
})

test('lifecycle: bounded exponential backoff and crash-loop circuit breaker', () => {
	assert.equal(computeBackoffDelayMs(1, { baseDelayMs: 2000, maxDelayMs: 10000, backoffFactor: 2 }), 2000)
	assert.equal(computeBackoffDelayMs(2, { baseDelayMs: 2000, maxDelayMs: 10000, backoffFactor: 2 }), 4000)
	assert.equal(computeBackoffDelayMs(3, { baseDelayMs: 2000, maxDelayMs: 10000, backoffFactor: 2 }), 8000)
	assert.equal(computeBackoffDelayMs(4, { baseDelayMs: 2000, maxDelayMs: 10000, backoffFactor: 2 }), 10000)

	const machine = createLifecycleMachine({
		baseDelayMs: 1000,
		maxDelayMs: 5000,
		backoffFactor: 2,
		maxRestartsInWindow: 3,
		crashWindowMs: 60_000,
		stableRunMs: 30_000,
	})

	let now = 10_000
	assert.equal(machine.onBoot({ dshRunning: true, dshPid: 100, pluginHealthy: true, now }).action, 'monitor')

	const c1 = machine.onExit({ code: 1, pid: 100, now: (now += 1000) })
	assert.equal(c1.action, 'schedule-restart')
	assert.equal(c1.delayMs, 1000)
	assert.equal(machine.snapshot(now).state, DAEMON_STATES.CRASHED_BACKOFF)

	machine.markRestartLaunched(now + 1000)
	const c2 = machine.onExit({ signal: 'SIGSEGV', pid: 101, now: (now += 2000) })
	assert.equal(c2.action, 'schedule-restart')
	assert.equal(c2.delayMs, 2000)

	machine.markRestartLaunched(now + 2000)
	const c3 = machine.onExit({ code: 137, pid: 102, now: (now += 3000) })
	assert.equal(c3.action, 'open-circuit')
	assert.equal(machine.snapshot(now).state, DAEMON_STATES.CIRCUIT_OPEN)
	assert.equal(machine.snapshot(now).autoRestartEnabled, false)

	// Resetting breaker allows manual launch again.
	machine.resetCircuitBreaker(now + 1000)
	assert.equal(machine.snapshot(now + 1000).crashesInWindow, 0)
	assert.equal(machine.requestManualLaunch(now + 1000).action, 'launch-dsh')
})

test('lifecycle: stability reset clears prior crashes and boot honors clean marker', () => {
	const machine = createLifecycleMachine({
		baseDelayMs: 1000,
		maxRestartsInWindow: 3,
		stableRunMs: 10_000,
	})
	const t0 = 50_000
	const bootClean = machine.onBoot({
		dshRunning: false,
		cleanMarker: { kind: 'user-quit', pid: 42, atMs: t0 - 100 },
		launchOnBoot: true,
		now: t0,
	})
	assert.equal(bootClean.action, 'stay-stopped')
	assert.equal(machine.snapshot(t0).state, DAEMON_STATES.DSH_STOPPED_CLEAN)

	// Crash once, recover, stay healthy past stableRunMs => crash count resets.
	machine.requestManualLaunch(t0 + 1000)
	machine.onProbe({ dshRunning: true, dshPid: 200, pluginHealthy: true, now: t0 + 2000 })
	assert.equal(machine.onExit({ code: 1, pid: 200, now: t0 + 3000 }).action, 'schedule-restart')
	assert.equal(machine.snapshot(t0 + 3000).crashesInWindow, 1)
	machine.onProbe({ dshRunning: true, dshPid: 201, pluginHealthy: true, now: t0 + 5000 })
	machine.onProbe({ dshRunning: true, dshPid: 201, pluginHealthy: true, now: t0 + 16_000 })
	assert.equal(machine.snapshot(t0 + 16_000).crashesInWindow, 0)
})

/* ---------------- macOS LaunchAgent ---------------- */

test('autostart macOS: plist escapes XML, passes plutil -lint, and wraps launchctl cleanly', async t => {
	const home = makeTempDir(t, 'narwal-launchagent-')
	const daemonHome = join(home, 'Narwal & Friends', 'daemon')
	const plistXml = generateMacLaunchAgentPlist({
		nodePath: '/opt/homebrew/bin/node',
		cliPath: '/tmp/my & app/daemon/cli.js',
		daemonHome,
		label: MAC_LAUNCH_AGENT_LABEL,
	})

	assert.match(plistXml, /<key>RunAtLoad<\/key>\s*<true\/>/)
	assert.match(plistXml, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/)
	assert.match(plistXml, /my &amp; app/)
	assert.match(plistXml, /Narwal &amp; Friends/)

	const calls = []
	const execStub = mockExecFile(calls)
	const installed = await installMacLaunchAgent({
		home,
		uid: 501,
		runExecFile: execStub,
		plistOptions: {
			nodePath: process.execPath,
			cliPath: CLI_PATH,
			daemonHome,
		},
	})
	assert.equal(installed.ok, true)
	assert.ok(existsSync(installed.plistPath))
	assert.deepEqual(calls.map(c => [c.cmd, ...c.args]), [
		['launchctl', 'bootout', `gui/501/${MAC_LAUNCH_AGENT_LABEL}`],
		['launchctl', 'bootstrap', 'gui/501', installed.plistPath],
	])

	if (process.platform === 'darwin') {
		execFileSync('plutil', ['-lint', installed.plistPath], { stdio: 'pipe' })
	}

	const status = await getMacLaunchAgentStatus({ home, uid: 501, runExecFile: execStub })
	assert.equal(status.installed, true)
	assert.equal(status.loaded, true)

	const removed = await uninstallMacLaunchAgent({ home, uid: 501, runExecFile: execStub })
	assert.equal(removed.removed, true)
	assert.equal(existsSync(installed.plistPath), false)
})

/* ---------------- Windows Startup & Task Scheduler ---------------- */

test('autostart Windows: generates safe VBS, PowerShell, and schtasks argv arrays', async t => {
	const appData = makeTempDir(t, 'narwal-win-autostart-')
	const daemonHome = join(appData, "Narwal's Data", 'daemon')
	const cliPath = "C:\\Users\\Alice O'Brien\\narwal-dsh-remote\\daemon\\cli.js"

	const vbs = generateWindowsVbsLauncher({ nodePath: 'C:\\Program Files\\nodejs\\node.exe', cliPath, daemonHome })
	assert.match(vbs, /WshShell\.Run/)
	assert.match(vbs, /, 0, False/)
	assert.match(vbs, /NARWAL_DAEMON_HOME/)

	const ps1 = generateWindowsPowerShellScript({
		nodePath: 'C:\\Program Files\\nodejs\\node.exe',
		cliPath,
		daemonHome,
		logPath: join(daemonHome, 'daemon.log'),
	})
	assert.match(ps1, /Alice O''Brien/)
	assert.match(ps1, /Narwal''s Data/)
	assert.match(ps1, /-WindowStyle Hidden/)

	const createArgs = generateWindowsSchtasksArgs({
		action: 'create',
		taskName: WIN_TASK_NAME,
		launcherPath: 'C:\\Users\\Alice\\Startup\\NarwalDshDaemon.vbs',
	})
	assert.deepEqual(createArgs.slice(0, 8), ['/Create', '/F', '/TN', WIN_TASK_NAME, '/SC', 'ONLOGON', '/RL', 'LIMITED'])
	assert.match(createArgs[9], /^wscript\.exe \/\/B \/\/NoLogo "/)

	const calls = []
	const execStub = mockExecFile(calls)
	const installed = await installWindowsAutostart({
		appData,
		daemonHome,
		cliPath,
		runExecFile: execStub,
	})
	assert.equal(installed.ok, true)
	assert.ok(existsSync(installed.vbsPath))
	assert.ok(existsSync(installed.ps1Path))
	assert.equal(calls[0].cmd, 'schtasks.exe')

	const status = await getWindowsAutostartStatus({ appData, daemonHome, runExecFile: execStub })
	assert.equal(status.startupInstalled, true)
	assert.equal(status.taskInstalled, true)

	await uninstallWindowsAutostart({ appData, daemonHome, runExecFile: execStub })
	assert.equal(existsSync(installed.vbsPath), false)
	assert.equal(existsSync(installed.ps1Path), false)
})

/* ---------------- DSH Launcher & Health Probe ---------------- */

test('dsh-launcher: detects installs, builds commands, probes /stats, and writes marker before stop', async t => {
	const dir = makeTempDir(t, 'narwal-launcher-')
	const macInstall = detectDshInstallation({
		platform: 'darwin',
		home: dir,
		exists: p => p === '/Applications/DeepSeek Harness.app',
	})
	assert.equal(macInstall.found, true)
	assert.deepEqual(buildLaunchCommand({ platform: 'darwin', appPath: macInstall.appPath }), {
		command: 'open',
		args: ['-a', '/Applications/DeepSeek Harness.app'],
	})

	const winInstall = detectDshInstallation({
		platform: 'win32',
		home: dir,
		env: { LOCALAPPDATA: 'C:\\Local' },
		exists: p => p.includes('DeepSeek Harness.exe'),
	})
	assert.equal(winInstall.found, true)
	assert.equal(buildLaunchCommand({ platform: 'win32', appPath: winInstall.appPath }).command, winInstall.appPath)

	const server = createServer((req, res) => {
		if (req.url === '/stats') {
			res.writeHead(200, { 'content-type': 'application/json' })
			res.end(JSON.stringify({
				version: '0.6.11',
				port: 48317,
				deviceName: 'MacBook Pro',
				tokens: 2,
				encryptedPairing: true,
				devices: [{ sessionId: 'dev-1', label: 'iPhone' }],
				compat: { dshVersion: '0.3.0-rc.4' },
			}))
			return
		}
		res.writeHead(404).end()
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => server.close(resolve)))
	const port = server.address().port

	const health = await probePluginHealth({ port })
	assert.equal(health.healthy, true)
	assert.equal(health.version, '0.6.11')
	assert.equal(health.deviceName, 'MacBook Pro')
	assert.equal(health.deviceCount, 1)
	assert.equal(health.dshVersion, '0.3.0-rc.4')

	const markerFile = join(dir, 'shutdown-marker.json')
	let alive = true
	let markerWhenKilled = null
	const res = await stopDsh({
		platform: 'linux',
		pid: 4321,
		markerFile,
		isPidAlive: () => alive,
		killImpl: () => {
			markerWhenKilled = readShutdownMarker(markerFile)
			alive = false
		},
	})
	assert.equal(res.ok, true)
	assert.equal(markerWhenKilled?.kind, 'dsh-quit')
	assert.equal(markerWhenKilled?.pid, 4321)
})

/* ---------------- Tray Model & Bundled Assets ---------------- */

test('tray-model and bundled icon assets match contract', () => {
	const running = buildTrayModel({
		dshRunning: true,
		plugin: { healthy: true, version: '0.6.11', deviceCount: 2, deviceName: 'Studio' },
		lifecycle: { state: DAEMON_STATES.RUNNING, crashesInWindow: 0, maxRestartsInWindow: 5 },
	}, { locale: 'zh' })
	assert.equal(running.tone, 'online')
	assert.match(running.pluginText, /0\.6\.11/)
	assert.match(running.pluginText, /2/)
	assert.equal(running.items.find(i => i.id === 'start-dsh').enabled, false)
	assert.equal(running.items.find(i => i.id === 'stop-dsh').enabled, true)
	assert.match(renderTrayStatusText(running), /Studio/)

	const circuit = buildTrayModel({
		dshRunning: false,
		plugin: { healthy: false, deviceCount: 0 },
		lifecycle: { state: DAEMON_STATES.CIRCUIT_OPEN, crashesInWindow: 5, maxRestartsInWindow: 5 },
	}, { locale: 'en' })
	assert.equal(circuit.tone, 'error')
	assert.ok(circuit.items.find(i => i.id === 'reset-breaker'))
	assert.equal(circuit.items.find(i => i.id === 'restart-dsh').enabled, true)

	const assets = resolveTrayAssets()
	for (const key of ['png16', 'png32', 'png48', 'png64', 'png128', 'icns', 'ico', 'macHelperSource', 'winHelperScript']) {
		assert.ok(existsSync(assets[key]), `missing tray asset: ${key}`)
	}
	assert.deepEqual([...readFileSync(assets.png32).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])
	assert.equal(readFileSync(assets.icns).subarray(0, 4).toString('ascii'), 'icns')
	const ico = readFileSync(assets.ico)
	assert.equal(ico.readUInt16LE(2), 1)
	assert.ok(ico.readUInt16LE(4) >= 4)

	const winSpec = buildTrayLaunchSpec({
		platform: 'win32',
		ipcUrl: 'http://127.0.0.1:1234',
		ipcToken: 'secret',
		locale: 'en',
	})
	assert.equal(winSpec.command, 'powershell.exe')
	assert.equal(winSpec.env.NARWAL_TRAY_ICON, assets.ico)
})

/* ---------------- Full Daemon + Loopback IPC Integration ---------------- */

test('NarwalDaemon integrates IPC auth, crash auto-restart, hot-reload ignore, and clean stop', async t => {
	const dir = makeTempDir(t, 'narwal-daemon-int-')
	const paths = makePaths(dir)
	let clockMs = 1_000_000
	let dshRunning = false
	let dshPid = 500
	let pluginHealthy = false
	let launches = 0
	let stops = 0
	let quitCode = null

	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		bridgePort: 48317,
		pollIntervalMs: 60_000, // driven manually via tick()
		enableTray: false,
		clock: () => clockMs,
		lifecycleOptions: {
			baseDelayMs: 2000,
			maxDelayMs: 8000,
			maxRestartsInWindow: 3,
			crashWindowMs: 60_000,
		},
		launcher: {
			probeProcess: async () => ({ running: dshRunning, pid: dshRunning ? dshPid : null, source: 'mock' }),
			probeHealth: async () => ({
				healthy: pluginHealthy,
				version: '0.6.11',
				deviceCount: pluginHealthy ? 1 : 0,
				devices: [],
			}),
			launchDsh: () => {
				launches += 1
				dshRunning = true
				dshPid += 1
				pluginHealthy = true
				return { ok: true, pid: dshPid }
			},
			openDsh: () => ({ ok: true }),
			stopDsh: async ({ pid }) => {
				stops += 1
				writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'dsh-quit', pid, reason: 'mock-stop', now: clockMs })
				dshRunning = false
				pluginHealthy = false
				return { ok: true }
			},
			isPidAlive: pid => dshRunning && pid === dshPid,
		},
		onQuit: code => { quitCode = code },
	})
	t.after(() => daemon.stop({ writeMarker: false }))

	await daemon.start()
	assert.equal(launches, 1, 'boot should launch DSH on demand when not running')

	// Unauthenticated request rejected.
	const badClient = createIpcClient({ ipcUrl: daemon.ipc.url, ipcToken: 'wrong-token' })
	assert.equal((await badClient.getStatus()).ok, false)

	const client = createIpcClient({ stateFile: paths.stateFile })
	const bootStatus = await client.getStatus()
	assert.equal(bootStatus.ok, true)
	assert.equal(bootStatus.status.lifecycle.state, DAEMON_STATES.STARTING_DSH)
	assert.equal((await client.sendAction('bogus-action')).ok, false)

	// Plugin dispose while PID is STILL alive must be ignored (plugin hot-reload).
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: dshPid, now: clockMs })
	assert.equal(daemon.readEffectiveCleanMarker(dshPid), null)

	// Confirm running state on next monitor tick.
	await daemon.tick()
	const status1 = await client.getStatus()
	assert.equal(status1.status.dshRunning, true)
	assert.equal(status1.status.lifecycle.state, DAEMON_STATES.RUNNING)

	// Simulate unexpected crash (no marker) -> backoff -> auto-restart.
	const deadMarker = join(paths.daemonHome, 'shutdown-marker.json')
	rmSync(deadMarker, { force: true })
	dshRunning = false
	pluginHealthy = false
	const crashDecision = await daemon.tick()
	assert.equal(crashDecision.action, 'schedule-restart')
	assert.equal(crashDecision.delayMs, 2000)

	clockMs += 2500
	const restartDecision = await daemon.tick()
	assert.equal(restartDecision.action, 'restart-now')
	assert.equal(launches, 2)

	// Confirm running after auto-restart.
	await daemon.tick()
	assert.equal((await client.getStatus()).status.lifecycle.state, DAEMON_STATES.RUNNING)

	// Clean stop via IPC must NOT trigger crash recovery.
	const stopResp = await client.sendAction('stop-dsh')
	assert.equal(stopResp.ok, true)
	assert.equal(stops, 1)
	clockMs += 10_000
	await daemon.tick()
	assert.equal(launches, 2, 'clean stop must never auto-restart')
	assert.equal((await client.getStatus()).status.lifecycle.state, DAEMON_STATES.DSH_STOPPED_CLEAN)

	// Quit daemon cleanly via IPC.
	const quitResp = await client.sendAction('quit-daemon')
	assert.equal(quitResp.ok, true)
	await new Promise(resolve => setTimeout(resolve, 40))
	assert.equal(quitCode, 0)
	assert.equal(existsSync(paths.stateFile), false)
	assert.equal(readShutdownMarker(paths.shutdownMarkerFile)?.kind, 'daemon-stop')
})

/* ---------------- CLI Smoke Test ---------------- */

test('CLI smoke: help, dry-run install, and tray --print work cleanly', t => {
	const dir = makeTempDir(t, 'narwal-cli-smoke-')
	const env = { ...process.env, NARWAL_PROFILE_HOME: dir, NARWAL_DAEMON_HOME: join(dir, 'daemon') }
	const help = execFileSync(process.execPath, [CLI_PATH, 'help'], { env, encoding: 'utf8' })
	assert.match(help, /install/)
	assert.match(help, /launch-dsh/)
	assert.match(help, /tray/)

	const dry = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'install', '--dry-run', '--json'], { env, encoding: 'utf8' }))
	assert.equal(dry.ok, true)
	assert.equal(dry.dryRun, true)

	const tray = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'tray', '--json', '--locale', 'en'], { env, encoding: 'utf8' }))
	assert.equal(tray.locale, 'en')
	assert.ok(Array.isArray(tray.items))
	writeFileSync(join(dir, 'ok'), '1') // verify temp dir writable
})
