import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DAEMON_DIR = fileURLToPath(new URL('./', import.meta.url))

export const DEFAULT_PREVENT_SLEEP_ON_AC = true
export const SLEEP_GUARD_MODES = Object.freeze({
	OFF: 'off',
	AC_ONLY: 'ac-only',
})
export const SLEEP_GUARD_RESTART_DELAY_MS = 5_000
export const SLEEP_GUARD_MAX_RESTARTS = 5
export const LINUX_AC_POLL_INTERVAL_MS = 15_000

const LINUX_AC_SUPPLY_TYPES = new Set(['Mains', 'USB_PD', 'USB_PD_DRP'])

export function isLinuxOnAcPower({
	powerSupplyDir = '/sys/class/power_supply',
	readdir = readdirSync,
	readFile = readFileSync,
} = {}) {
	let entries
	try {
		entries = readdir(powerSupplyDir)
	} catch {
		// Desktop, container, or VM without /sys/class/power_supply: treat as AC power.
		return true
	}
	let batteryCount = 0
	let mainsOnline = false
	for (const entry of entries) {
		const dir = join(powerSupplyDir, String(entry))
		let type = ''
		try {
			type = String(readFile(join(dir, 'type'), 'utf8')).trim()
		} catch {
			continue
		}
		if (type === 'Battery') {
			batteryCount += 1
		} else if (LINUX_AC_SUPPLY_TYPES.has(type)) {
			try {
				if (String(readFile(join(dir, 'online'), 'utf8')).trim() === '1') {
					mainsOnline = true
				}
			} catch { /* ignore unreadable online flag */ }
		}
	}
	return mainsOnline || batteryCount === 0
}

export function resolveWindowsSleepGuardScript(baseDir = DAEMON_DIR) {
	return join(baseDir, 'sleep-guard-windows.ps1')
}

export function resolveWindowsNativeBinary(baseDir = DAEMON_DIR) {
	return join(baseDir, 'bin', 'narwal-tray-win32.exe')
}

export function buildSleepGuardCommand({
	platform = process.platform,
	parentPid = process.pid,
	exists = existsSync,
	winBundledBinary = resolveWindowsNativeBinary(),
	winHelperScript = resolveWindowsSleepGuardScript(),
} = {}) {
	const safePid = Number.isInteger(parentPid) && parentPid > 0 ? parentPid : process.pid
	if (platform === 'darwin') {
		const bin = '/usr/bin/caffeinate'
		if (!exists(bin)) return null
		// `-s` prevents system sleep on AC power only; display sleep and screen lock work normally.
		// `-w <pid>` releases the assertion automatically if the daemon exits unexpectedly.
		return {
			command: bin,
			args: ['-s', '-w', String(safePid)],
			mode: SLEEP_GUARD_MODES.AC_ONLY,
		}
	}
	if (platform === 'win32') {
		if (winBundledBinary && exists(winBundledBinary)) {
			return {
				command: winBundledBinary,
				args: ['--sleep-guard', '--parent-pid', String(safePid)],
				mode: SLEEP_GUARD_MODES.AC_ONLY,
			}
		}
		if (!winHelperScript || !exists(winHelperScript)) return null
		return {
			command: 'powershell.exe',
			args: [
				'-NoProfile',
				'-NonInteractive',
				'-WindowStyle',
				'Hidden',
				'-ExecutionPolicy',
				'Bypass',
				'-File',
				winHelperScript,
				'-ParentPid',
				String(safePid),
			],
			mode: SLEEP_GUARD_MODES.AC_ONLY,
		}
	}
	if (platform === 'linux') {
		const bin = ['/usr/bin/systemd-inhibit', '/bin/systemd-inhibit'].find(candidate => exists(candidate))
		if (!bin) return null
		// Prefer stdin-EOF-bound `cat` so even SIGKILL on the daemon closes the pipe
		// and releases the sleep inhibitor immediately without leaving an orphan.
		const catBin = ['/usr/bin/cat', '/bin/cat'].find(candidate => exists(candidate))
		return {
			command: bin,
			args: [
				'--what=sleep',
				'--who=Narwal',
				'--why=Keep DeepSeek Harness reachable',
				'--mode=block',
				...(catBin ? [catBin] : ['/bin/sleep', 'infinity']),
			],
			mode: SLEEP_GUARD_MODES.AC_ONLY,
			bindStdinEof: Boolean(catBin),
		}
	}
	return null
}

/**
 * OS-native AC-power sleep guard helper.
 * Keeps the system awake when plugged into power while still allowing display sleep and lock screen.
 * Imports zero third-party packages.
 */
export function createSleepGuard({
	enabled = DEFAULT_PREVENT_SLEEP_ON_AC,
	platform = process.platform,
	parentPid = process.pid,
	spawnImpl = spawn,
	exists = existsSync,
	winHelperScript = resolveWindowsSleepGuardScript(),
	logger = null,
	restartDelayMs = SLEEP_GUARD_RESTART_DELAY_MS,
	maxRestarts = SLEEP_GUARD_MAX_RESTARTS,
	acPowerCheck = null,
	acPollIntervalMs = LINUX_AC_POLL_INTERVAL_MS,
} = {}) {
	let isEnabled = Boolean(enabled)
	let stopped = false
	let child = null
	let active = false
	let reason = isEnabled ? 'not-started' : 'disabled'
	let pid = null
	let restartCount = 0
	let restartTimer = null
	let acPollTimer = null
	let loggedUnsupported = false
	const checkAcPower = typeof acPowerCheck === 'function'
		? acPowerCheck
		: (platform === 'linux' ? () => isLinuxOnAcPower() : () => true)

	const clearRestartTimer = () => {
		if (restartTimer) {
			clearTimeout(restartTimer)
			restartTimer = null
		}
	}

	const clearAcPollTimer = () => {
		if (acPollTimer) {
			clearInterval(acPollTimer)
			acPollTimer = null
		}
	}

	const terminateChild = (proc) => {
		if (!proc) return
		try {
			proc.stdin?.end?.()
		} catch { /* ignore */ }
		try {
			if (platform === 'win32') proc.kill()
			else proc.kill('SIGTERM')
		} catch { /* already gone */ }
	}

	const stopChild = () => {
		clearRestartTimer()
		const current = child
		child = null
		active = false
		pid = null
		terminateChild(current)
	}

	const snapshot = () => ({
		enabled: isEnabled,
		active,
		mode: isEnabled ? SLEEP_GUARD_MODES.AC_ONLY : SLEEP_GUARD_MODES.OFF,
		reason,
		pid,
	})

	const syncAcPower = () => {
		if (stopped || !isEnabled || platform !== 'linux') return snapshot()
		const onAc = Boolean(checkAcPower())
		if (!onAc) {
			if (active || child || restartTimer) {
				logger?.info('sleep guard paused: system running on battery power')
			}
			stopChild()
			restartCount = 0
			reason = 'on-battery'
			return snapshot()
		}
		if (!active && !child && !restartTimer) {
			if (restartCount < maxRestarts && (reason === 'on-battery' || reason === 'not-started')) {
				return start()
			}
		}
		return snapshot()
	}

	const ensureAcPollTimer = () => {
		if (platform !== 'linux' || stopped || !isEnabled || acPollTimer) return
		acPollTimer = setInterval(() => {
			syncAcPower()
		}, Math.max(100, Number(acPollIntervalMs) || LINUX_AC_POLL_INTERVAL_MS))
		acPollTimer.unref?.()
	}

	const scheduleRestart = () => {
		if (stopped || !isEnabled || restartTimer) return
		if (platform === 'linux' && !checkAcPower()) {
			reason = 'on-battery'
			return
		}
		if (restartCount >= maxRestarts) {
			reason = 'exited'
			logger?.warn(`sleep guard reached max restarts (${maxRestarts}); giving up until next wake/toggle`)
			return
		}
		restartCount += 1
		reason = 'restarting'
		restartTimer = setTimeout(() => {
			restartTimer = null
			if (stopped || !isEnabled) return
			start()
		}, Math.max(50, Number(restartDelayMs) || SLEEP_GUARD_RESTART_DELAY_MS))
		restartTimer.unref?.()
	}

	const start = () => {
		if (stopped) return snapshot()
		if (!isEnabled) {
			clearAcPollTimer()
			stopChild()
			reason = 'disabled'
			return snapshot()
		}
		ensureAcPollTimer()
		if (platform === 'linux' && !checkAcPower()) {
			stopChild()
			reason = 'on-battery'
			return snapshot()
		}
		if (active && child) return snapshot()

		const spec = buildSleepGuardCommand({ platform, parentPid, exists, winHelperScript })
		if (!spec) {
			active = false
			pid = null
			reason = 'unsupported-platform'
			if (!loggedUnsupported) {
				loggedUnsupported = true
				logger?.info(`sleep guard unavailable on platform ${platform}; continuing without sleep assertion`)
			}
			return snapshot()
		}

		clearRestartTimer()
		let currentChild
		try {
			currentChild = spawnImpl(spec.command, spec.args, {
				stdio: spec.bindStdinEof ? ['pipe', 'ignore', 'ignore'] : 'ignore',
				windowsHide: true,
			})
		} catch (error) {
			active = false
			pid = null
			reason = 'spawn-failed'
			logger?.warn(`sleep guard failed to spawn (${spec.command}): ${error?.code ?? error?.message ?? error}`)
			scheduleRestart()
			return snapshot()
		}

		child = currentChild
		active = true
		reason = 'running'
		pid = typeof currentChild?.pid === 'number' ? currentChild.pid : null
		logger?.info(`sleep guard started (mode=${spec.mode}, cmd=${spec.command}, pid=${pid ?? 'unknown'})`)

		const handleUnexpectedExit = (detail) => {
			if (child !== currentChild) return
			child = null
			active = false
			pid = null
			if (stopped || !isEnabled) return
			logger?.warn(`sleep guard exited unexpectedly (${detail}); restarting`)
			scheduleRestart()
		}

		currentChild?.on?.('error', error => {
			handleUnexpectedExit(`error=${error?.code ?? error?.message ?? error}`)
		})
		currentChild?.on?.('exit', (code, signal) => {
			handleUnexpectedExit(`code=${code ?? 'null'}, signal=${signal ?? 'null'}`)
		})
		return snapshot()
	}

	const setEnabled = (nextEnabled) => {
		isEnabled = Boolean(nextEnabled)
		restartCount = 0
		if (isEnabled) {
			return start()
		}
		clearAcPollTimer()
		stopChild()
		reason = 'disabled'
		logger?.info('sleep guard disabled by user')
		return snapshot()
	}

	const refresh = () => {
		restartCount = 0
		if (isEnabled && !stopped) {
			if (platform === 'linux') {
				if (!active && !child && !restartTimer && reason === 'exited') {
					reason = 'not-started'
				}
				return syncAcPower()
			}
			if (!active) return start()
		}
		return snapshot()
	}

	const stop = () => {
		if (stopped) return snapshot()
		stopped = true
		clearAcPollTimer()
		stopChild()
		reason = 'stopped'
		return snapshot()
	}

	return {
		start,
		setEnabled,
		refresh,
		stop,
		snapshot,
	}
}
