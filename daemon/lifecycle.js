import { CLEAN_SHUTDOWN_KINDS } from './paths.js'

/**
 * Pure daemon lifecycle state machine for monitoring DSH.
 *
 * States:
 *   - `stopped`: daemon is idle / not started
 *   - `starting-dsh`: daemon launched DSH and is waiting for process + health
 *   - `running`: DSH is running (plugin health tracked separately via `pluginHealthy`)
 *   - `dsh-stopped-clean`: DSH stopped intentionally by user (NEVER auto-restart)
 *   - `crashed-backoff`: unexpected DSH exit/crash, waiting to auto-restart
 *   - `circuit-open`: too many crashes in window, auto-restart paused
 *   - `stopping`: daemon is shutting down cleanly
 */
export const DAEMON_STATES = Object.freeze({
	STOPPED: 'stopped',
	STARTING_DSH: 'starting-dsh',
	RUNNING: 'running',
	DSH_STOPPED_CLEAN: 'dsh-stopped-clean',
	CRASHED_BACKOFF: 'crashed-backoff',
	CIRCUIT_OPEN: 'circuit-open',
	STOPPING: 'stopping',
})

export const DEFAULT_LIFECYCLE_OPTIONS = Object.freeze({
	baseDelayMs: 2_000,
	maxDelayMs: 60_000,
	backoffFactor: 2,
	maxRestartsInWindow: 5,
	crashWindowMs: 5 * 60_000,
	stableRunMs: 60_000,
	startTimeoutMs: 45_000,
	markerTtlMs: 120_000,
	jitterRatio: 0,
})

const CRASH_SIGNALS = new Set(['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL', 'SIGFPE', 'SIGKILL', 'SIGTRAP'])

export function computeBackoffDelayMs(attempt, options = {}, random = Math.random) {
	const base = Number(options.baseDelayMs ?? DEFAULT_LIFECYCLE_OPTIONS.baseDelayMs)
	const max = Number(options.maxDelayMs ?? DEFAULT_LIFECYCLE_OPTIONS.maxDelayMs)
	const factor = Number(options.backoffFactor ?? DEFAULT_LIFECYCLE_OPTIONS.backoffFactor)
	const jitterRatio = Number(options.jitterRatio ?? DEFAULT_LIFECYCLE_OPTIONS.jitterRatio)
	const exp = Math.max(0, Number(attempt) - 1)
	const raw = Math.min(max, Math.round(base * (factor ** exp)))
	if (jitterRatio <= 0) return raw
	const spread = raw * Math.min(0.5, jitterRatio)
	const offset = (random() * 2 - 1) * spread
	return Math.max(0, Math.min(max, Math.round(raw + offset)))
}

/**
 * Determine whether an observed exit/disappearance was an intentional user quit.
 * Precedence:
 *   1. Explicit user-stop request recorded by daemon IPC/CLI.
 *   2. Valid clean-shutdown marker matching PID / recency.
 *   3. Clean exit code `0` (when no crash signal is present).
 */
export function isCleanExit({
	code = null,
	signal = null,
	pid = null,
	userQuitRequested = false,
	cleanMarker = null,
	now = Date.now(),
	markerTtlMs = DEFAULT_LIFECYCLE_OPTIONS.markerTtlMs,
} = {}) {
	if (userQuitRequested) {
		return { clean: true, reason: 'user-quit-requested' }
	}
	if (cleanMarker && CLEAN_SHUTDOWN_KINDS.has(cleanMarker.kind)) {
		const markerAge = now - Number(cleanMarker.atMs ?? 0)
		const pidMatches = cleanMarker.pid === null
			|| cleanMarker.pid === undefined
			|| pid === null
			|| cleanMarker.pid === pid
			|| (cleanMarker.kind === 'plugin-dispose' && cleanMarker.ppid === pid)
		const isFresh = Number.isFinite(markerAge) && markerAge <= markerTtlMs
		if (pidMatches && isFresh) {
			return { clean: true, reason: `shutdown-marker:${cleanMarker.kind}` }
		}
	}
	if (signal && CRASH_SIGNALS.has(signal)) {
		return { clean: false, reason: `crash-signal:${signal}` }
	}
	if (code === 0 && !signal) {
		return { clean: true, reason: 'exit-code-0' }
	}
	if (signal) {
		return { clean: false, reason: `signal:${signal}` }
	}
	if (typeof code === 'number' && code !== 0) {
		return { clean: false, reason: `exit-code:${code}` }
	}
	return { clean: false, reason: 'unexpected-exit' }
}

export function createLifecycleMachine(userOptions = {}) {
	const options = { ...DEFAULT_LIFECYCLE_OPTIONS, ...userOptions }
	const random = typeof options.random === 'function' ? options.random : Math.random

	let state = DAEMON_STATES.STOPPED
	let dshPid = null
	let pluginHealthy = false
	let lastExitReason = null
	let userQuitRequested = false
	let startedAt = null
	let healthySince = null
	let nextRetryAt = null
	let crashTimestamps = []
	let totalRestarts = 0
	let consecutiveCrashes = 0

	const pruneCrashWindow = (now) => {
		const cutoff = now - options.crashWindowMs
		crashTimestamps = crashTimestamps.filter(ts => ts > cutoff)
	}

	const enterCrashRecovery = (now, reason) => {
		lastExitReason = reason
		dshPid = null
		pluginHealthy = false
		healthySince = null
		startedAt = null
		pruneCrashWindow(now)
		crashTimestamps.push(now)
		consecutiveCrashes += 1

		if (crashTimestamps.length >= options.maxRestartsInWindow) {
			state = DAEMON_STATES.CIRCUIT_OPEN
			nextRetryAt = null
			return {
				action: 'open-circuit',
				delayMs: null,
				reason,
				crashCount: crashTimestamps.length,
			}
		}

		const delayMs = computeBackoffDelayMs(crashTimestamps.length, options, random)
		state = DAEMON_STATES.CRASHED_BACKOFF
		nextRetryAt = now + delayMs
		return {
			action: 'schedule-restart',
			delayMs,
			retryAt: nextRetryAt,
			reason,
			crashCount: crashTimestamps.length,
		}
	}

	const enterCleanStop = (reason) => {
		state = DAEMON_STATES.DSH_STOPPED_CLEAN
		dshPid = null
		pluginHealthy = false
		healthySince = null
		startedAt = null
		nextRetryAt = null
		lastExitReason = reason
		userQuitRequested = false
		return { action: 'stay-stopped', reason }
	}

	return {
		snapshot(now = Date.now()) {
			pruneCrashWindow(now)
			return {
				state,
				dshPid,
				pluginHealthy,
				lastExitReason,
				userQuitRequested,
				startedAt,
				healthySince,
				nextRetryAt,
				crashesInWindow: crashTimestamps.length,
				maxRestartsInWindow: options.maxRestartsInWindow,
				consecutiveCrashes,
				totalRestarts,
				autoRestartEnabled: state !== DAEMON_STATES.DSH_STOPPED_CLEAN
					&& state !== DAEMON_STATES.CIRCUIT_OPEN
					&& state !== DAEMON_STATES.STOPPING,
			}
		},

		onBoot({ dshRunning = false, dshPid: pid = null, pluginHealthy: healthy = false, cleanMarker = null, launchOnBoot = true, now = Date.now() } = {}) {
			if (dshRunning) {
				state = DAEMON_STATES.RUNNING
				dshPid = pid
				pluginHealthy = Boolean(healthy)
				startedAt = now
				healthySince = healthy ? now : null
				nextRetryAt = null
				userQuitRequested = false
				return { action: 'monitor', reason: 'dsh-already-running' }
			}
			// Respect persistent clean-stop marker on boot (e.g. user quit DSH before reboot/restart).
			if (cleanMarker && (cleanMarker.kind === 'user-quit' || cleanMarker.kind === 'dsh-quit')) {
				return enterCleanStop(`boot-clean-marker:${cleanMarker.kind}`)
			}
			if (launchOnBoot) {
				state = DAEMON_STATES.STARTING_DSH
				startedAt = now
				nextRetryAt = null
				userQuitRequested = false
				return { action: 'launch-dsh', reason: 'dsh-not-running' }
			}
			state = DAEMON_STATES.DSH_STOPPED_CLEAN
			return { action: 'idle', reason: 'launch-on-boot-disabled' }
		},

		requestUserQuitDsh(reason = 'user-quit') {
			userQuitRequested = true
			lastExitReason = reason
			nextRetryAt = null
			return { action: 'stop-dsh', reason }
		},

		cancelUserQuitRequest() {
			userQuitRequested = false
			return { action: 'continue' }
		},

		requestDaemonStop(reason = 'daemon-stop') {
			state = DAEMON_STATES.STOPPING
			userQuitRequested = true
			nextRetryAt = null
			lastExitReason = reason
			return { action: 'shutdown-daemon', reason }
		},

		requestManualLaunch(now = Date.now()) {
			userQuitRequested = false
			lastExitReason = null
			nextRetryAt = null
			startedAt = now
			state = DAEMON_STATES.STARTING_DSH
			return { action: 'launch-dsh', reason: 'manual-launch' }
		},

		resetCircuitBreaker(now = Date.now()) {
			pruneCrashWindow(now)
			crashTimestamps = []
			consecutiveCrashes = 0
			nextRetryAt = null
			lastExitReason = null
			userQuitRequested = false
			if (state === DAEMON_STATES.CIRCUIT_OPEN || state === DAEMON_STATES.CRASHED_BACKOFF) {
				state = DAEMON_STATES.DSH_STOPPED_CLEAN
			}
			return { action: 'circuit-reset' }
		},

		markRestartLaunched(now = Date.now()) {
			totalRestarts += 1
			userQuitRequested = false
			nextRetryAt = null
			startedAt = now
			state = DAEMON_STATES.STARTING_DSH
			return { action: 'waiting-for-dsh', totalRestarts }
		},

		onExit({ code = null, signal = null, pid = null, cleanMarker = null, now = Date.now() } = {}) {
			if (state === DAEMON_STATES.STOPPING) {
				return { action: 'ignore', reason: 'daemon-stopping' }
			}
			const check = isCleanExit({
				code,
				signal,
				pid: pid ?? dshPid,
				userQuitRequested,
				cleanMarker,
				now,
				markerTtlMs: options.markerTtlMs,
			})
			if (check.clean) {
				return enterCleanStop(check.reason)
			}
			return enterCrashRecovery(now, check.reason)
		},

		onProbe({
			dshRunning = false,
			dshPid: pid = null,
			pluginHealthy: healthy = false,
			cleanMarker = null,
			now = Date.now(),
		} = {}) {
			if (state === DAEMON_STATES.STOPPING) {
				return { action: 'none' }
			}

			if (dshRunning) {
				const wasStarting = state === DAEMON_STATES.STARTING_DSH
				const wasBackoff = state === DAEMON_STATES.CRASHED_BACKOFF
				const wasStopped = state === DAEMON_STATES.DSH_STOPPED_CLEAN || state === DAEMON_STATES.STOPPED
				const wasCircuit = state === DAEMON_STATES.CIRCUIT_OPEN
				state = DAEMON_STATES.RUNNING
				if (pid !== null && pid !== undefined) dshPid = pid
				if (!startedAt) startedAt = now
				nextRetryAt = null
				userQuitRequested = false
				pluginHealthy = Boolean(healthy)
				if (healthy) {
					if (!healthySince) healthySince = now
					if (now - healthySince >= options.stableRunMs && (crashTimestamps.length > 0 || consecutiveCrashes > 0)) {
						crashTimestamps = []
						consecutiveCrashes = 0
					}
				} else {
					healthySince = null
				}
				if (wasStarting || wasBackoff || wasStopped || wasCircuit) {
					return { action: 'running', healthy: Boolean(healthy) }
				}
				return { action: 'none' }
			}

			// DSH is NOT running.
			if (state === DAEMON_STATES.RUNNING) {
				const check = isCleanExit({
					code: null,
					signal: null,
					pid: dshPid,
					userQuitRequested,
					cleanMarker,
					now,
					markerTtlMs: options.markerTtlMs,
				})
				if (check.clean) return enterCleanStop(check.reason)
				return enterCrashRecovery(now, check.reason === 'unexpected-exit' ? 'process-disappeared' : check.reason)
			}

			if (state === DAEMON_STATES.STARTING_DSH) {
				if (userQuitRequested) return enterCleanStop('user-quit-during-start')
				if (startedAt && now - startedAt >= options.startTimeoutMs) {
					return enterCrashRecovery(now, 'start-timeout')
				}
				return { action: 'wait-start' }
			}

			if (state === DAEMON_STATES.CRASHED_BACKOFF) {
				if (userQuitRequested) return enterCleanStop('user-quit-during-backoff')
				if (nextRetryAt !== null && now >= nextRetryAt) {
					return { action: 'restart-now', retryAt: nextRetryAt }
				}
				return { action: 'wait-backoff', retryAt: nextRetryAt }
			}

			return { action: 'none' }
		},
	}
}
