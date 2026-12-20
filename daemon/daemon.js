import {
	DEFAULT_BRIDGE_PORT,
	defaultIsPidAlive,
	launchDsh,
	openDsh,
	probeDshProcess,
	probePluginHealth,
	stopDsh,
} from './dsh-launcher.js'
import { createIpcServer } from './ipc.js'
import { createLifecycleMachine, DAEMON_STATES } from './lifecycle.js'
import {
	clearShutdownMarker,
	createRotatingLogger,
	ensureDir,
	readShutdownMarker,
	removeFileSafe,
	resolveDaemonPaths,
	writeJsonAtomic,
	writeShutdownMarker,
} from './paths.js'
import { buildTrayModel } from './tray-model.js'
import { detectDefaultLocale, startTrayAdapter } from './tray.js'

export function createDefaultLauncher({ paths, bridgePort = DEFAULT_BRIDGE_PORT, platform = process.platform } = {}) {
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
		launchDsh: ({ background = false } = {}) => launchDsh({ platform, background }),
		openDsh: () => openDsh({ platform }),
		stopDsh: ({ pid, reason = 'dsh-quit' } = {}) => stopDsh({
			platform,
			pid,
			markerFile: paths.shutdownMarkerFile,
			reason,
		}),
		isPidAlive: defaultIsPidAlive,
	}
}

export class NarwalDaemon {
	constructor(options = {}) {
		this.paths = options.paths ?? resolveDaemonPaths()
		this.platform = options.platform ?? process.platform
		this.bridgePort = Number(options.bridgePort) || DEFAULT_BRIDGE_PORT
		this.pollIntervalMs = Number(options.pollIntervalMs) || 3_000
		this.launchOnBoot = options.launchOnBoot ?? true
		this.enableTray = options.enableTray ?? true
		this.locale = options.locale ?? detectDefaultLocale()
		this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
		this.logger = options.logger ?? createRotatingLogger(this.paths.logFile, { echo: Boolean(options.echoLogs) })
		this.lifecycle = options.lifecycle ?? createLifecycleMachine(options.lifecycleOptions)
		this.launcher = options.launcher ?? createDefaultLauncher({
			paths: this.paths,
			bridgePort: this.bridgePort,
			platform: this.platform,
		})
		this.trayFactory = options.trayFactory ?? startTrayAdapter
		this.onQuit = typeof options.onQuit === 'function' ? options.onQuit : null

		this.ipc = null
		this.tray = null
		this.timer = null
		this.tickInFlight = false
		this.started = false
		this.stopping = false
		this.lastProbe = { dshRunning: false, dshPid: null, plugin: { healthy: false, deviceCount: 0, devices: [] } }
	}

	readEffectiveCleanMarker(expectedPid = null) {
		const marker = readShutdownMarker(this.paths.shutdownMarkerFile)
		if (!marker) return null
		// If a plugin-dispose marker was written while DSH PID is still alive,
		// it was a plugin reload rather than an intentional app quit.
		if (marker.kind === 'plugin-dispose' && marker.pid && this.launcher.isPidAlive(marker.pid)) {
			return null
		}
		if (expectedPid && marker.pid && marker.pid !== expectedPid) {
			return null
		}
		return marker
	}

	persistState() {
		const snap = this.snapshot()
		writeJsonAtomic(this.paths.stateFile, {
			pid: process.pid,
			state: snap.lifecycle.state,
			dshRunning: snap.dshRunning,
			dshPid: snap.dshPid,
			pluginHealthy: snap.plugin.healthy,
			bridgePort: this.bridgePort,
			ipcPort: this.ipc?.port ?? null,
			ipcToken: this.ipc?.token ?? null,
			trayActive: Boolean(this.tray?.active),
			updatedAt: new Date(this.clock()).toISOString(),
		})
	}

	snapshot() {
		const now = this.clock()
		const lifecycle = this.lifecycle.snapshot(now)
		const base = {
			daemonPid: process.pid,
			platform: this.platform,
			bridgePort: this.bridgePort,
			dshRunning: this.lastProbe.dshRunning,
			dshPid: this.lastProbe.dshPid ?? lifecycle.dshPid,
			plugin: this.lastProbe.plugin,
			lifecycle,
			tray: null,
			trayHelper: {
				active: Boolean(this.tray?.active),
				reason: this.tray?.reason ?? 'not-started',
				pid: this.tray?.pid ?? null,
			},
			updatedAt: new Date(now).toISOString(),
		}
		base.tray = buildTrayModel(base, { locale: this.locale, now })
		return base
	}

	async start() {
		if (this.started) return this.snapshot()
		ensureDir(this.paths.daemonHome)
		this.stopping = false

		this.ipc = await createIpcServer({
			getStatus: () => this.snapshot(),
			onAction: (action, body) => this.handleAction(action, body),
		})
		this.started = true
		this.persistState()
		this.logger.info(`daemon started (pid=${process.pid}, ipc=${this.ipc.url}, port=${this.bridgePort})`)

		// Perform initial boot probe & decision
		const now = this.clock()
		const proc = await this.launcher.probeProcess({ expectedPid: null })
		const plugin = proc.running
			? await this.launcher.probeHealth()
			: { healthy: false, reachable: false, port: this.bridgePort, deviceCount: 0, devices: [] }
		this.lastProbe = { dshRunning: proc.running, dshPid: proc.pid, plugin }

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
			try {
				this.launcher.launchDsh({ background: false })
			} catch (error) {
				this.logger.error(`boot launch-dsh failed: ${error?.message ?? error}`)
				this.lifecycle.onExit({ code: 1, now: this.clock() })
			}
		}

		this.tray = await this.trayFactory({
			platform: this.platform,
			binDir: this.paths.binDir,
			ipcUrl: this.ipc.url,
			ipcToken: this.ipc.token,
			locale: this.locale,
			enabled: this.enableTray,
			logger: this.logger,
		})

		this.persistState()
		this.timer = setInterval(() => {
			void this.tick()
		}, this.pollIntervalMs)
		this.timer.unref?.()
		return this.snapshot()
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

			const cleanMarker = proc.running ? null : this.readEffectiveCleanMarker(trackedPid)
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
				try {
					this.launcher.launchDsh({ background: true })
				} catch (error) {
					this.logger.error(`auto-restart launch failed: ${error?.message ?? error}`)
					this.lifecycle.onExit({ code: 1, now: this.clock() })
				}
			}

			this.persistState()
			return decision
		} catch (error) {
			this.logger.error(`monitor tick error: ${error?.message ?? error}`)
			return null
		} finally {
			this.tickInFlight = false
		}
	}

	async handleAction(action) {
		const now = this.clock()
		this.logger.info(`IPC action received: ${action}`)

		if (action === 'start-dsh') {
			clearShutdownMarker(this.paths.shutdownMarkerFile)
			this.lifecycle.requestManualLaunch(now)
			const launched = this.launcher.launchDsh({ background: false })
			this.persistState()
			return { ok: true, launched }
		}

		if (action === 'open-dsh') {
			const opened = this.launcher.openDsh()
			if (!this.lastProbe.dshRunning) {
				clearShutdownMarker(this.paths.shutdownMarkerFile)
				this.lifecycle.requestManualLaunch(now)
			}
			this.persistState()
			return { ok: true, opened }
		}

		if (action === 'stop-dsh') {
			const pid = this.lastProbe.dshPid ?? this.lifecycle.snapshot(now).dshPid
			this.lifecycle.requestUserQuitDsh('ipc-stop-dsh')
			const stopped = await this.launcher.stopDsh({ pid, reason: 'ipc-stop-dsh' })
			this.lifecycle.onExit({ code: 0, pid, now: this.clock() })
			this.lastProbe = {
				dshRunning: false,
				dshPid: null,
				plugin: { healthy: false, reachable: false, port: this.bridgePort, deviceCount: 0, devices: [] },
			}
			this.persistState()
			return { ok: stopped?.ok !== false, stopped }
		}

		if (action === 'restart-dsh') {
			const pid = this.lastProbe.dshPid ?? this.lifecycle.snapshot(now).dshPid
			if (this.lastProbe.dshRunning || pid) {
				this.lifecycle.requestUserQuitDsh('ipc-restart-dsh')
				await this.launcher.stopDsh({ pid, reason: 'ipc-restart-dsh' })
			}
			clearShutdownMarker(this.paths.shutdownMarkerFile)
			this.lifecycle.requestManualLaunch(this.clock())
			const launched = this.launcher.launchDsh({ background: false })
			this.persistState()
			return { ok: true, launched }
		}

		if (action === 'reset-breaker') {
			this.lifecycle.resetCircuitBreaker(now)
			this.persistState()
			return { ok: true, state: this.lifecycle.snapshot(now).state }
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
			clearInterval(this.timer)
			this.timer = null
		}
		if (writeMarker) {
			writeShutdownMarker(this.paths.shutdownMarkerFile, { kind: 'daemon-stop', pid: process.pid, reason })
		}
		try { await this.tray?.stop?.() } catch { /* ignore */ }
		this.tray = null
		try { await this.ipc?.close?.() } catch { /* ignore */ }
		this.ipc = null
		removeFileSafe(this.paths.stateFile)
		this.logger.info(`daemon stopped cleanly (${reason})`)
	}
}
