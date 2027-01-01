import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	detectHostRuntimeEnv,
	getAutostartStatus,
	installAutostart,
	uninstallAutostart,
} from './autostart.js'
import {
	DEFAULT_BRIDGE_PORT,
	defaultIsPidAlive,
	launchDsh,
	LINUX_GUI_ENV_KEYS,
	notifyPluginWake,
	openDsh,
	probeDshProcess,
	probePluginHealth,
	readPersistedPairedDevices,
	resolveDshPathFromExecPath,
	stopDsh,
} from './dsh-launcher.js'
import { createIpcServer } from './ipc.js'
import { createLifecycleMachine, DAEMON_STATES } from './lifecycle.js'
import {
	acquireSingletonLock,
	clearShutdownMarker,
	createRotatingLogger,
	ensureDir,
	readJsonSafe,
	readShutdownMarker,
	releaseSingletonLock,
	removeFileSafe,
	resolveDaemonPaths,
	writeJsonAtomic,
	writeShutdownMarker,
} from './paths.js'
import {
	createPluginUpdater,
	INITIAL_CHECK_DELAY_MS,
	resolveInstalledPluginDir,
	UPDATE_CHECK_INTERVAL_MS,
} from './plugin-updater.js'
import { createRelayStandby } from './relay-standby.js'
import { createSleepGuard, DEFAULT_PREVENT_SLEEP_ON_AC } from './sleep-guard.js'
import { createStandbyServer } from './standby-server.js'
import { buildTrayModel } from './tray-model.js'
import { detectDefaultLocale, startTrayAdapter } from './tray.js'

function sanitizeGuiEnvMap(raw) {
	if (!raw || typeof raw !== 'object') return {}
	const clean = {}
	for (const key of LINUX_GUI_ENV_KEYS) {
		const value = typeof raw[key] === 'string' ? raw[key].trim() : ''
		if (value) clean[key] = value
	}
	return clean
}

export function createDefaultLauncher({
	paths,
	bridgePort = DEFAULT_BRIDGE_PORT,
	platform = process.platform,
	getPersistedAppPath = null,
	getFallbackGuiEnv = null,
} = {}) {
	return {
		probeProcess: ({ expectedPid } = {}) => probeDshProcess({
			platform,
			statusFile: paths.pluginStatusFile,
			expectedPid,
		}),
		probeHealth: () => probePluginHealth({
			port: bridgePort,
			statusFile: paths.pluginStatusFile,
		}),
		launchDsh: ({ background = false, onError = null } = {}) => launchDsh({
			platform,
			background,
			statusFile: paths.pluginStatusFile,
			persistedAppPath: typeof getPersistedAppPath === 'function' ? getPersistedAppPath() : null,
			fallbackGuiEnv: typeof getFallbackGuiEnv === 'function' ? getFallbackGuiEnv() : null,
			onError,
		}),
		openDsh: () => openDsh({
			platform,
			statusFile: paths.pluginStatusFile,
			persistedAppPath: typeof getPersistedAppPath === 'function' ? getPersistedAppPath() : null,
			fallbackGuiEnv: typeof getFallbackGuiEnv === 'function' ? getFallbackGuiEnv() : null,
		}),
		stopDsh: ({ pid, reason = 'dsh-quit' } = {}) => stopDsh({
			platform,
			pid,
			statusFile: paths.pluginStatusFile,
			markerFile: paths.shutdownMarkerFile,
			reason,
		}),
		notifyPluginWake: ({ source = 'system-wake' } = {}) => notifyPluginWake({
			port: bridgePort,
			source,
		}),
		isPidAlive: defaultIsPidAlive,
	}
}

export const PLUGIN_DISPOSE_HOT_RELOAD_MS = 10_000
export const PLUGIN_DISPOSE_DEAD_TTL_MS = 25_000
export const PLUGIN_DISPOSE_GRACE_MS = PLUGIN_DISPOSE_HOT_RELOAD_MS
export const AUTOSTART_REFRESH_INTERVAL_MS = 5 * 60_000
export const POLL_INTERVAL_ACTIVE_MS = 3_000
export const POLL_INTERVAL_RUNNING_MS = 15_000
export const POLL_INTERVAL_IDLE_MS = 30_000
export const DEFAULT_WAKE_RECONNECT_ENABLED = true
export const WAKE_WATCHDOG_INTERVAL_MS = 5_000
export const WAKE_CLOCK_JUMP_THRESHOLD_MS = 20_000
export const WAKE_DEBOUNCE_MS = 3_000
const DEFAULT_CLI_PATH = fileURLToPath(new URL('./cli.js', import.meta.url))
const PACKAGE_VERSION = readJsonSafe(fileURLToPath(new URL('../package.json', import.meta.url)))?.version ?? 'unknown'

export function computeAdaptivePollIntervalMs({ state, dshRunning = false, pluginHealthy = false } = {}) {
	if (state === DAEMON_STATES.STARTING_DSH || state === DAEMON_STATES.CRASHED_BACKOFF) {
		return POLL_INTERVAL_ACTIVE_MS
	}
	if (state === DAEMON_STATES.DSH_STOPPED_CLEAN || state === DAEMON_STATES.CIRCUIT_OPEN) {
		return POLL_INTERVAL_IDLE_MS
	}
	if (dshRunning && pluginHealthy) {
		return POLL_INTERVAL_RUNNING_MS
	}
	if (dshRunning) {
		return POLL_INTERVAL_ACTIVE_MS
	}
	return POLL_INTERVAL_RUNNING_MS
}

export class NarwalDaemon {
	constructor(options = {}) {
		this.paths = options.paths ?? resolveDaemonPaths()
		this.platform = options.platform ?? process.platform
		this.bridgePort = Number(options.bridgePort) || DEFAULT_BRIDGE_PORT
		this.fixedPollIntervalMs = options.pollIntervalMs !== undefined
			? (Number(options.pollIntervalMs) || POLL_INTERVAL_ACTIVE_MS)
			: null
		this.pollIntervalMs = this.fixedPollIntervalMs ?? POLL_INTERVAL_ACTIVE_MS
		this.autostartRefreshIntervalMs = Number(options.autostartRefreshIntervalMs) || AUTOSTART_REFRESH_INTERVAL_MS
		this.launchOnBoot = options.launchOnBoot ?? true
		this.enableTray = options.enableTray ?? true
		this.enableStandby = options.enableStandby ?? true
		this.standbyHost = options.standbyHost ?? '0.0.0.0'
		this.standbyFactory = options.standbyFactory ?? createStandbyServer
		this.relayStandbyFactory = options.relayStandbyFactory ?? createRelayStandby
		const persistedConfig = readJsonSafe(this.paths.configFile)
		this.dshAppPath = typeof persistedConfig?.dshAppPath === 'string' && persistedConfig.dshAppPath.trim()
			? persistedConfig.dshAppPath.trim()
			: null
		this.guiEnv = sanitizeGuiEnvMap(persistedConfig?.guiEnv)
		this.preventSleepOnAc = typeof options.preventSleepOnAc === 'boolean'
			? options.preventSleepOnAc
			: (typeof persistedConfig?.preventSleepOnAc === 'boolean'
				? persistedConfig.preventSleepOnAc
				: DEFAULT_PREVENT_SLEEP_ON_AC)
		this.enableSleepGuard = options.enableSleepGuard ?? true
		this.sleepGuardFactory = options.sleepGuardFactory ?? createSleepGuard
		this.enableWakeWatchdog = options.enableWakeWatchdog ?? true
		this.wakeReconnectEnabled = typeof options.wakeReconnectEnabled === 'boolean'
			? options.wakeReconnectEnabled
			: (typeof persistedConfig?.wakeReconnectEnabled === 'boolean'
				? persistedConfig.wakeReconnectEnabled
				: DEFAULT_WAKE_RECONNECT_ENABLED)
		this.wakeWatchdogIntervalMs = Number(options.wakeWatchdogIntervalMs) || WAKE_WATCHDOG_INTERVAL_MS
		this.wakeClockJumpThresholdMs = Number(options.wakeClockJumpThresholdMs) || WAKE_CLOCK_JUMP_THRESHOLD_MS
		this.wakeDebounceMs = Number(options.wakeDebounceMs) || WAKE_DEBOUNCE_MS
		this.version = options.version ?? PACKAGE_VERSION
		this.locale = options.locale ?? detectDefaultLocale()
		this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
		this.logger = options.logger ?? createRotatingLogger(this.paths.logFile, { echo: Boolean(options.echoLogs) })
		this.lifecycle = options.lifecycle ?? createLifecycleMachine(options.lifecycleOptions)
		this.launcher = options.launcher ?? createDefaultLauncher({
			paths: this.paths,
			bridgePort: this.bridgePort,
			platform: this.platform,
			getPersistedAppPath: () => this.dshAppPath,
			getFallbackGuiEnv: () => this.guiEnv,
		})
		this.trayFactory = options.trayFactory ?? startTrayAdapter
		this.enableAutoUpdateCheck = options.enableAutoUpdateCheck ?? true
		this.onQuit = typeof options.onQuit === 'function' ? options.onQuit : null
		this.cliPath = options.cliPath ?? DEFAULT_CLI_PATH
		this.nodePath = options.nodePath ?? process.execPath
		this.autostart = options.autostart ?? {
			getStatus: (opts = {}) => getAutostartStatus({ platform: this.platform, daemonHome: this.paths.daemonHome, ...opts }),
			install: (opts = {}) => installAutostart({ platform: this.platform, daemonHome: this.paths.daemonHome, ...opts }),
			uninstall: (opts = {}) => uninstallAutostart({ platform: this.platform, daemonHome: this.paths.daemonHome, ...opts }),
		}

		this.ipc = null
		this.tray = null
		this.standbyServer = null
		this.relayStandby = null
		this.sleepGuard = null
		this.wakeWatchdogTimer = null
		this.lastWakeWatchdogAt = null
		this.lastSystemWakeHandledAt = 0
		this.standbyTransition = Promise.resolve()
		this.launching = false
		this.launchInFlight = null
		this.launchCooldownUntil = 0
		this.timer = null
		this.updateCheckTimer = null
		this.updateCheckInterval = null
		this.tickInFlight = false
		this.started = false
		this.stopping = false
		this.lockHeld = false
		this.autostartEnabled = false
		this.lastAutostartRefreshAt = null
		this.lastProbe = { dshRunning: false, dshPid: null, plugin: { healthy: false, deviceCount: 0, devices: [] } }
		this.pluginUpdater = options.pluginUpdater ?? createPluginUpdater({
			pluginDir: resolveInstalledPluginDir(),
			getDshVersion: () => this.lastProbe?.plugin?.dshVersion ?? null,
			isDshRunning: () => Boolean(this.lastProbe?.dshRunning),
			stopDsh: () => this.handleAction('stop-dsh'),
			restartDsh: () => this.handleAction('restart-dsh'),
			logger: this.logger,
			clock: this.clock,
			autoStage: true,
			onStateChange: () => {
				if (this.started && !this.stopping) this.persistState()
			},
		})
	}

	readEffectiveCleanMarker(expectedPid = null) {
		const marker = readShutdownMarker(this.paths.shutdownMarkerFile)
		if (!marker) return null
		// For `plugin-dispose`, distinguish hot-reload (PID still alive) from a real
		// Cmd+Q exit (PID dead):
		//  - Alive PID past PLUGIN_DISPOSE_HOT_RELOAD_MS (10s) => stale hot-reload marker, delete it.
		//  - Dead PID within PLUGIN_DISPOSE_DEAD_TTL_MS (25s) => honor clean quit across the 15s steady poll.
		if (marker.kind === 'plugin-dispose') {
			const ageMs = this.clock() - Number(marker.atMs ?? 0)
			const pidAlive = Boolean(marker.pid && this.launcher.isPidAlive(marker.pid))
			if (pidAlive) {
				if (ageMs >= PLUGIN_DISPOSE_HOT_RELOAD_MS) {
					clearShutdownMarker(this.paths.shutdownMarkerFile)
					this.logger.info(`cleared stale hot-reload plugin-dispose marker (pid=${marker.pid}, age=${ageMs}ms)`)
				}
				return null
			}
			if (ageMs >= PLUGIN_DISPOSE_DEAD_TTL_MS) {
				clearShutdownMarker(this.paths.shutdownMarkerFile)
				this.logger.info(`cleared expired plugin-dispose marker (pid=${marker.pid ?? 'unknown'}, age=${ageMs}ms)`)
				return null
			}
			if (expectedPid && marker.pid && marker.pid !== expectedPid) {
				const statusPid = readJsonSafe(this.paths.pluginStatusFile)?.pid
				const matchesWorker = (marker.ppid && marker.ppid === expectedPid) || (statusPid && statusPid === marker.pid)
				if (!matchesWorker) return null
				return { ...marker, pid: expectedPid, workerPid: marker.pid }
			}
			return marker
		}
		if (expectedPid && marker.pid && marker.pid !== expectedPid) {
			return null
		}
		return marker
	}

	nextPollDelayMs() {
		if (this.fixedPollIntervalMs !== null) return this.fixedPollIntervalMs
		const now = this.clock()
		const state = this.lifecycle.snapshot(now).state
		return computeAdaptivePollIntervalMs({
			state,
			dshRunning: this.lastProbe.dshRunning,
			pluginHealthy: Boolean(this.lastProbe.plugin?.healthy),
		})
	}

	scheduleNextTick() {
		if (this.stopping) return
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = null
		}
		const delayMs = this.nextPollDelayMs()
		this.pollIntervalMs = delayMs
		this.timer = setTimeout(() => {
			this.timer = null
			void this.tick().finally(() => this.scheduleNextTick())
		}, delayMs)
		this.timer.unref?.()
	}

	scheduleAutoUpdateChecks() {
		if (!this.enableAutoUpdateCheck || this.stopping) return
		if (this.updateCheckTimer || this.updateCheckInterval) return
		this.updateCheckTimer = setTimeout(() => {
			this.updateCheckTimer = null
			if (this.stopping) return
			void this.pluginUpdater.checkForUpdate({ force: false }).catch(error => {
				this.logger.warn(`auto plugin update check failed: ${error?.message ?? error}`)
			})
		}, INITIAL_CHECK_DELAY_MS)
		this.updateCheckTimer.unref?.()
		this.updateCheckInterval = setInterval(() => {
			if (this.stopping) return
			void this.pluginUpdater.checkForUpdate({ force: false }).catch(error => {
				this.logger.warn(`auto plugin update check failed: ${error?.message ?? error}`)
			})
		}, UPDATE_CHECK_INTERVAL_MS)
		this.updateCheckInterval.unref?.()
	}

	async refreshAutostartStatus({ force = false } = {}) {
		const now = this.clock()
		if (!force && this.lastAutostartRefreshAt !== null && (now - this.lastAutostartRefreshAt) < this.autostartRefreshIntervalMs) {
			return this.autostartEnabled
		}
		try {
			const status = await this.autostart.getStatus({ daemonHome: this.paths.daemonHome })
			this.autostartEnabled = Boolean(status?.installed)
			this.lastAutostartRefreshAt = now
		} catch (error) {
			this.logger.warn(`failed to query autostart status: ${error?.message ?? error}`)
		}
		return this.autostartEnabled
	}

	persistConfig() {
		const existing = readJsonSafe(this.paths.configFile)
		const base = existing && typeof existing === 'object' ? existing : {}
		const hasGuiEnv = this.guiEnv && Object.keys(this.guiEnv).length > 0
		writeJsonAtomic(this.paths.configFile, {
			...base,
			preventSleepOnAc: Boolean(this.preventSleepOnAc),
			wakeReconnectEnabled: Boolean(this.wakeReconnectEnabled),
			...(this.dshAppPath ? { dshAppPath: this.dshAppPath } : {}),
			...(hasGuiEnv ? { guiEnv: this.guiEnv } : {}),
			updatedAt: new Date(this.clock()).toISOString(),
		})
	}

	syncDiscoveredDshAppPath() {
		const status = readJsonSafe(this.paths.pluginStatusFile)
		let dirty = false
		const discovered = resolveDshPathFromExecPath(status?.execPath, this.platform, { appImage: status?.appImage })
		if (discovered && discovered !== this.dshAppPath) {
			this.dshAppPath = discovered
			dirty = true
			this.logger.info(`recorded DSH executable path: ${discovered}`)
		}
		if (this.platform === 'linux' && status?.guiEnv && typeof status.guiEnv === 'object') {
			const incoming = sanitizeGuiEnvMap(status.guiEnv)
			for (const [key, value] of Object.entries(incoming)) {
				if (this.guiEnv[key] !== value) {
					this.guiEnv[key] = value
					dirty = true
				}
			}
		}
		if (dirty) this.persistConfig()
	}

	sleepGuardSnapshot() {
		if (this.sleepGuard?.snapshot) return this.sleepGuard.snapshot()
		return {
			enabled: Boolean(this.preventSleepOnAc),
			active: false,
			mode: this.preventSleepOnAc ? 'ac-only' : 'off',
			reason: 'not-started',
			pid: null,
		}
	}

	stopWakeWatchdog() {
		if (this.wakeWatchdogTimer) {
			clearInterval(this.wakeWatchdogTimer)
			this.wakeWatchdogTimer = null
		}
	}

	scheduleWakeWatchdog() {
		if (!this.enableWakeWatchdog || !this.wakeReconnectEnabled || this.stopping || this.wakeWatchdogTimer) return
		this.lastWakeWatchdogAt = this.clock()
		this.wakeWatchdogTimer = setInterval(() => {
			if (this.stopping) return
			const now = this.clock()
			const previous = this.lastWakeWatchdogAt ?? now
			this.lastWakeWatchdogAt = now
			const delta = now - previous
			if (delta >= this.wakeClockJumpThresholdMs) {
				void this.handleSystemWake({ source: 'clock-jump', sleepDurationMs: delta })
			}
		}, this.wakeWatchdogIntervalMs)
		this.wakeWatchdogTimer.unref?.()
	}

	async handleSystemWake({ source = 'unknown', sleepDurationMs = null } = {}) {
		if (this.stopping || !this.started) return { ok: true, skipped: true }
		if (!this.wakeReconnectEnabled) {
			return { ok: true, disabled: true, source }
		}
		const now = this.clock()
		if (this.lastSystemWakeHandledAt > 0 && (now - this.lastSystemWakeHandledAt) < this.wakeDebounceMs) {
			return { ok: true, debounced: true }
		}
		this.lastSystemWakeHandledAt = now
		this.logger.info(
			`system wake detected (source=${source}${sleepDurationMs !== null ? `, sleepMs=${sleepDurationMs}` : ''})`,
		)
		this.sleepGuard?.refresh?.()
		const relayReconnected = Boolean(this.relayStandby?.active && this.relayStandby.reconnectNow?.())
		await this.tick()
		let pluginWake = null
		if (this.lastProbe.dshRunning) {
			try {
				pluginWake = (await this.launcher.notifyPluginWake?.({ source })) ?? null
			} catch (error) {
				pluginWake = { ok: false, error: String(error?.message ?? error) }
			}
			if (pluginWake && pluginWake.ok === false) {
				this.logger.warn(`plugin wake notify failed (${pluginWake.error ?? 'unknown'})`)
			}
		}
		if (this.started && !this.stopping) this.scheduleNextTick()
		return {
			ok: true,
			source,
			relayReconnected,
			pluginWake,
			sleepGuard: this.sleepGuardSnapshot(),
		}
	}

	persistState() {
		const snap = this.snapshot()
		writeJsonAtomic(this.paths.stateFile, {
			pid: process.pid,
			state: snap.lifecycle.state,
			dshRunning: snap.dshRunning,
			dshPid: snap.dshPid,
			pluginHealthy: snap.plugin.healthy,
			autostartEnabled: snap.autostartEnabled,
			preventSleepOnAc: snap.preventSleepOnAc,
			wakeReconnectEnabled: snap.wakeReconnectEnabled,
			sleepGuard: snap.sleepGuard,
			bridgePort: this.bridgePort,
			ipcPort: this.ipc?.port ?? null,
			ipcToken: this.ipc?.token ?? null,
			trayActive: Boolean(this.tray?.active),
			updatedAt: new Date(this.clock()).toISOString(),
		})
	}

	snapshot({ locale } = {}) {
		const now = this.clock()
		const lifecycle = this.lifecycle.snapshot(now)
		const effectiveLocale = locale ?? this.locale
		const pairedDevices = (this.lastProbe.dshRunning && this.lastProbe.plugin?.healthy)
			? (Array.isArray(this.lastProbe.plugin?.pairedDevices) ? this.lastProbe.plugin.pairedDevices : [])
			: readPersistedPairedDevices(this.paths.profileHome)
		const base = {
			daemonPid: process.pid,
			version: this.version,
			platform: this.platform,
			bridgePort: this.bridgePort,
			dshRunning: this.lastProbe.dshRunning,
			dshPid: this.lastProbe.dshPid ?? lifecycle.dshPid,
			plugin: this.lastProbe.plugin,
			pluginUpdate: this.pluginUpdater.snapshot(),
			pairedDevices,
			autostartEnabled: Boolean(this.autostartEnabled),
			preventSleepOnAc: Boolean(this.preventSleepOnAc),
			wakeReconnectEnabled: Boolean(this.wakeReconnectEnabled),
			sleepGuard: this.sleepGuardSnapshot(),
			lifecycle,
			standby: {
				lanActive: Boolean(this.standbyServer && !this.standbyServer.closed),
				relayActive: Boolean(this.relayStandby?.active),
			},
			tray: null,
			trayHelper: {
				active: Boolean(this.tray?.active),
				reason: this.tray?.reason ?? 'not-started',
				pid: this.tray?.pid ?? null,
			},
			updatedAt: new Date(now).toISOString(),
		}
		base.tray = buildTrayModel(base, { locale: effectiveLocale, now })
		return base
	}

	#serializeStandby(fn) {
		const next = this.standbyTransition.then(fn, fn)
		this.standbyTransition = next.catch(() => {})
		return next
	}

	async #stopStandbyUnlocked() {
		const lan = this.standbyServer
		const relay = this.relayStandby
		this.standbyServer = null
		this.relayStandby = null
		await Promise.all([
			lan ? Promise.resolve(lan.close?.()).catch(error => {
				this.logger.warn(`failed to close standby server: ${error?.message ?? error}`)
			}) : Promise.resolve(),
			relay ? Promise.resolve(relay.stop?.()).catch(error => {
				this.logger.warn(`failed to stop relay standby: ${error?.message ?? error}`)
			}) : Promise.resolve(),
		])
	}

	async #startStandbyUnlocked() {
		if (!this.enableStandby || this.stopping || this.launching || this.lastProbe.dshRunning || this.clock() < this.launchCooldownUntil) return
		if (!this.standbyServer) {
			const maxBindAttempts = 4
			for (let attempt = 1; attempt <= maxBindAttempts; attempt += 1) {
				if (!this.enableStandby || this.stopping || this.launching || this.lastProbe.dshRunning || this.clock() < this.launchCooldownUntil) {
					break
				}
				try {
					this.standbyServer = await this.standbyFactory({
						profileDir: this.paths.profileHome,
						host: this.standbyHost,
						port: this.bridgePort,
						version: this.version,
						clock: this.clock,
						onWake: meta => this.handleWake(meta),
						logger: this.logger,
					})
					break
				} catch (error) {
					this.standbyServer = null
					const code = error?.code ?? error?.message ?? 'unknown'
					if (code === 'EADDRINUSE' && attempt < maxBindAttempts) {
						await new Promise(resolve => setTimeout(resolve, 350))
						continue
					}
					this.logger.warn(`standby server failed to bind ${this.standbyHost}:${this.bridgePort} (${code})`)
					break
				}
			}
		}
		if (!this.relayStandby) {
			try {
				const handle = this.relayStandbyFactory({
					profileDir: this.paths.profileHome,
					clock: this.clock,
					onWake: meta => this.handleWake(meta),
					logger: this.logger,
				})
				this.relayStandby = handle?.active ? handle : null
			} catch (error) {
				this.relayStandby = null
				this.logger.warn(`relay standby failed to start: ${error?.message ?? error}`)
			}
		}
	}

	stopStandby() {
		return this.#serializeStandby(() => this.#stopStandbyUnlocked())
	}

	syncStandby() {
		return this.#serializeStandby(async () => {
			if (!this.enableStandby || this.stopping || this.launching || this.lastProbe.dshRunning || this.clock() < this.launchCooldownUntil) {
				await this.#stopStandbyUnlocked()
			} else {
				await this.#startStandbyUnlocked()
			}
		})
	}

	async handleWake(meta = {}) {
		if (this.stopping || this.lastProbe.dshRunning) {
			return { ok: true, skipped: true }
		}
		if (this.launchInFlight) {
			this.logger.info(`remote wake coalesced with in-flight launch (${meta?.source ?? 'unknown'})`)
			const launched = await this.launchInFlight
			return { ok: launched?.ok !== false, coalesced: true, ...(launched?.ok === false ? { error: launched.error } : {}), launched }
		}
		const now = this.clock()
		this.logger.info(`remote wake requested (${meta?.source ?? 'unknown'})`)
		clearShutdownMarker(this.paths.shutdownMarkerFile)
		this.lifecycle.resetCircuitBreaker(now)
		this.lifecycle.requestManualLaunch(now)
		const launched = await this.invokeLaunchDsh({ background: true, context: `wake:${meta?.source ?? 'remote'}` })
		this.persistState()
		if (this.started && !this.stopping) this.scheduleNextTick()
		return { ok: launched?.ok !== false, ...(launched?.ok === false ? { error: launched.error } : {}), launched }
	}

	async start() {
		if (this.started) return this.snapshot()
		ensureDir(this.paths.daemonHome)
		const lock = acquireSingletonLock(this.paths.lockFile, {
			now: this.clock(),
			isPidAlive: defaultIsPidAlive,
		})
		if (!lock.ok) {
			throw Object.assign(
				new Error(lock.existingPid
					? `Narwal daemon is already running (pid ${lock.existingPid})`
					: `Failed to acquire daemon lock: ${lock.error}`),
				{ code: lock.error, existingPid: lock.existingPid ?? null },
			)
		}
		this.lockHeld = true
		this.stopping = false

		try {
			this.ipc = await createIpcServer({
				getStatus: (opts) => this.snapshot(opts),
				onAction: (action, body) => this.handleAction(action, body),
			})
			this.started = true
			await this.refreshAutostartStatus({ force: true })
			this.persistState()
			this.logger.info(`daemon started (pid=${process.pid}, ipc=${this.ipc.url}, port=${this.bridgePort})`)

			// Perform initial boot probe & decision
			const now = this.clock()
			const proc = await this.launcher.probeProcess({ expectedPid: null })
			const plugin = proc.running
				? await this.launcher.probeHealth()
				: { healthy: false, reachable: false, port: this.bridgePort, deviceCount: 0, devices: [] }
			this.lastProbe = { dshRunning: proc.running, dshPid: proc.pid, plugin }
			if (proc.running) {
				this.launchCooldownUntil = 0
				this.syncDiscoveredDshAppPath()
			}

			const cleanMarker = this.readEffectiveCleanMarker(proc.pid)
			const decision = this.lifecycle.onBoot({
				dshRunning: proc.running,
				dshPid: proc.pid,
				pluginHealthy: plugin.healthy,
				cleanMarker,
				launchOnBoot: this.launchOnBoot,
				now,
			})
			this.logger.info(`boot decision: ${decision.action} (${decision.reason})`)
			if (decision.action === 'launch-dsh') {
				clearShutdownMarker(this.paths.shutdownMarkerFile)
				await this.invokeLaunchDsh({ background: false, context: 'boot' })
			}
			await this.syncStandby()

			if (this.enableSleepGuard) {
				this.sleepGuard = this.sleepGuardFactory({
					enabled: this.preventSleepOnAc,
					platform: this.platform,
					parentPid: process.pid,
					logger: this.logger,
				})
				this.sleepGuard?.start?.()
			}

			this.tray = await this.trayFactory({
				platform: this.platform,
				binDir: this.paths.binDir,
				ipcUrl: this.ipc.url,
				ipcToken: this.ipc.token,
				locale: this.locale,
				enabled: this.enableTray,
				fallbackGuiEnv: this.guiEnv,
				logger: this.logger,
			})

			this.persistState()
			this.scheduleNextTick()
			this.scheduleWakeWatchdog()
			this.scheduleAutoUpdateChecks()
			return this.snapshot()
		} catch (error) {
			try { await this.ipc?.close?.() } catch { /* ignore */ }
			this.ipc = null
			releaseSingletonLock(this.paths.lockFile)
			this.lockHeld = false
			throw error
		}
	}

	async invokeLaunchDsh({ background = false, context = 'manual' } = {}) {
		if (this.launchInFlight) {
			this.logger.info(`${context} launch-dsh coalesced with in-flight launch`)
			return this.launchInFlight
		}
		this.launching = true
		const task = (async () => {
			// Always release standby HTTP listener & relay long-poll BEFORE launching DSH
			// so DSH can bind bridgePort cleanly without EADDRINUSE.
			await this.stopStandby()
			const onError = (error) => {
				this.logger.error(`${context} launch-dsh spawn error: ${error?.message ?? error}`)
			}
			try {
				const launched = await this.launcher.launchDsh({ background, onError })
				if (launched && launched.ok === false) {
					this.launchCooldownUntil = 0
					this.logger.error(`${context} launch-dsh failed: ${launched.error ?? 'unknown'}`)
					this.lifecycle.onExit({ code: 1, now: this.clock() })
					return launched
				}
				// Suppress standby reactivation until a subsequent probe confirms DSH is running (or window expires).
				this.launchCooldownUntil = this.clock() + 30_000
				return launched
			} catch (error) {
				this.launchCooldownUntil = 0
				onError(error)
				this.lifecycle.onExit({ code: 1, now: this.clock() })
				return { ok: false, error: String(error?.code || error?.message || error) }
			}
		})()
		this.launchInFlight = task
		let result
		try {
			result = await task
			return result
		} finally {
			if (this.launchInFlight === task) this.launchInFlight = null
			this.launching = false
			if (result?.ok === false) {
				await this.syncStandby()
			}
		}
	}

	async tick() {
		if (this.stopping || this.tickInFlight) return null
		this.tickInFlight = true
		try {
			const now = this.clock()
			const trackedPid = this.lifecycle.snapshot(now).dshPid
			const proc = await this.launcher.probeProcess({ expectedPid: trackedPid })
			const plugin = proc.running
				? await this.launcher.probeHealth()
				: { healthy: false, reachable: false, port: this.bridgePort, deviceCount: 0, devices: [] }
			this.lastProbe = { dshRunning: proc.running, dshPid: proc.pid, plugin }
			if (proc.running) {
				this.launchCooldownUntil = 0
				this.syncDiscoveredDshAppPath()
			}

			// Consume any stale plugin-dispose marker while DSH is still running (hot-reload)
			// so a subsequent real crash within the marker TTL triggers recovery.
			const cleanMarker = proc.running
				? (this.readEffectiveCleanMarker(proc.pid), null)
				: this.readEffectiveCleanMarker(trackedPid)
			const decision = this.lifecycle.onProbe({
				dshRunning: proc.running,
				dshPid: proc.pid,
				pluginHealthy: plugin.healthy,
				cleanMarker,
				now,
			})

			if (decision.action === 'schedule-restart') {
				this.logger.warn(
					`DSH exited unexpectedly (${decision.reason}); scheduling restart #${decision.crashCount} in ${decision.delayMs}ms`,
				)
			} else if (decision.action === 'open-circuit') {
				this.logger.error(
					`DSH crash-loop circuit opened after ${decision.crashCount} crashes (${decision.reason}); auto-restart paused`,
				)
			} else if (decision.action === 'stay-stopped') {
				this.logger.info(`DSH stopped cleanly (${decision.reason}); auto-restart suppressed`)
			} else if (decision.action === 'restart-now') {
				this.logger.info('executing scheduled DSH crash restart')
				clearShutdownMarker(this.paths.shutdownMarkerFile)
				this.lifecycle.markRestartLaunched(now)
				await this.invokeLaunchDsh({ background: true, context: 'auto-restart' })
			}

			await this.syncStandby()
			await this.refreshAutostartStatus({ force: false })
			this.persistState()
			return decision
		} catch (error) {
			this.logger.error(`monitor tick error: ${error?.message ?? error}`)
			return null
		} finally {
			this.tickInFlight = false
		}
	}

	async handleAction(action, body = {}) {
		const now = this.clock()
		this.logger.info(`IPC action received: ${action}`)

		if (action === 'start-dsh') {
			clearShutdownMarker(this.paths.shutdownMarkerFile)
			this.lifecycle.requestManualLaunch(now)
			const launched = await this.invokeLaunchDsh({ background: false, context: 'ipc-start' })
			this.persistState()
			if (this.started && !this.stopping) this.scheduleNextTick()
			return { ok: launched?.ok !== false, ...(launched?.ok === false ? { error: launched.error } : {}), launched }
		}

		if (action === 'open-dsh') {
			if (!this.lastProbe.dshRunning) await this.stopStandby()
			let opened
			try {
				opened = await this.launcher.openDsh()
			} catch (error) {
				opened = { ok: false, error: String(error?.code || error?.message || error) }
			}
			if (opened?.ok !== false && !this.lastProbe.dshRunning) {
				clearShutdownMarker(this.paths.shutdownMarkerFile)
				this.lifecycle.requestManualLaunch(now)
				if (this.started && !this.stopping) this.scheduleNextTick()
			}
			this.persistState()
			return { ok: opened?.ok !== false, ...(opened?.ok === false ? { error: opened.error } : {}), opened }
		}

		if (action === 'stop-dsh') {
			const pid = this.lastProbe.dshPid ?? this.lifecycle.snapshot(now).dshPid
			this.lifecycle.requestUserQuitDsh('ipc-stop-dsh')
			const stopped = await this.launcher.stopDsh({ pid, reason: 'ipc-stop-dsh' })
			if (stopped?.ok === false) {
				// DSH did not terminate (e.g. timeout): keep state honest and do not record a clean exit.
				this.lifecycle.cancelUserQuitRequest()
				clearShutdownMarker(this.paths.shutdownMarkerFile)
				this.logger.warn(`stop-dsh did not finish cleanly (${stopped.error ?? 'stop-failed'})`)
				this.persistState()
				return { ok: false, error: stopped.error ?? 'stop-failed', stopped }
			}
			this.lifecycle.onExit({ code: 0, pid, now: this.clock() })
			this.lastProbe = {
				dshRunning: false,
				dshPid: null,
				plugin: { healthy: false, reachable: false, port: this.bridgePort, deviceCount: 0, devices: [] },
			}
			await this.syncStandby()
			this.persistState()
			if (this.started && !this.stopping) this.scheduleNextTick()
			return { ok: true, stopped }
		}

		if (action === 'restart-dsh') {
			const pid = this.lastProbe.dshPid ?? this.lifecycle.snapshot(now).dshPid
			if (this.lastProbe.dshRunning || pid) {
				this.lifecycle.requestUserQuitDsh('ipc-restart-dsh')
				const stopped = await this.launcher.stopDsh({ pid, reason: 'ipc-restart-dsh' })
				if (stopped?.ok === false) {
					this.lifecycle.cancelUserQuitRequest()
					clearShutdownMarker(this.paths.shutdownMarkerFile)
					this.logger.warn(`restart-dsh aborted because stop failed (${stopped.error ?? 'stop-failed'})`)
					this.persistState()
					return { ok: false, error: stopped.error ?? 'stop-failed', stopped }
				}
			}
			clearShutdownMarker(this.paths.shutdownMarkerFile)
			this.lifecycle.requestManualLaunch(this.clock())
			const launched = await this.invokeLaunchDsh({ background: false, context: 'ipc-restart' })
			this.persistState()
			if (this.started && !this.stopping) this.scheduleNextTick()
			return { ok: launched?.ok !== false, ...(launched?.ok === false ? { error: launched.error } : {}), launched }
		}

		if (action === 'reset-breaker') {
			this.lifecycle.resetCircuitBreaker(now)
			this.persistState()
			if (this.started && !this.stopping) this.scheduleNextTick()
			return { ok: true, state: this.lifecycle.snapshot(now).state }
		}

		if (action === 'toggle-autostart') {
			const currentlyEnabled = await this.refreshAutostartStatus({ force: true })
			const targetEnabled = typeof body?.enabled === 'boolean' ? body.enabled : !currentlyEnabled
			try {
				if (targetEnabled) {
					const extraEnv = detectHostRuntimeEnv()
					const res = await this.autostart.install({
						nodePath: this.nodePath,
						cliPath: this.cliPath,
						daemonHome: this.paths.daemonHome,
						extraEnv,
						...(this.dshAppPath ? { appImagePath: this.dshAppPath } : {}),
						...((this.platform === 'darwin' || this.platform === 'linux') ? { load: false } : {}),
					})
					if (res?.ok === false) {
						const error = res.error ?? 'autostart-install-failed'
						this.logger.warn(`toggle-autostart enable failed (${error})`)
						this.persistState()
						return { ok: false, autostartEnabled: this.autostartEnabled, error }
					}
					this.autostartEnabled = true
					this.lastAutostartRefreshAt = this.clock()
				} else {
					const res = await this.autostart.uninstall({
						daemonHome: this.paths.daemonHome,
						...((this.platform === 'darwin' || this.platform === 'linux') ? { unload: false } : {}),
					})
					if (res?.ok === false) {
						const error = res.error ?? 'autostart-uninstall-failed'
						this.logger.warn(`toggle-autostart disable failed (${error})`)
						this.persistState()
						return { ok: false, autostartEnabled: this.autostartEnabled, error }
					}
					this.autostartEnabled = false
					this.lastAutostartRefreshAt = this.clock()
				}
				this.persistState()
				return { ok: true, autostartEnabled: this.autostartEnabled }
			} catch (error) {
				const message = String(error?.code || error?.message || error)
				this.logger.warn(`toggle-autostart failed (${message})`)
				this.persistState()
				return { ok: false, autostartEnabled: this.autostartEnabled, error: message }
			}
		}

		if (action === 'toggle-prevent-sleep') {
			const targetEnabled = typeof body?.enabled === 'boolean' ? body.enabled : !this.preventSleepOnAc
			this.preventSleepOnAc = targetEnabled
			this.persistConfig()
			const sleepGuard = this.sleepGuard
				? this.sleepGuard.setEnabled(targetEnabled)
				: this.sleepGuardSnapshot()
			this.persistState()
			return { ok: true, preventSleepOnAc: this.preventSleepOnAc, sleepGuard }
		}

		if (action === 'toggle-wake-reconnect') {
			const targetEnabled = typeof body?.enabled === 'boolean' ? body.enabled : !this.wakeReconnectEnabled
			this.wakeReconnectEnabled = targetEnabled
			this.persistConfig()
			if (this.started && !this.stopping) {
				if (targetEnabled) this.scheduleWakeWatchdog()
				else this.stopWakeWatchdog()
			}
			this.persistState()
			return { ok: true, wakeReconnectEnabled: this.wakeReconnectEnabled }
		}

		if (action === 'system-wake') {
			const source = typeof body?.source === 'string' && body.source.trim() ? body.source.trim() : 'ipc'
			return this.handleSystemWake({ source })
		}

		if (action === 'check-plugin-update') {
			const status = await this.pluginUpdater.checkForUpdate({ force: true })
			this.persistState()
			return {
				ok: status.state !== 'error',
				...(status.state === 'error' ? { error: status.error ?? status.errorCode ?? 'check-failed', errorCode: status.errorCode } : {}),
				pluginUpdate: status,
			}
		}

		if (action === 'apply-plugin-update') {
			if (body?.async === true) {
				void this.pluginUpdater.applyUpdate()
					.catch(error => {
						this.logger.warn(`async plugin update failed: ${error?.message ?? error}`)
					})
					.finally(() => {
						if (!this.stopping) this.persistState()
					})
				this.persistState()
				return {
					ok: true,
					accepted: true,
					pluginUpdate: this.pluginUpdater.snapshot(),
				}
			}
			const res = await this.pluginUpdater.applyUpdate()
			this.persistState()
			return {
				...res,
				pluginUpdate: this.pluginUpdater.snapshot(),
			}
		}

		if (action === 'release-standby') {
			this.launchCooldownUntil = Math.max(this.launchCooldownUntil, now + 15_000)
			await this.stopStandby()
			this.persistState()
			return { ok: true, released: true }
		}

		if (action === 'quit-daemon') {
			// Delay teardown slightly so the HTTP IPC response flushes cleanly first.
			setImmediate(() => {
				void this.stop({ reason: 'ipc-quit-daemon', writeMarker: true }).then(() => {
					this.onQuit?.(0)
				})
			})
			return { ok: true, state: DAEMON_STATES.STOPPING }
		}

		return { ok: false, error: 'unknown-action' }
	}

	async stop({ reason = 'daemon-stop', writeMarker = true } = {}) {
		if (this.stopping) return
		this.stopping = true
		this.lifecycle.requestDaemonStop(reason)
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = null
		}
		if (this.updateCheckTimer) {
			clearTimeout(this.updateCheckTimer)
			this.updateCheckTimer = null
		}
		if (this.updateCheckInterval) {
			clearInterval(this.updateCheckInterval)
			this.updateCheckInterval = null
		}
		if (this.wakeWatchdogTimer) {
			clearInterval(this.wakeWatchdogTimer)
			this.wakeWatchdogTimer = null
		}
		if (writeMarker) {
			writeShutdownMarker(this.paths.shutdownMarkerFile, { kind: 'daemon-stop', pid: process.pid, reason })
		}
		try { await this.sleepGuard?.stop?.() } catch { /* ignore */ }
		this.sleepGuard = null
		try { await this.stopStandby() } catch { /* ignore */ }
		try { await this.tray?.stop?.() } catch { /* ignore */ }
		this.tray = null
		try { await this.ipc?.close?.() } catch { /* ignore */ }
		this.ipc = null
		removeFileSafe(this.paths.stateFile)
		if (this.lockHeld) {
			releaseSingletonLock(this.paths.lockFile)
			this.lockHeld = false
		}
		this.logger.info(`daemon stopped cleanly (${reason})`)
	}
}
