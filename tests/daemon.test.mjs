import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, statSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
	buildWindowsRegistryRunValue,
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
import {
	AUTOSTART_REFRESH_INTERVAL_MS,
	computeAdaptivePollIntervalMs,
	NarwalDaemon,
	PLUGIN_DISPOSE_DEAD_TTL_MS,
	POLL_INTERVAL_ACTIVE_MS,
	POLL_INTERVAL_IDLE_MS,
	POLL_INTERVAL_RUNNING_MS,
} from '../daemon/daemon.js'
import {
	buildLaunchCommand,
	clearPidVerifyCache,
	detectDshInstallation,
	launchDsh,
	PID_VERIFY_CACHE_TTL_MS,
	probeDshProcess,
	probePluginHealth,
	sanitizeGuiLaunchEnv,
	stopDsh,
} from '../daemon/dsh-launcher.js'
import { createIpcClient, ALLOWED_IPC_ACTIONS } from '../daemon/ipc.js'
import {
	computeBackoffDelayMs,
	createLifecycleMachine,
	DAEMON_STATES,
	isCleanExit,
} from '../daemon/lifecycle.js'
import {
	acquireSingletonLock,
	readShutdownMarker,
	releaseReapLock,
	releaseSingletonLock,
	resolveDaemonPaths,
	safeUnlinkDeadLock,
	writeShutdownMarker,
} from '../daemon/paths.js'
import { buildTrayModel, renderTrayStatusText } from '../daemon/tray-model.js'
import { buildTrayLaunchSpec, resolveTrayAssets, startTrayAdapter } from '../daemon/tray.js'
import { clearPluginDisposeMarker, Config as PluginConfig, resolveDaemonStartupPlan } from '../index.js'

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

	// Electron multi-process: plugin-dispose from Cordis worker whose ppid matches main DSH pid counts as clean.
	assert.equal(isCleanExit({
		code: null,
		pid: 12076,
		cleanMarker: { kind: 'plugin-dispose', pid: 30104, ppid: 12076, atMs: now - 2_000 },
		now,
	}).clean, true)
	assert.equal(isCleanExit({
		code: null,
		pid: 12076,
		cleanMarker: { kind: 'plugin-dispose', pid: 30104, ppid: 99999, atMs: now - 2_000 },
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
	assert.match(plistXml, /<key>ProcessType<\/key>\s*<string>Background<\/string>/)
	assert.match(plistXml, /<key>LowPriorityIO<\/key>\s*<true\/>/)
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

	// Native Registry HKCU\...\Run mode (primary on Windows when narwal-tray-win32.exe is bundled).
	const regCalls = []
	const fakeHelper = join(appData, 'bin', 'narwal-tray-win32.exe')
	const regExec = (cmd, args, opts, cb) => {
		regCalls.push({ cmd, args, windowsHide: opts?.windowsHide })
		if (args[0] === '--autostart-status') cb(null, JSON.stringify({ ok: true, installed: true }), '')
		else cb(null, JSON.stringify({ ok: true }), '')
	}
	const regInstalled = await installWindowsAutostart({
		appData,
		daemonHome,
		cliPath,
		winNativeHelper: fakeHelper,
		exists: p => p === fakeHelper,
		runExecFile: regExec,
	})
	assert.equal(regInstalled.ok, true)
	assert.equal(regInstalled.mode, 'registry')
	assert.equal(regCalls[0].cmd, fakeHelper)
	assert.equal(regCalls[0].args[0], '--autostart-set')
	assert.equal(regCalls[0].windowsHide, true)
	assert.match(regInstalled.runValue, /--launch-daemon/)
	const regStatus = await getWindowsAutostartStatus({
		appData,
		daemonHome,
		winNativeHelper: fakeHelper,
		exists: p => p === fakeHelper,
		runExecFile: regExec,
	})
	assert.equal(regStatus.registryInstalled, true)
	assert.equal(regStatus.installed, true)
	const regRemoved = await uninstallWindowsAutostart({
		appData,
		daemonHome,
		winNativeHelper: fakeHelper,
		exists: p => p === fakeHelper,
		runExecFile: regExec,
	})
	assert.equal(regRemoved.ok, true)
	assert.equal(regCalls.at(-1).args[0], '--autostart-remove')

	// Startup folder fallback mode (when winNativeHelper is absent: pure-fs, 0 subprocesses).
	const defaultCalls = []
	const defaultExecStub = mockExecFile(defaultCalls)
	const defaultInstalled = await installWindowsAutostart({
		appData,
		daemonHome,
		cliPath,
		mode: 'startup',
		runExecFile: defaultExecStub,
	})
	assert.equal(defaultInstalled.ok, true)
	assert.equal(defaultInstalled.mode, 'startup')
	assert.equal(defaultCalls.length, 0, 'startup install must spawn zero subprocesses')
	assert.ok(existsSync(defaultInstalled.vbsPath))

	const defaultStatus = await getWindowsAutostartStatus({ appData, daemonHome, mode: 'startup', runExecFile: defaultExecStub })
	assert.equal(defaultStatus.startupInstalled, true)
	assert.equal(defaultStatus.installed, true)
	assert.equal(defaultCalls.length, 0, 'startup status must spawn zero subprocesses')

	const defaultRemoved = await uninstallWindowsAutostart({ appData, daemonHome, mode: 'startup', runExecFile: defaultExecStub })
	assert.equal(defaultRemoved.ok, true)
	assert.equal(existsSync(defaultInstalled.vbsPath), false)
	assert.equal(defaultCalls.length, 0, 'startup uninstall must spawn zero subprocesses')

	const calls = []
	const execStub = mockExecFile(calls)
	const installed = await installWindowsAutostart({
		appData,
		daemonHome,
		cliPath,
		mode: 'task',
		runExecFile: execStub,
	})
	assert.equal(installed.ok, true)
	assert.equal(installed.mode, 'task')
	// Only one primary mechanism active when schtasks succeeds: no Startup VBS duplicate.
	assert.equal(existsSync(installed.vbsPath), false)
	assert.ok(existsSync(installed.ps1Path))
	assert.equal(calls[0].cmd, 'schtasks.exe')

	const status = await getWindowsAutostartStatus({ appData, daemonHome, mode: 'task', runExecFile: execStub })
	assert.equal(status.startupInstalled, false)
	assert.equal(status.taskInstalled, true)

	await uninstallWindowsAutostart({ appData, daemonHome, mode: 'task', runExecFile: execStub })
	assert.equal(existsSync(installed.vbsPath), false)
	assert.equal(existsSync(installed.ps1Path), false)

	// Non-"not found" schtasks /Delete failure when task still exists must return ok:false while still removing launchers.
	await installWindowsAutostart({ appData, daemonHome, cliPath, mode: 'task', runExecFile: execStub })
	writeFileSync(installed.vbsPath, "' fallback\r\n", 'utf8')
	assert.equal(existsSync(installed.ps1Path), true)
	assert.equal(existsSync(installed.vbsPath), true)
	const denyUninstall = await uninstallWindowsAutostart({
		appData,
		daemonHome,
		mode: 'task',
		runExecFile: (cmd, args, opts, cb) => {
			if (args[0] === '/Delete') cb(new Error('ERROR: Access is denied.'), '', '')
			else cb(null, 'Task exists', '')
		},
	})
	assert.equal(denyUninstall.ok, false)
	assert.match(denyUninstall.error, /Access is denied/i)
	assert.equal(denyUninstall.removedVbs, true)
	assert.equal(denyUninstall.removedPs1, true)
	assert.equal(existsSync(installed.vbsPath), false)
	assert.equal(existsSync(installed.ps1Path), false)

	// Garbled GBK "????" on /Delete when /Query confirms task does not exist must succeed cleanly.
	await installWindowsAutostart({ appData, daemonHome, cliPath, mode: 'task', runExecFile: execStub })
	const gbkMissingUninstall = await uninstallWindowsAutostart({
		appData,
		daemonHome,
		mode: 'task',
		runExecFile: (cmd, args, opts, cb) => {
			cb(new Error('????: ?????????????????'), '', '')
		},
	})
	assert.equal(gbkMissingUninstall.ok, true)
	assert.equal(existsSync(installed.ps1Path), false)

	// "Task not found" on /Delete is still treated as a clean idempotent uninstall.
	await installWindowsAutostart({ appData, daemonHome, cliPath, mode: 'task', runExecFile: execStub })
	const missingUninstall = await uninstallWindowsAutostart({
		appData,
		daemonHome,
		mode: 'task',
		runExecFile: mockExecFile([], () => new Error('ERROR: The system cannot find the file specified.')),
	})
	assert.equal(missingUninstall.ok, true)
	assert.equal(existsSync(installed.ps1Path), false)
})

test('autostart macOS: preserves ELECTRON_RUN_AS_NODE=1 when provided', () => {
	const plist = generateMacLaunchAgentPlist({
		nodePath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
		cliPath: '/tmp/daemon/cli.js',
		daemonHome: '/tmp/daemon',
		extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
	})
	assert.match(plist, /<key>ELECTRON_RUN_AS_NODE<\/key>\s*<string>1<\/string>/)
})

test('dsh-launcher: stopDsh without PID returns ok:false when quit command fails', async () => {
	const failedMac = await stopDsh({
		platform: 'darwin',
		pid: null,
		runExecFile: mockExecFile([], () => new Error('osascript failed')),
	})
	assert.equal(failedMac.ok, false)
	assert.match(failedMac.error, /osascript failed/)

	const failedWin = await stopDsh({
		platform: 'win32',
		pid: null,
		runExecFile: mockExecFile([], () => new Error('taskkill failed')),
	})
	assert.equal(failedWin.ok, false)
	assert.match(failedWin.error, /taskkill failed/)
})

test('dsh-launcher: missing executable, async spawn ENOENT, env sanitize, and self-PID exclusion', async t => {
	const dir = makeTempDir(t, 'narwal-launcher-guards-')
	const missingMac = await launchDsh({
		platform: 'darwin',
		appPath: '/Applications/DoesNotExist.app',
		exists: () => false,
	})
	assert.equal(missingMac.ok, false)
	assert.equal(missingMac.error, 'executable-not-found')

	const missingWin = await launchDsh({
		platform: 'win32',
		appPath: 'C:\\Missing\\DeepSeek Harness.exe',
		exists: () => false,
	})
	assert.equal(missingWin.ok, false)
	assert.equal(missingWin.error, 'executable-not-found')

	// GUI launch env must strip ELECTRON_RUN_AS_NODE so GUI DSH never runs as Node.
	const sanitized = sanitizeGuiLaunchEnv({ PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', FOO: 'bar' })
	assert.equal(Object.hasOwn(sanitized, 'ELECTRON_RUN_AS_NODE'), false)
	assert.equal(sanitized.FOO, 'bar')

	let seenEnv = null
	let captured = null
	const asyncErrRes = await launchDsh({
		platform: 'linux',
		appPath: '/usr/bin/fake-dsh',
		env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
		exists: () => true,
		onError: err => { captured = err },
		spawnImpl: (_cmd, _args, opts) => {
			seenEnv = opts.env
			const listeners = new Map()
			queueMicrotask(() => listeners.get('error')?.(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
			return {
				pid: undefined,
				once(ev, fn) { listeners.set(ev, fn) },
				removeListener(ev) { listeners.delete(ev) },
				unref() {},
			}
		},
	})
	assert.equal(Object.hasOwn(seenEnv, 'ELECTRON_RUN_AS_NODE'), false)
	assert.equal(asyncErrRes.ok, false)
	assert.equal(asyncErrRes.error, 'ENOENT')
	assert.equal(captured?.code, 'ENOENT')

	// Self-PID exclusion across status.json and pgrep (prevents Electron daemon matching itself).
	const statusFile = join(dir, 'status.json')
	writeFileSync(statusFile, JSON.stringify({ ok: true, pid: 5555 }))
	const ignoredSelf = await probeDshProcess({
		platform: 'darwin',
		statusFile,
		expectedPid: 5555,
		selfPid: 5555,
		isPidAlive: () => true,
		runExecFile: mockExecFile([], (cmd, args) => {
			if (cmd === 'pgrep') return { stdout: '5555\n6666\n' }
			if (cmd === 'ps' && args.includes('6666')) return { stdout: '/usr/bin/node /x/narwal-dsh-remote/daemon/daemon.js\n' }
			return { stdout: '' }
		}),
	})
	assert.equal(ignoredSelf.running, false)

	const foundRealDsh = await probeDshProcess({
		platform: 'darwin',
		statusFile,
		expectedPid: 5555,
		selfPid: 5555,
		isPidAlive: () => true,
		runExecFile: mockExecFile([], (cmd, args) => {
			if (cmd === 'pgrep') return { stdout: '5555\n7777\n' }
			if (cmd === 'ps' && args.includes('7777')) return { stdout: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness\n' }
			return { stdout: '' }
		}),
	})
	assert.equal(foundRealDsh.running, true)
	assert.equal(foundRealDsh.pid, 7777)

	// Windows tasklist must also exclude both selfPid and another Electron-hosted daemon PID.
	const winFound = await probeDshProcess({
		platform: 'win32',
		selfPid: 5555,
		isPidAlive: () => true,
		runExecFile: mockExecFile([], (cmd, args) => {
			if (cmd === 'tasklist') {
				return {
					stdout: [
						'"DeepSeek Harness.exe","5555","Console","1","100,000 K"',
						'"DeepSeek Harness.exe","6666","Console","1","90,000 K"',
						'"DeepSeek Harness.exe","8888","Console","1","250,000 K"',
					].join('\r\n'),
				}
			}
			if (cmd.endsWith('narwal-tray-win32.exe') && args.includes('--pid-cmdline')) {
				const pidIdx = args.indexOf('--pid')
				const pid = pidIdx >= 0 ? args[pidIdx + 1] : ''
				if (pid === '6666') {
					return { stdout: JSON.stringify({ ok: true, commandLine: '"C:\\DSH\\DeepSeek Harness.exe" "C:\\pkg\\narwal-dsh-remote\\daemon\\cli.js" start --foreground' }) + '\r\n' }
				}
				if (pid === '8888') {
					return { stdout: JSON.stringify({ ok: true, commandLine: '"C:\\DSH\\DeepSeek Harness.exe"' }) + '\r\n' }
				}
			}
			return { stdout: '' }
		}),
	})
	assert.equal(winFound.running, true)
	assert.equal(winFound.pid, 8888)

	// Reused Electron-daemon PID in expectedPid AND status.json must be ignored.
	writeFileSync(statusFile, JSON.stringify({ ok: true, pid: 6667 }))
	const ignoredReused = await probeDshProcess({
		platform: 'darwin',
		statusFile,
		expectedPid: 6666,
		selfPid: 5555,
		isPidAlive: () => true,
		runExecFile: mockExecFile([], (cmd, args) => {
			if (cmd === 'ps' && (args.includes('6666') || args.includes('6667'))) {
				return { stdout: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness /pkg/narwal-dsh-remote/daemon/cli.js start\n' }
			}
			if (cmd === 'pgrep') return { stdout: '' }
			return { stdout: '' }
		}),
	})
	assert.equal(ignoredReused.running, false)
})

test('tray: macOS prefers bundled universal binary and falls back to swiftc when missing', async t => {
	const dir = makeTempDir(t, 'narwal-tray-noswift-')
	const assets = resolveTrayAssets()
	assert.ok(existsSync(assets.macBundledBinary), 'bundled macOS universal tray binary must exist')
	if (process.platform !== 'win32') {
		assert.equal(statSync(assets.macBundledBinary).mode & 0o111, 0o111, 'bundled tray binary must be executable')
	}

	if (process.platform === 'darwin') {
		const lipoInfo = execFileSync('lipo', ['-info', assets.macBundledBinary], { encoding: 'utf8' }).trim()
		assert.match(lipoInfo, /\barm64\b/)
		assert.match(lipoInfo, /\bx86_64\b/)
	}

	let spawnCmd = null
	let spawnStdio = null
	let swiftcCalled = false
	const bundledWarnings = []
	const bundledHandle = await startTrayAdapter({
		platform: 'darwin',
		binDir: dir,
		ipcUrl: 'http://127.0.0.1:49999',
		ipcToken: 'tok',
		runExecFile: mockExecFile([], () => { swiftcCalled = true; return { stdout: '', stderr: '' } }),
		logger: { info() {}, warn: m => bundledWarnings.push(m), error() {} },
		spawnImpl: (cmd, _args, opts) => {
			spawnCmd = cmd
			spawnStdio = opts?.stdio
			const stderrListeners = new Map()
			const stderr = {
				setEncoding() {},
				on(ev, fn) { stderrListeners.set(ev, fn) },
			}
			queueMicrotask(() => {
				stderrListeners.get('data')?.('narwal-tray: action toggle-autostart failed: denied\n')
				const burst = Array.from({ length: 200 }, (_, i) => `burst-line-${i}: ${'x'.repeat(60)}`).join('\n') + '\n'
				stderrListeners.get('data')?.(burst)
				stderrListeners.get('end')?.()
			})
			return { pid: 12345, stderr, on() {}, kill() {} }
		},
	})
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(bundledHandle.active, true)
	assert.equal(spawnCmd, assets.macBundledBinary)
	assert.deepEqual(spawnStdio, ['ignore', 'ignore', 'pipe'])
	assert.equal(swiftcCalled, false, 'bundled universal binary must avoid invoking swiftc')
	assert.ok(bundledWarnings.some(w => /action toggle-autostart failed: denied/.test(w)))
	assert.equal(
		bundledWarnings.filter(w => /burst-line-\d+:/.test(w)).length,
		200,
		'all 200 complete stderr lines in a burst must be logged before capping partial tail',
	)
	await bundledHandle.stop()

	const warnings = []
	const handle = await startTrayAdapter({
		platform: 'darwin',
		binDir: dir,
		macBundledBinaryPath: join(dir, 'missing-bundled-binary'),
		ipcUrl: 'http://127.0.0.1:49999',
		ipcToken: 'tok',
		runExecFile: mockExecFile([], () => new Error('swiftc: command not found')),
		logger: { info() {}, warn: m => warnings.push(m), error() {} },
	})
	assert.equal(handle.active, false)
	assert.equal(handle.reason, 'swiftc-failed')
	assert.ok(warnings.some(w => /xcode-select --install/.test(w)))

	// Async spawn failure on bundled binary must fall back to swiftc compilation.
	let swiftcFallbackUsed = false
	const asyncFallback = await startTrayAdapter({
		platform: 'darwin',
		binDir: dir,
		ipcUrl: 'http://127.0.0.1:49999',
		ipcToken: 'tok',
		isExecutable: () => true,
		runExecFile: mockExecFile([], (cmd) => {
			if (cmd === 'swiftc') {
				swiftcFallbackUsed = true
				return { stdout: '', stderr: '' }
			}
			return { stdout: '', stderr: '' }
		}),
		spawnImpl: (cmd) => {
			const listeners = new Map()
			const isBundled = cmd === assets.macBundledBinary
			queueMicrotask(() => {
				if (isBundled) listeners.get('error')?.(Object.assign(new Error('bad cpu type'), { code: 'ENOEXEC' }))
				else listeners.get('spawn')?.()
			})
			return {
				pid: isBundled ? undefined : 23456,
				once(ev, fn) { listeners.set(ev, fn) },
				on(ev, fn) { listeners.set(ev, fn) },
				removeListener(ev) { listeners.delete(ev) },
				kill() {},
			}
		},
	})
	assert.equal(swiftcFallbackUsed, true, 'bundled async spawn error must trigger swiftc fallback')
	assert.equal(asyncFallback.active, true)
	assert.equal(asyncFallback.pid, 23456)
	await asyncFallback.stop()

	// Non-executable bundled binary must skip spawn and fall back directly to swiftc.
	let nonExecBundledSpawned = false
	let nonExecFallback = false
	const nonExecHandle = await startTrayAdapter({
		platform: 'darwin',
		binDir: dir,
		ipcUrl: 'http://127.0.0.1:49999',
		ipcToken: 'tok',
		isExecutable: () => false,
		runExecFile: mockExecFile([], () => new Error('swiftc: command not found')),
		spawnImpl: (cmd) => {
			if (cmd === assets.macBundledBinary) nonExecBundledSpawned = true
			return { pid: 1, on() {}, kill() {} }
		},
		logger: { info() {}, warn() { nonExecFallback = true }, error() {} },
	})
	assert.equal(nonExecBundledSpawned, false)
	assert.equal(nonExecFallback, true)
	assert.equal(nonExecHandle.active, false)
	assert.equal(nonExecHandle.reason, 'swiftc-failed')
})

test('paths: singleton lock blocks live duplicate daemon and reclaims stale lock', t => {
	const dir = makeTempDir(t, 'narwal-lock-')
	const lockFile = join(dir, 'daemon.lock')
	const first = acquireSingletonLock(lockFile, { pid: 1001, isPidAlive: p => p === 1001 })
	assert.equal(first.ok, true)

	const dup = acquireSingletonLock(lockFile, { pid: 1002, isPidAlive: p => p === 1001 })
	assert.equal(dup.ok, false)
	assert.equal(dup.error, 'daemon-already-running')
	assert.equal(dup.existingPid, 1001)

	// Dead PID lock is reclaimed automatically.
	const reclaimed = acquireSingletonLock(lockFile, { pid: 1002, isPidAlive: () => false })
	assert.equal(reclaimed.ok, true)

	releaseSingletonLock(lockFile, { pid: 1002 })
	assert.equal(existsSync(lockFile), false)

	// Fresh empty/unwritten lock file must NOT be treated as stale during race window.
	writeFileSync(lockFile, '', 'utf8')
	const raceBlocked = acquireSingletonLock(lockFile, { pid: 2001, corruptGraceMs: 5_000 })
	assert.equal(raceBlocked.ok, false)
	assert.equal(raceBlocked.pending, true)

	// Once past corruptGraceMs, empty lock file is reclaimed cleanly.
	const raceReclaimed = acquireSingletonLock(lockFile, { pid: 2001, now: Date.now() + 10_000, corruptGraceMs: 5_000 })
	assert.equal(raceReclaimed.ok, true)
	releaseSingletonLock(lockFile, { pid: 2001 })

	// Contending reaper must NOT evict daemon.lock while another active .reap lock exists.
	writeFileSync(lockFile, JSON.stringify({ pid: 999999 }), 'utf8')
	writeFileSync(`${lockFile}.reap`, '888888\n', 'utf8')
	const yielded = acquireSingletonLock(lockFile, {
		pid: 3001,
		isPidAlive: () => false,
		corruptGraceMs: 5_000,
	})
	assert.equal(yielded.ok, false)
	assert.equal(yielded.pending, true)
	assert.equal(existsSync(lockFile), true, 'contender must not unlink lock without holding .reap')

	// Once .reap itself is stale, a contender safely reclaims both .reap and dead daemon.lock.
	const recovered = acquireSingletonLock(lockFile, {
		pid: 3001,
		now: Date.now() + 10_000,
		isPidAlive: () => false,
		corruptGraceMs: 5_000,
	})
	assert.equal(recovered.ok, true)
	assert.equal(existsSync(`${lockFile}.reap`), false)

	// Paused reaper with stale token must NOT unlink another winner's lock or .reap.
	const currentRaw = readFileSync(lockFile, 'utf8')
	const currentStat = statSync(lockFile)
	writeFileSync(`${lockFile}.reap`, JSON.stringify({ pid: 4001, token: 'new-token' }), 'utf8')
	assert.equal(
		safeUnlinkDeadLock(lockFile, `${lockFile}.reap`, 'stale-token', {
			expectedRaw: currentRaw,
			expectedIno: currentStat.ino,
			expectedDev: currentStat.dev,
		}),
		false,
	)
	assert.equal(releaseReapLock(`${lockFile}.reap`, 'stale-token'), false)
	assert.equal(existsSync(lockFile), true)
	assert.equal(existsSync(`${lockFile}.reap`), true)

	// Content mismatch even with valid token must also refuse to unlink.
	assert.equal(
		safeUnlinkDeadLock(lockFile, `${lockFile}.reap`, 'new-token', {
			expectedRaw: '{"pid":999}',
			expectedIno: currentStat.ino,
			expectedDev: currentStat.dev,
		}),
		false,
	)
	assert.equal(existsSync(lockFile), true)
	assert.equal(releaseReapLock(`${lockFile}.reap`, 'new-token'), true)
	assert.equal(existsSync(`${lockFile}.reap`), false)
	releaseSingletonLock(lockFile, { pid: 3001 })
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
		plugin: {
			healthy: true,
			version: '0.6.11',
			deviceCount: 2,
			deviceName: 'Studio',
			pairedDevices: [
				{ id: 'p1', label: 'iPhone 16 Pro', connected: true, connectionMode: 'lan', connectedAt: 1000 },
				{ id: 'p2', label: 'iPad Air', connected: true, connectionMode: 'relay', connectedAt: 2000 },
				{ id: 'p3', label: 'Old Phone', connected: false, connectionMode: 'offline', connectedAt: null },
			],
		},
		lifecycle: { state: DAEMON_STATES.RUNNING, crashesInWindow: 0, maxRestartsInWindow: 5 },
	}, { locale: 'zh' })
	assert.equal(running.tone, 'online')
	assert.equal(running.items.find(i => i.id === 'device-p1').connectionMode, 'lan')
	assert.equal(running.items.find(i => i.id === 'device-p2').connectionMode, 'relay')
	assert.equal(running.items.find(i => i.id === 'device-p3').connectionMode, 'offline')
	for (const removed of ['start-dsh', 'open-dsh', 'restart-dsh', 'stop-dsh', 'reset-breaker']) {
		assert.equal(running.items.find(i => i.id === removed), undefined, `${removed} must not appear in tray menu`)
	}
	const quitZh = running.items.find(i => i.id === 'quit-daemon')
	assert.ok(quitZh)
	assert.equal(quitZh.kind, 'action')
	assert.equal(quitZh.action, 'quit-daemon')
	assert.equal(quitZh.label, '退出')
	assert.equal(quitZh.enabled, true)
	assert.equal(running.items.filter(i => i.kind === 'switch').length, 3)
	const toggleZhOff = running.items.find(i => i.id === 'toggle-autostart')
	assert.ok(toggleZhOff)
	assert.equal(toggleZhOff.kind, 'switch')
	assert.equal(toggleZhOff.label, '开机自启')
	assert.equal(toggleZhOff.action, 'toggle-autostart')
	assert.equal(toggleZhOff.checked, false)
	assert.equal(toggleZhOff.enabled, true)
	const sleepZhOn = running.items.find(i => i.id === 'toggle-prevent-sleep')
	assert.ok(sleepZhOn)
	assert.equal(sleepZhOn.kind, 'switch')
	assert.equal(sleepZhOn.label, '插电时防止休眠')
	assert.equal(sleepZhOn.action, 'toggle-prevent-sleep')
	assert.equal(sleepZhOn.checked, true)
	assert.equal(sleepZhOn.enabled, true)
	const wakeZhOn = running.items.find(i => i.id === 'toggle-wake-reconnect')
	assert.ok(wakeZhOn)
	assert.equal(wakeZhOn.kind, 'switch')
	assert.equal(wakeZhOn.label, '睡眠唤醒')
	assert.equal(wakeZhOn.action, 'toggle-wake-reconnect')
	assert.equal(wakeZhOn.checked, true)
	assert.equal(wakeZhOn.enabled, true)
	assert.match(renderTrayStatusText(running), /iPhone 16 Pro/)

	const circuit = buildTrayModel({
		dshRunning: false,
		autostartEnabled: true,
		plugin: { healthy: false, deviceCount: 0 },
		lifecycle: { state: DAEMON_STATES.CIRCUIT_OPEN, crashesInWindow: 5, maxRestartsInWindow: 5 },
	}, { locale: 'en' })
	assert.equal(circuit.tone, 'error')
	assert.ok(circuit.items.find(i => i.id === 'no-devices'))
	assert.equal(circuit.items.find(i => i.id === 'reset-breaker'), undefined)
	assert.equal(circuit.items.find(i => i.id === 'restart-dsh'), undefined)
	const toggleEnOn = circuit.items.find(i => i.id === 'toggle-autostart')
	assert.ok(toggleEnOn)
	assert.equal(toggleEnOn.kind, 'switch')
	assert.equal(toggleEnOn.label, 'Launch at Login')
	assert.equal(toggleEnOn.checked, true)
	assert.equal(toggleEnOn.enabled, true)

	const stopping = buildTrayModel({
		dshRunning: false,
		autostartEnabled: true,
		plugin: { healthy: false, deviceCount: 0 },
		lifecycle: { state: DAEMON_STATES.STOPPING, crashesInWindow: 0, maxRestartsInWindow: 5 },
	}, { locale: 'en' })
	assert.equal(stopping.items.find(i => i.id === 'toggle-autostart').enabled, false)

	const assets = resolveTrayAssets()
	for (const key of ['png16', 'png32', 'png48', 'png64', 'png128', 'icns', 'ico', 'svgTemplate', 'macBundledBinary', 'macHelperSource', 'winHelperScript']) {
		assert.ok(existsSync(assets[key]), `missing tray asset: ${key}`)
	}
	const svg = readFileSync(assets.svgTemplate, 'utf8')
	assert.match(svg, /viewBox="0 0 32 32"/)
	assert.match(svg, /fill-rule="evenodd"/)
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
	assert.equal(winSpec.command, assets.winBundledBinary)
	assert.deepEqual(winSpec.args, [])
	assert.equal(winSpec.env.NARWAL_TRAY_ICON, assets.ico)

	const winFallbackSpec = buildTrayLaunchSpec({
		platform: 'win32',
		ipcUrl: 'http://127.0.0.1:1234',
		ipcToken: 'secret',
		locale: 'en',
		exists: () => false,
	})
	assert.equal(winFallbackSpec.command, 'powershell.exe')
	assert.equal(winFallbackSpec.env.NARWAL_TRAY_ICON, assets.ico)
})

test('index.js: daemonAutoStart defaults OFF and still starts daemon unless skipped', () => {
	const schemaDefault = PluginConfig.dict.daemonAutoStart.meta.default
	assert.equal(schemaDefault, false)
	assert.equal(ALLOWED_IPC_ACTIONS.has('toggle-autostart'), true)

	assert.deepEqual(resolveDaemonStartupPlan({}, false, {}), {
		skipped: false,
		registerAutostart: false,
		startDaemon: true,
	})
	assert.deepEqual(resolveDaemonStartupPlan({ daemonAutoStart: false }, false, {}), {
		skipped: false,
		registerAutostart: false,
		startDaemon: true,
	})
	assert.deepEqual(resolveDaemonStartupPlan({ daemonAutoStart: true }, false, {}), {
		skipped: false,
		registerAutostart: true,
		startDaemon: true,
	})
	assert.deepEqual(resolveDaemonStartupPlan({ daemonAutoStart: { get: () => true } }, false, {}), {
		skipped: false,
		registerAutostart: true,
		startDaemon: true,
	})
	for (const [label, dev, env] of [
		['CI=true', false, { CI: 'true' }],
		['NODE_ENV=test', false, { NODE_ENV: 'test' }],
		['development=true', true, {}],
		['NARWAL_DISABLE_DAEMON_AUTOSTART=1', false, { NARWAL_DISABLE_DAEMON_AUTOSTART: '1' }],
	]) {
		assert.deepEqual(resolveDaemonStartupPlan({ daemonAutoStart: true }, dev, env), {
			skipped: true,
			registerAutostart: false,
			startDaemon: false,
		}, `expected skip for ${label}`)
	}
})

test('NarwalDaemon: toggle-autostart IPC uses load:false/unload:false on macOS, preserves Electron env, and updates checked state', async t => {
	const dir = makeTempDir(t, 'narwal-toggle-autostart-')
	const paths = makePaths(dir)
	let installed = false
	const calls = []
	const prevElectronFlag = process.env.ELECTRON_RUN_AS_NODE
	process.env.ELECTRON_RUN_AS_NODE = '1'
	t.after(() => {
		if (prevElectronFlag === undefined) delete process.env.ELECTRON_RUN_AS_NODE
		else process.env.ELECTRON_RUN_AS_NODE = prevElectronFlag
	})

	let failNextInstall = false
	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		pollIntervalMs: 60_000,
		enableTray: false,
		enableStandby: false,
		launchOnBoot: false,
		autostart: {
			getStatus: async () => ({ platform: 'darwin', installed, loaded: false }),
			install: async (opts) => {
				calls.push({ op: 'install', opts })
				if (failNextInstall) return { ok: false, error: 'permission-denied' }
				installed = true
				return { ok: true, platform: 'darwin', loaded: false }
			},
			uninstall: async (opts) => {
				calls.push({ op: 'uninstall', opts })
				installed = false
				return { ok: true, platform: 'darwin', unloaded: false }
			},
		},
		launcher: {
			probeProcess: async () => ({ running: true, pid: 1234, source: 'mock' }),
			probeHealth: async () => ({ healthy: true, version: '0.6.11', deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true, pid: 1234 }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => true,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()

	const client = createIpcClient({ stateFile: paths.stateFile })
	const initial = await client.getStatus()
	assert.equal(initial.status.autostartEnabled, false)
	assert.equal(initial.status.tray.items.find(i => i.id === 'toggle-autostart').checked, false)

	// Install failure leaves state unchanged and returns ok:false.
	failNextInstall = true
	const failedResp = await client.sendAction('toggle-autostart')
	assert.equal(failedResp.ok, false)
	assert.equal(failedResp.error, 'permission-denied')
	assert.equal((await client.getStatus()).status.autostartEnabled, false)

	// Enable autostart: must pass load:false and preserve ELECTRON_RUN_AS_NODE=1.
	failNextInstall = false
	const enableResp = await client.sendAction('toggle-autostart')
	assert.equal(enableResp.ok, true)
	assert.equal(enableResp.result.autostartEnabled, true)
	assert.equal(calls.at(-1).op, 'install')
	assert.equal(calls.at(-1).opts.load, false)
	assert.equal(calls.at(-1).opts.extraEnv?.ELECTRON_RUN_AS_NODE, '1')
	const enabledStatus = await client.getStatus()
	assert.equal(enabledStatus.status.autostartEnabled, true)
	assert.equal(enabledStatus.status.tray.items.find(i => i.id === 'toggle-autostart').checked, true)

	// Disable autostart: must pass unload:false so current daemon stays alive.
	const disableResp = await client.sendAction('toggle-autostart')
	assert.equal(disableResp.ok, true)
	assert.equal(disableResp.result.autostartEnabled, false)
	assert.equal(calls.at(-1).op, 'uninstall')
	assert.equal(calls.at(-1).opts.unload, false)
	const disabledStatus = await client.getStatus()
	assert.equal(disabledStatus.status.autostartEnabled, false)
	assert.equal(disabledStatus.status.tray.items.find(i => i.id === 'toggle-autostart').checked, false)
})

test('resource-hygiene: daemon modules import zero heavy dependencies', () => {
	const daemonDir = join(REPO_ROOT, 'daemon')
	const forbidden = ['ws', 'zod', 'chrome-devtools-mcp', '@modelcontextprotocol', '@deepseek-ai', 'narwal_noise']
	const files = readdirSync(daemonDir).filter(name => name.endsWith('.js'))
	assert.ok(files.length > 0)
	for (const file of files) {
		const source = readFileSync(join(daemonDir, file), 'utf8')
		for (const dep of forbidden) {
			assert.equal(
				source.includes(`'${dep}`) || source.includes(`"${dep}`),
				false,
				`daemon/${file} must not import heavy dependency ${dep}`,
			)
		}
	}
})

test('resource-hygiene: PID-verification cache eliminates repeated ps/powershell spawns and invalidates on exit', async () => {
	clearPidVerifyCache()
	let alive = true
	const macCalls = []
	const macExec = mockExecFile(macCalls, () => ({ stdout: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness\n' }))
	const t0 = 1_000_000

	const p1 = await probeDshProcess({
		platform: 'darwin',
		expectedPid: 9100,
		selfPid: 1,
		isPidAlive: () => alive,
		runExecFile: macExec,
		now: t0,
	})
	const p2 = await probeDshProcess({
		platform: 'darwin',
		expectedPid: 9100,
		selfPid: 1,
		isPidAlive: () => alive,
		runExecFile: macExec,
		now: t0 + 15_000,
	})
	assert.equal(p1.running, true)
	assert.equal(p2.running, true)
	assert.equal(macCalls.filter(c => c.cmd === 'ps').length, 1, 'steady tick must reuse PID verification cache')

	// TTL expiry re-verifies once.
	await probeDshProcess({
		platform: 'darwin',
		expectedPid: 9100,
		selfPid: 1,
		isPidAlive: () => alive,
		runExecFile: macExec,
		now: t0 + PID_VERIFY_CACHE_TTL_MS + 1,
	})
	assert.equal(macCalls.filter(c => c.cmd === 'ps').length, 2, 'expired cache entry must re-verify')

	// PID dying invalidates cache entry immediately.
	alive = false
	const dead = await probeDshProcess({
		platform: 'darwin',
		expectedPid: 9100,
		selfPid: 1,
		isPidAlive: () => alive,
		runExecFile: macExec,
		now: t0 + PID_VERIFY_CACHE_TTL_MS + 5_000,
	})
	assert.equal(dead.running, false)
	alive = true
	await probeDshProcess({
		platform: 'darwin',
		expectedPid: 9100,
		selfPid: 1,
		isPidAlive: () => alive,
		runExecFile: macExec,
		now: t0 + PID_VERIFY_CACHE_TTL_MS + 6_000,
	})
	assert.equal(macCalls.filter(c => c.cmd === 'ps').length, 3, 'reused PID after death must re-verify')

	// Windows native helper check is also cached across steady ticks.
	const winCalls = []
	const winExec = mockExecFile(winCalls, () => ({ stdout: JSON.stringify({ ok: true, commandLine: '"C:\\DSH\\DeepSeek Harness.exe"' }) + '\r\n' }))
	await probeDshProcess({
		platform: 'win32',
		expectedPid: 9200,
		selfPid: 1,
		isPidAlive: () => true,
		runExecFile: winExec,
		now: t0,
	})
	await probeDshProcess({
		platform: 'win32',
		expectedPid: 9200,
		selfPid: 1,
		isPidAlive: () => true,
		runExecFile: winExec,
		now: t0 + 30_000,
	})
	assert.equal(winCalls.filter(c => c.cmd.endsWith('narwal-tray-win32.exe')).length, 1, 'Windows steady tick must reuse PID verification cache')
	clearPidVerifyCache()
})

test('resource-hygiene: adaptive poll intervals and throttled autostart status refresh', async t => {
	assert.equal(computeAdaptivePollIntervalMs({ state: DAEMON_STATES.STARTING_DSH }), POLL_INTERVAL_ACTIVE_MS)
	assert.equal(computeAdaptivePollIntervalMs({ state: DAEMON_STATES.CRASHED_BACKOFF }), POLL_INTERVAL_ACTIVE_MS)
	assert.equal(computeAdaptivePollIntervalMs({ state: DAEMON_STATES.RUNNING, dshRunning: true, pluginHealthy: true }), POLL_INTERVAL_RUNNING_MS)
	assert.equal(computeAdaptivePollIntervalMs({ state: DAEMON_STATES.DSH_STOPPED_CLEAN, dshRunning: false }), POLL_INTERVAL_IDLE_MS)
	assert.equal(computeAdaptivePollIntervalMs({ state: DAEMON_STATES.CIRCUIT_OPEN, dshRunning: false }), POLL_INTERVAL_IDLE_MS)
	assert.equal(POLL_INTERVAL_ACTIVE_MS, 3_000)
	assert.equal(POLL_INTERVAL_RUNNING_MS, 15_000)
	assert.equal(POLL_INTERVAL_IDLE_MS, 30_000)

	const dir = makeTempDir(t, 'narwal-adaptive-poll-')
	const paths = makePaths(dir)
	let clockMs = 1_000_000
	let autostartChecks = 0
	let dshRunning = true
	let pluginHealthy = true
	const daemon = new NarwalDaemon({
		paths,
		platform: 'win32',
		enableTray: false,
		launchOnBoot: false,
		clock: () => clockMs,
		autostart: {
			getStatus: async () => { autostartChecks += 1; return { platform: 'win32', installed: false } },
			install: async () => ({ ok: true, platform: 'win32' }),
			uninstall: async () => ({ ok: true, platform: 'win32' }),
		},
		launcher: {
			probeProcess: async () => ({ running: dshRunning, pid: dshRunning ? 3333 : null, source: 'mock' }),
			probeHealth: async () => ({ healthy: pluginHealthy, version: '0.6.11', deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true, pid: 3333 }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => dshRunning,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))

	await daemon.start()
	assert.equal(autostartChecks, 1, 'start() queries autostart status once')
	assert.equal(daemon.nextPollDelayMs(), POLL_INTERVAL_RUNNING_MS)

	// Steady ticks within 5 min must NOT re-query autostart (zero schtasks spawns).
	clockMs += 15_000
	await daemon.tick()
	clockMs += 15_000
	await daemon.tick()
	assert.equal(autostartChecks, 1, 'steady ticks within 5 min must skip autostart status subprocess')

	// After 5 min, autostart status refreshes once.
	clockMs += AUTOSTART_REFRESH_INTERVAL_MS
	await daemon.tick()
	assert.equal(autostartChecks, 2, 'autostart status refreshes after 5 min TTL')

	// Clean stop transitions adaptive polling to 30s deep idle.
	const client = createIpcClient({ stateFile: paths.stateFile })
	await client.sendAction('stop-dsh')
	dshRunning = false
	pluginHealthy = false
	await daemon.tick()
	assert.equal(daemon.nextPollDelayMs(), POLL_INTERVAL_IDLE_MS)
	assert.equal(daemon.pollIntervalMs, POLL_INTERVAL_IDLE_MS)

	// Manual start-dsh from 30s idle must immediately reschedule adaptive poll back to 3s.
	const startResp = await client.sendAction('start-dsh')
	assert.equal(startResp.ok, true)
	assert.equal(daemon.pollIntervalMs, POLL_INTERVAL_ACTIVE_MS)

	// Explicit pollIntervalMs overrides adaptive mode.
	const fixedDaemon = new NarwalDaemon({ paths: makePaths(makeTempDir(t, 'narwal-fixed-poll-')), pollIntervalMs: 42_000 })
	assert.equal(fixedDaemon.nextPollDelayMs(), 42_000)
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
		enableStandby: false,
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

	// Fresh plugin-dispose marker (< 10s) while PID is still alive MUST be preserved
	// on disk during teardown grace window, while still returning null for now.
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: dshPid, now: clockMs })
	assert.equal(daemon.readEffectiveCleanMarker(dshPid), null)
	assert.equal(existsSync(paths.shutdownMarkerFile), true, 'fresh teardown marker must be preserved during grace window')

	// Once past the 10s grace window with PID STILL alive, it is a hot-reload:
	// readEffectiveCleanMarker() and tick() must delete the stale marker so a
	// subsequent real crash within marker TTL is never masked!
	clockMs += 11_000
	assert.equal(daemon.readEffectiveCleanMarker(dshPid), null)
	assert.equal(existsSync(paths.shutdownMarkerFile), false, 'aged hot-reload marker must be deleted')

	// Confirm running state on next monitor tick. Also write another aged plugin-dispose
	// marker while DSH stays alive to verify tick() itself consumes it.
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: dshPid, now: clockMs - 11_000 })
	await daemon.tick()
	const status1 = await client.getStatus()
	assert.equal(status1.status.dshRunning, true)
	assert.equal(status1.status.lifecycle.state, DAEMON_STATES.RUNNING)
	assert.equal(existsSync(paths.shutdownMarkerFile), false, 'tick() must consume aged live hot-reload marker')

	// Simulate unexpected crash WITHOUT manually deleting marker -> backoff -> auto-restart.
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

	// Second daemon instance cannot start while singleton lock is held.
	const secondDaemon = new NarwalDaemon({ paths, enableTray: false, pollIntervalMs: 60_000 })
	await assert.rejects(() => secondDaemon.start(), err => err?.code === 'daemon-already-running')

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
	assert.equal(existsSync(paths.lockFile), false)
	assert.equal(readShutdownMarker(paths.shutdownMarkerFile)?.kind, 'daemon-stop')
})

test('NarwalDaemon: expired plugin-dispose marker does not mask crash occurring between polls', async t => {
	const dir = makeTempDir(t, 'narwal-expired-dispose-')
	const paths = makePaths(dir)
	let clockMs = 1_000_000
	let dshRunning = true
	const dshPid = 888
	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		pollIntervalMs: 60_000,
		enableTray: false,
		enableStandby: false,
		clock: () => clockMs,
		lifecycleOptions: { baseDelayMs: 2000, maxRestartsInWindow: 3 },
		launcher: {
			probeProcess: async () => ({ running: dshRunning, pid: dshRunning ? dshPid : null, source: 'mock' }),
			probeHealth: async () => ({ healthy: dshRunning, version: '0.6.11', deviceCount: 0, devices: [] }),
			launchDsh: async () => ({ ok: true, pid: 889 }),
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: pid => dshRunning && pid === dshPid,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()

	// Cmd+Q right after a 15s steady poll: disposed at t=1s, observed dead at t=15s (age 14s) => clean quit!
	clockMs += 1_000
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: dshPid, now: clockMs })
	clockMs += 14_000
	dshRunning = false
	const cleanQuitDecision = await daemon.tick()
	assert.equal(cleanQuitDecision.action, 'stay-stopped', 'Cmd+Q observed on the next 15s poll must stay stopped')

	// clearPluginDisposeMarker() must preserve user-quit / daemon-stop and only remove plugin-dispose.
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'user-quit', pid: dshPid, now: clockMs })
	assert.equal(clearPluginDisposeMarker(paths.daemonHome), false)
	assert.equal(existsSync(paths.shutdownMarkerFile), true)
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'daemon-stop', pid: dshPid, now: clockMs })
	assert.equal(clearPluginDisposeMarker(paths.daemonHome), false)
	assert.equal(existsSync(paths.shutdownMarkerFile), true)

	// Hot-reload completes cleanly -> index.js clears its own plugin-dispose marker -> crash at t=11s recovers!
	dshRunning = true
	await daemon.tick()
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: dshPid, now: clockMs })
	assert.equal(clearPluginDisposeMarker(paths.daemonHome), true)
	assert.equal(existsSync(paths.shutdownMarkerFile), false)
	clockMs += 11_000
	dshRunning = false
	const postReloadCrash = await daemon.tick()
	assert.equal(postReloadCrash.action, 'schedule-restart', 'post-reload crash at t=11s must recover immediately')

	// Even without clearPluginDisposeMarker(), expiring past PLUGIN_DISPOSE_DEAD_TTL_MS still recovers.
	dshRunning = true
	await daemon.tick()
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: dshPid, now: clockMs })
	clockMs += PLUGIN_DISPOSE_DEAD_TTL_MS + 1_000
	dshRunning = false
	const decision = await daemon.tick()
	assert.equal(decision.action, 'schedule-restart', 'expired plugin-dispose marker must not suppress crash recovery')
	assert.equal(existsSync(paths.shutdownMarkerFile), false)
})

test('NarwalDaemon: stop-dsh and restart-dsh stay honest when stop times out', async t => {
	const dir = makeTempDir(t, 'narwal-stop-timeout-')
	const paths = makePaths(dir)
	let launches = 0
	const daemon = new NarwalDaemon({
		paths,
		platform: 'darwin',
		pollIntervalMs: 60_000,
		enableTray: false,
		enableStandby: false,
		launcher: {
			probeProcess: async () => ({ running: true, pid: 777, source: 'mock' }),
			probeHealth: async () => ({ healthy: true, version: '0.6.11', deviceCount: 0, devices: [] }),
			launchDsh: () => { launches += 1; return { ok: true, pid: 778 } },
			openDsh: () => ({ ok: true }),
			stopDsh: async () => ({ ok: false, waited: true, clean: false, error: 'stop-timeout' }),
			isPidAlive: pid => pid === 777,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))
	await daemon.start()

	const client = createIpcClient({ stateFile: paths.stateFile })
	const stopResp = await client.sendAction('stop-dsh')
	assert.equal(stopResp.ok, false)
	assert.equal(stopResp.error, 'stop-timeout')
	const afterStop = await client.getStatus()
	assert.equal(afterStop.status.dshRunning, true)
	assert.equal(afterStop.status.lifecycle.state, DAEMON_STATES.RUNNING)
	assert.equal(afterStop.status.lifecycle.userQuitRequested, false)

	const restartResp = await client.sendAction('restart-dsh')
	assert.equal(restartResp.ok, false)
	assert.equal(restartResp.error, 'stop-timeout')
	assert.equal(launches, 0, 'restart-dsh must not spawn a duplicate DSH when stop times out')
})

/* ---------------- CLI Smoke Test ---------------- */

test('CLI smoke: help, dry-run install, and tray --print work cleanly', t => {
	const dir = makeTempDir(t, 'narwal-cli-smoke-')
	const env = { ...process.env, NARWAL_PROFILE_HOME: dir, NARWAL_DAEMON_HOME: join(dir, 'daemon') }
	const help = execFileSync(process.execPath, [CLI_PATH, 'help'], { env, encoding: 'utf8' })
	assert.match(help, /install/)
	assert.match(help, /launch-dsh/)
	assert.match(help, /tray/)

	if (process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux') {
		const dry = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'install', '--dry-run', '--json'], { env, encoding: 'utf8' }))
		assert.equal(dry.ok, true)
		assert.equal(dry.dryRun, true)
	} else {
		let stdout = ''
		try {
			execFileSync(process.execPath, [CLI_PATH, 'install', '--dry-run', '--json'], { env, encoding: 'utf8' })
			assert.fail('expected non-zero exit on unsupported platform')
		} catch (error) {
			stdout = String(error?.stdout ?? '')
		}
		const dry = JSON.parse(stdout)
		assert.equal(dry.ok, false)
		assert.equal(dry.error, 'unsupported-platform')
	}

	const tray = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'tray', '--json', '--locale', 'en'], { env, encoding: 'utf8' }))
	assert.equal(tray.locale, 'en')
	assert.ok(Array.isArray(tray.items))

	// launch-dsh with missing executable must print ok:false and exit non-zero.
	let launchOut = ''
	let exitStatus = 0
	try {
		execFileSync(process.execPath, [CLI_PATH, 'launch-dsh', '--json'], {
			env: { ...env, DSH_APP_PATH: join(dir, 'nonexistent-dsh.app') },
			encoding: 'utf8',
		})
	} catch (error) {
		exitStatus = error?.status ?? 1
		launchOut = String(error?.stdout ?? '')
	}
	assert.equal(exitStatus, 1)
	const launchJson = JSON.parse(launchOut)
	assert.equal(launchJson.ok, false)
	assert.equal(launchJson.error, 'executable-not-found')

	// On macOS, missing `open` binary in PATH causes async ENOENT -> must exit 1 with ok:false.
	if (process.platform === 'darwin' && existsSync('/Applications/DeepSeek Harness.app')) {
		let enoentOut = ''
		let enoentStatus = 0
		try {
			execFileSync(process.execPath, [CLI_PATH, 'launch-dsh', '--json'], {
				env: { ...env, PATH: dir },
				encoding: 'utf8',
			})
		} catch (error) {
			enoentStatus = error?.status ?? 1
			enoentOut = String(error?.stdout ?? '')
		}
		assert.equal(enoentStatus, 1)
		const enoentJson = JSON.parse(enoentOut)
		assert.equal(enoentJson.ok, false)
		assert.equal(enoentJson.error, 'ENOENT')
	}
	writeFileSync(join(dir, 'ok'), '1') // verify temp dir writable
})

test('windows child processes always pass windowsHide:true to prevent terminal flashes', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-winhide-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const execOpts = []
	const fakeExec = (cmd, args, opts, cb) => {
		execOpts.push({ cmd, args, windowsHide: opts?.windowsHide })
		cb(null, 'OK', '')
	}

	await installWindowsAutostart({
		appData: dir,
		daemonHome: join(dir, 'daemon'),
		mode: 'task',
		nodePath: 'C:\\Program Files\\nodejs\\node.exe',
		cliPath: 'C:\\plugin\\daemon\\cli.js',
		runExecFile: fakeExec,
	})
	await getWindowsAutostartStatus({
		appData: dir,
		daemonHome: join(dir, 'daemon'),
		mode: 'task',
		runExecFile: fakeExec,
	})
	await uninstallWindowsAutostart({
		appData: dir,
		daemonHome: join(dir, 'daemon'),
		mode: 'task',
		runExecFile: fakeExec,
	})
	const schtasksCalls = execOpts.filter(c => /schtasks/i.test(c.cmd))
	assert.ok(schtasksCalls.length >= 3, 'expected win32 autostart task mode to invoke schtasks.exe')
	for (const call of schtasksCalls) {
		assert.equal(call.windowsHide, true, `${call.cmd} ${call.args.join(' ')} must set windowsHide:true`)
	}

	const probeOpts = []
	await probeDshProcess({
		platform: 'win32',
		statusFile: join(dir, 'missing-status.json'),
		expectedPid: 99999,
		isPidAlive: () => true,
		runExecFile: (cmd, args, opts, cb) => {
			probeOpts.push({ cmd, windowsHide: opts?.windowsHide })
			cb(null, JSON.stringify({ ok: true, commandLine: 'C:\\DeepSeekHarness\\DeepSeek Harness.exe' }), '')
		},
	})
	assert.ok(probeOpts.length >= 1, 'expected win32 probeDshProcess to call helper/powershell')
	for (const call of probeOpts) {
		assert.equal(call.windowsHide, true, `${call.cmd} must set windowsHide:true`)
	}
})

test('bridge-panel /daemon enforces localWebPanel, supports GET/start/stop, and returns 400/503 cleanly', async () => {
	const { handlePanelRequest } = await import('../bridge-panel.js')
	const { Readable } = await import('node:stream')
	let running = false
	let failStart = false
	const calls = []
	const bridge = {
		stopping: false,
		config: { port: 48317 },
		log: { warn() {} },
		daemonControl: {
			getStatus: async () => { calls.push('status'); return running ? { ok: true, running: true, pid: 12345 } : { ok: true, running: false } },
			start: async () => {
				calls.push('start')
				if (failStart) return { ok: false, error: 'daemon-start-failed', running: false }
				running = true
				return { ok: true, running: true, pid: 12345, started: true }
			},
			stop: async () => {
				calls.push('stop')
				running = false
				return { ok: true, running: false, stopped: true }
			},
		},
	}

	const invoke = ({ method = 'GET', body, origin = 'dsh-app://app', host = '127.0.0.1:48317', remoteAddress = '127.0.0.1' } = {}) => {
		const raw = body === undefined ? '' : JSON.stringify(body)
		const req = Readable.from(raw ? [Buffer.from(raw)] : [])
		req.method = method
		req.url = '/daemon'
		req.socket = { remoteAddress }
		req.headers = { host, origin, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }
		let statusCode = 0
		const headers = {}
		const chunks = []
		let resolveDone
		const done = new Promise(resolve => { resolveDone = resolve })
		const res = {
			headersSent: false,
			destroyed: false,
			writableEnded: false,
			writeHead(code, h = {}) { statusCode = code; Object.assign(headers, h); this.headersSent = true; return this },
			end(chunk) {
				if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
				this.writableEnded = true
				const text = Buffer.concat(chunks).toString('utf8')
				resolveDone({ statusCode, headers, json: text ? JSON.parse(text) : null })
			},
		}
		void handlePanelRequest(bridge, req, res)
		return done
	}

	// Untrusted origin rejected on both GET and POST
	assert.equal((await invoke({ method: 'GET', origin: 'https://evil.example' })).statusCode, 403)
	assert.equal((await invoke({ method: 'POST', body: { action: 'start' }, origin: 'https://evil.example' })).statusCode, 403)

	// GET stopped -> POST start -> GET running -> POST stop
	const g0 = await invoke()
	assert.equal(g0.statusCode, 200)
	assert.deepEqual(g0.json, { ok: true, running: false })

	const bad = await invoke({ method: 'POST', body: { action: 'explode' } })
	assert.equal(bad.statusCode, 400)
	assert.equal(bad.json.error, 'invalid-action')

	const s1 = await invoke({ method: 'POST', body: { action: 'start' } })
	assert.equal(s1.statusCode, 200)
	assert.equal(s1.json.running, true)
	assert.equal(s1.json.pid, 12345)

	const g1 = await invoke()
	assert.equal(g1.statusCode, 200)
	assert.equal(g1.json.running, true)

	const s2 = await invoke({ method: 'POST', body: { action: 'stop' } })
	assert.equal(s2.statusCode, 200)
	assert.equal(s2.json.running, false)
	assert.equal(s2.json.stopped, true)

	// Start failure returns 503 with ok:false
	failStart = true
	const sFail = await invoke({ method: 'POST', body: { action: 'start' } })
	assert.equal(sFail.statusCode, 503)
	assert.equal(sFail.json.ok, false)
	assert.equal(sFail.json.error, 'daemon-start-failed')
	assert.deepEqual(calls, ['status', 'start', 'status', 'stop', 'start'])
})

test('NarwalDaemon: Electron multi-process plugin-dispose marker suppresses auto-restart on clean quit', async t => {
	const dir = makeTempDir(t, 'narwal-electron-quit-')
	const paths = makePaths(dir)
	let clockMs = 2_000_000
	let dshRunning = true
	let launches = 0
	const mainPid = 12076
	const workerPid = 30104

	mkdirSync(paths.pluginStatusDir, { recursive: true })
	writeFileSync(paths.pluginStatusFile, JSON.stringify({ ok: true, version: '0.6.28', pid: workerPid }), 'utf8')

	const daemon = new NarwalDaemon({
		paths,
		enableTray: false,
		enableStandby: false,
		enableSleepGuard: false,
		enableWakeWatchdog: false,
		enableAutoUpdateCheck: false,
		launchOnBoot: false,
		pollIntervalMs: 60_000,
		clock: () => clockMs,
		launcher: {
			probeProcess: async () => ({ running: dshRunning, pid: dshRunning ? mainPid : null, source: 'fake' }),
			probeHealth: async () => ({ healthy: dshRunning, reachable: dshRunning, port: 48317, deviceCount: 0, devices: [] }),
			launchDsh: async () => { launches += 1; dshRunning = true; return { ok: true, pid: mainPid } },
			openDsh: async () => ({ ok: true }),
			stopDsh: async () => ({ ok: true }),
			isPidAlive: () => false,
		},
	})
	t.after(() => daemon.stop({ writeMarker: false }))

	await daemon.start()
	assert.equal(daemon.lifecycle.snapshot(clockMs).state, DAEMON_STATES.RUNNING)

	// Simulate user closing Electron DSH: main PID 12076 exits and Cordis child worker PID 30104 writes plugin-dispose.
	dshRunning = false
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: workerPid, ppid: 99999, now: clockMs })
	const decisionByStatus = await daemon.tick()
	assert.equal(decisionByStatus.action, 'stay-stopped', 'must honor plugin-dispose matching status.json worker pid')
	assert.equal(daemon.lifecycle.snapshot(clockMs).state, DAEMON_STATES.DSH_STOPPED_CLEAN)
	assert.equal(launches, 0, 'must NOT auto-restart DSH after clean Electron quit')

	// Unrelated stale worker marker (neither ppid nor status.json pid matches) must NOT suppress crash recovery.
	dshRunning = true
	await daemon.tick()
	dshRunning = false
	clockMs += 1_000
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'plugin-dispose', pid: 44444, ppid: 55555, now: clockMs })
	const decisionCrash = await daemon.tick()
	assert.equal(decisionCrash.action, 'schedule-restart', 'unrelated stale marker must still allow crash recovery')
})

test('dsh-launcher: win32 probeDshProcess prefers Electron main PID over status.json host and helper subprocesses', async t => {
	const dir = makeTempDir(t, 'narwal-win-probe-')
	const statusFile = join(dir, 'status.json')
	writeFileSync(statusFile, JSON.stringify({ ok: true, pid: 8068 }))
	const cmdlines = {
		'11476': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe" C:\\pkg\\narwal-dsh-remote\\daemon\\cli.js start --foreground',
		'8068': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe" --expose-internals D:\\DeepSeekHarness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js',
		'33140': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe" --type=gpu-process',
		'2152': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe" --type=renderer',
		'16636': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe"',
	}
	const probed = await probeDshProcess({
		platform: 'win32',
		statusFile,
		expectedPid: 8068,
		selfPid: 11476,
		isPidAlive: () => true,
		pidVerifyCache: new Map(),
		runExecFile: mockExecFile([], (cmd, args) => {
			if (cmd === 'tasklist') {
				return {
					stdout: [
						'"DeepSeek Harness.exe","11476","Console","1","80,000 K"',
						'"DeepSeek Harness.exe","33140","Console","1","90,000 K"',
						'"DeepSeek Harness.exe","8068","Console","1","120,000 K"',
						'"DeepSeek Harness.exe","2152","Console","1","110,000 K"',
						'"DeepSeek Harness.exe","16636","Console","1","250,000 K"',
					].join('\r\n'),
				}
			}
			if (cmd.endsWith('narwal-tray-win32.exe') && args.includes('--pid-cmdline')) {
				const pid = args[args.indexOf('--pid') + 1]
				return { stdout: JSON.stringify({ ok: true, commandLine: cmdlines[pid] || '' }) + '\r\n' }
			}
			return { stdout: '' }
		}),
	})
	assert.equal(probed.running, true)
	assert.equal(probed.pid, 16636, 'must resolve Electron main process rather than dsh-desktop-host or helper subprocess')
	assert.equal(probed.source, 'tasklist')
})

test('dsh-launcher: win32 stopDsh closes Electron main PID, waits for host subprocess, force-stops lingerers, and never kills daemon', async () => {
	const alive = new Set([11476, 16636, 8068, 2152])
	const stopCalls = []
	const cmdlines = {
		'11476': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe" C:\\pkg\\narwal-dsh-remote\\daemon\\cli.js start --foreground',
		'8068': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe" --expose-internals D:\\DeepSeekHarness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js',
		'2152': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe" --type=renderer',
		'16636': '"D:\\DeepSeekHarness\\DeepSeek Harness.exe"',
	}
	const res = await stopDsh({
		platform: 'win32',
		pid: 8068,
		selfPid: 11476,
		timeoutMs: 300,
		exists: () => true,
		isPidAlive: p => alive.has(p),
		runExecFile: mockExecFile([], (cmd, args) => {
			if (cmd === 'tasklist') {
				return {
					stdout: [
						'"DeepSeek Harness.exe","11476","Console","1","80,000 K"',
						'"DeepSeek Harness.exe","8068","Console","1","120,000 K"',
						'"DeepSeek Harness.exe","2152","Console","1","110,000 K"',
						'"DeepSeek Harness.exe","16636","Console","1","250,000 K"',
					].join('\r\n'),
				}
			}
			if (cmd.endsWith('narwal-tray-win32.exe') && args.includes('--pid-cmdline')) {
				const pid = args[args.indexOf('--pid') + 1]
				return { stdout: JSON.stringify({ ok: true, commandLine: cmdlines[pid] || '' }) + '\r\n' }
			}
			if (cmd.endsWith('narwal-tray-win32.exe') && args.includes('--stop-process')) {
				stopCalls.push(args.slice())
				assert.equal(args.includes('--name'), false, 'must never use --name on win32 when PIDs are known')
				const pid = Number(args[args.indexOf('--pid') + 1])
				assert.notEqual(pid, 11476, 'must never kill daemon PID')
				const force = args.includes('--force')
				if (pid === 16636) {
					alive.delete(16636)
					alive.delete(2152)
				}
				if (force && pid === 8068) {
					alive.delete(8068)
				}
				return { stdout: JSON.stringify({ ok: true, count: 1 }) + '\r\n' }
			}
			return { stdout: '' }
		}),
	})
	assert.equal(res.ok, true)
	assert.equal(res.forcedKill, true)
	assert.equal(alive.has(11476), true, 'daemon must remain alive')
	assert.equal(alive.has(16636), false)
	assert.equal(alive.has(8068), false)
	assert.equal(alive.has(2152), false)
	assert.ok(stopCalls.some(a => a.includes('--pid') && a.includes('16636') && !a.includes('--force')), 'must gracefully close Electron main PID first')
	assert.ok(stopCalls.some(a => a.includes('--pid') && a.includes('8068') && a.includes('--force')), 'must force-stop lingering non-daemon subprocess')
})
