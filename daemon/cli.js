#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
	getAutostartStatus,
	installAutostart,
	uninstallAutostart,
} from './autostart.js'
import { NarwalDaemon } from './daemon.js'
import {
	DEFAULT_BRIDGE_PORT,
	detectDshInstallation,
	launchDsh,
	openDsh,
	probeDshProcess,
	probePluginHealth,
	readPersistedPairedDevices,
	stopDsh,
} from './dsh-launcher.js'
import { createIpcClient } from './ipc.js'
import { DAEMON_STATES } from './lifecycle.js'
import { readJsonSafe, resolveDaemonPaths, writeShutdownMarker } from './paths.js'
import { createPluginUpdater, resolveInstalledPluginDir } from './plugin-updater.js'
import { buildTrayModel, renderTrayStatusText } from './tray-model.js'
import { detectDefaultLocale, startTrayAdapter } from './tray.js'

const CLI_PATH = fileURLToPath(import.meta.url)

function parseArgs(argv) {
	const flags = new Map()
	const positional = []
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i]
		if (token === '--') {
			positional.push(...argv.slice(i + 1))
			break
		}
		if (token.startsWith('--')) {
			const eq = token.indexOf('=')
			if (eq !== -1) {
				flags.set(token.slice(2, eq), token.slice(eq + 1))
			} else {
				const next = argv[i + 1]
				if (next && !next.startsWith('--') && ['port', 'locale'].includes(token.slice(2))) {
					flags.set(token.slice(2), next)
					i += 1
				} else {
					flags.set(token.slice(2), true)
				}
			}
		} else {
			positional.push(token)
		}
	}
	return { command: positional[0] ?? 'status', args: positional.slice(1), flags }
}

function printJson(value) {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function printHelp() {
	process.stdout.write(`Usage: narwal-daemon <command> [options]

Commands:
  start [--foreground] [--no-tray] [--no-launch-dsh] [--port 48317]
  stop [--json]
  status [--json]
  install [--no-load] [--dry-run] [--json]
  uninstall [--dry-run] [--json]
  launch-dsh [--wait] [--port 48317] [--json]
  open-dsh
  restart-dsh
  check-update [--json]
  update-plugin [--json]
  tray [--print] [--json] [--locale zh|en]
  help
`)
}

async function cmdStart(flags, paths) {
	const port = Number(flags.get('port')) || DEFAULT_BRIDGE_PORT
	const foreground = flags.get('foreground') === true
	const enableTray = flags.get('no-tray') !== true
	const launchOnBoot = flags.get('no-launch-dsh') !== true
	const locale = typeof flags.get('locale') === 'string' ? flags.get('locale') : detectDefaultLocale()

	if (!foreground) {
		const childArgs = [CLI_PATH, 'start', '--foreground', '--port', String(port)]
		if (!enableTray) childArgs.push('--no-tray')
		if (!launchOnBoot) childArgs.push('--no-launch-dsh')
		if (flags.get('locale')) childArgs.push('--locale', locale)
		const child = spawn(process.execPath, childArgs, {
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
			env: { ...process.env, NARWAL_DAEMON_HOME: paths.daemonHome },
		})
		child.unref()
		printJson({ ok: true, mode: 'background', pid: child.pid ?? null, port })
		return 0
	}

	const daemon = new NarwalDaemon({
		paths,
		bridgePort: port,
		enableTray,
		launchOnBoot,
		locale,
		echoLogs: false,
		onQuit: code => process.exit(code),
	})

	const handleSignal = (sig) => {
		void daemon.stop({ reason: `signal:${sig}`, writeMarker: true }).then(() => process.exit(0))
	}
	process.on('SIGTERM', () => handleSignal('SIGTERM'))
	process.on('SIGINT', () => handleSignal('SIGINT'))

	await daemon.start()
	return 0
}

async function cmdStop(flags, paths) {
	const client = createIpcClient({ stateFile: paths.stateFile })
	const target = client.resolveTarget()
	if (target) {
		const res = await client.sendAction('quit-daemon')
		if (res.ok) {
			if (flags.get('json')) printJson({ ok: true, via: 'ipc' })
			else process.stdout.write('Narwal daemon stopped cleanly.\n')
			return 0
		}
	}

	const state = readJsonSafe(paths.stateFile)
	writeShutdownMarker(paths.shutdownMarkerFile, { kind: 'daemon-stop', pid: state?.pid ?? null, reason: 'cli-stop' })
	if (typeof state?.pid === 'number' && state.pid > 0) {
		try {
			process.kill(state.pid, 'SIGTERM')
			if (flags.get('json')) printJson({ ok: true, via: 'sigterm', pid: state.pid })
			else process.stdout.write(`Sent SIGTERM to Narwal daemon (pid ${state.pid}).\n`)
			return 0
		} catch { /* already gone */ }
	}
	if (flags.get('json')) printJson({ ok: true, via: 'noop', message: 'daemon-not-running' })
	else process.stdout.write('Narwal daemon is not running.\n')
	return 0
}

async function collectFallbackStatus(paths, port, locale) {
	const proc = await probeDshProcess({ statusFile: paths.pluginStatusFile })
	const plugin = proc.running
		? await probePluginHealth({ port, statusFile: paths.pluginStatusFile })
		: { healthy: false, reachable: false, port, deviceCount: 0, devices: [], pairedDevices: [] }
	const pairedDevices = (proc.running && plugin.healthy)
		? (Array.isArray(plugin.pairedDevices) ? plugin.pairedDevices : [])
		: readPersistedPairedDevices(paths.profileHome)
	const autostart = await getAutostartStatus()
	const installation = detectDshInstallation()
	const snapshot = {
		daemonRunning: false,
		daemonPid: null,
		dshRunning: proc.running,
		dshPid: proc.pid,
		plugin,
		pairedDevices,
		lifecycle: {
			state: proc.running ? DAEMON_STATES.RUNNING : DAEMON_STATES.DSH_STOPPED_CLEAN,
			crashesInWindow: 0,
			maxRestartsInWindow: 5,
		},
		autostart,
		autostartEnabled: Boolean(autostart?.installed),
		installation,
	}
	snapshot.tray = buildTrayModel(snapshot, { locale })
	return snapshot
}

async function cmdStatus(flags, paths) {
	const port = Number(flags.get('port')) || DEFAULT_BRIDGE_PORT
	const locale = typeof flags.get('locale') === 'string' ? flags.get('locale') : detectDefaultLocale()
	const client = createIpcClient({ stateFile: paths.stateFile })
	const ipcResp = await client.getStatus()
	const autostart = await getAutostartStatus()

	const status = ipcResp.ok
		? { daemonRunning: true, ...ipcResp.status, autostart }
		: await collectFallbackStatus(paths, port, locale)

	if (flags.get('json')) {
		printJson(status)
	} else {
		process.stdout.write(`${renderTrayStatusText(status.tray)}\n`)
		process.stdout.write(`  Daemon: ${status.daemonRunning ? `running (pid ${status.daemonPid})` : 'stopped'}\n`)
		process.stdout.write(`  Auto-start: ${autostart.installed ? 'installed' : 'not installed'}\n`)
	}
	return 0
}

async function cmdInstall(flags, paths) {
	const dryRun = flags.get('dry-run') === true
	const load = flags.get('no-load') !== true
	const result = await installAutostart({
		nodePath: process.execPath,
		cliPath: CLI_PATH,
		daemonHome: paths.daemonHome,
		load,
		dryRun,
	})
	if (flags.get('json')) printJson(result)
	else if (result.ok) process.stdout.write(`Auto-start installed (${result.platform}): ${result.plistPath || result.servicePath || result.desktopPath || result.vbsPath}\n`)
	else process.stderr.write(`Auto-start install failed: ${result.error}\n`)
	return result.ok ? 0 : 1
}

async function cmdUninstall(flags, paths) {
	const dryRun = flags.get('dry-run') === true
	const result = await uninstallAutostart({ dryRun, daemonHome: paths.daemonHome })
	if (flags.get('json')) printJson(result)
	else if (result.ok) process.stdout.write(`Auto-start uninstalled (${result.platform}).\n`)
	else process.stderr.write(`Auto-start uninstall failed: ${result.error}\n`)
	return result.ok ? 0 : 1
}

async function cmdLaunchDsh(flags, paths) {
	const port = Number(flags.get('port')) || DEFAULT_BRIDGE_PORT
	const client = createIpcClient({ stateFile: paths.stateFile })
	const ipcResp = await client.sendAction('start-dsh')
	const launchResult = ipcResp.ok || ipcResp.error !== 'daemon-not-running'
		? ipcResp
		: await launchDsh()
	if (launchResult?.ok === false) {
		if (flags.get('json')) printJson({ ok: false, error: launchResult.error ?? 'launch-failed', launched: launchResult })
		else process.stderr.write(`Failed to launch DeepSeek Harness: ${launchResult.error ?? 'launch-failed'}\n`)
		return 1
	}
	if (flags.get('wait')) {
		const deadline = Date.now() + 45_000
		while (Date.now() < deadline) {
			const health = await probePluginHealth({ port, statusFile: paths.pluginStatusFile })
			if (health.healthy) {
				if (flags.get('json')) printJson({ ok: true, launched: launchResult, health })
				else process.stdout.write(`DSH is running and Narwal plugin v${health.version ?? 'unknown'} is healthy.\n`)
				return 0
			}
			await new Promise(resolve => setTimeout(resolve, 1000))
		}
		if (flags.get('json')) printJson({ ok: false, error: 'health-wait-timeout', launched: launchResult })
		else process.stderr.write('Timed out waiting for Narwal plugin health.\n')
		return 1
	}
	if (flags.get('json')) printJson({ ok: true, launched: launchResult })
	else process.stdout.write('Launched DeepSeek Harness.\n')
	return 0
}

async function cmdSimpleIpcOrFallback(action, paths) {
	const client = createIpcClient({ stateFile: paths.stateFile })
	const ipcResp = await client.sendAction(action)
	if (ipcResp.ok) {
		printJson(ipcResp)
		return 0
	}
	if (action === 'open-dsh') {
		const res = await openDsh()
		printJson(res)
		return res?.ok === false ? 1 : 0
	}
	process.stderr.write(`Narwal daemon is not running; cannot execute ${action}.\n`)
	return 1
}

async function cmdCheckUpdate(flags, paths) {
	const client = createIpcClient({ stateFile: paths.stateFile, timeoutMs: 20_000 })
	const ipcResp = await client.sendAction('check-plugin-update')
	if (ipcResp.ok || ipcResp.error !== 'daemon-not-running') {
		const status = ipcResp.result?.pluginUpdate ?? null
		if (flags.get('json')) printJson(status ?? ipcResp)
		else if (status?.state === 'available') {
			process.stdout.write(`Update available: v${status.currentVersion} -> v${status.latestVersion}\n`)
		} else if (status?.state === 'up-to-date') {
			process.stdout.write(`Already up to date (v${status.currentVersion}).\n`)
		} else {
			process.stderr.write(`Update check failed (${status?.errorCode ?? ipcResp.error ?? 'unknown'}): ${status?.error ?? ipcResp.error ?? ''}\n`)
		}
		return ipcResp.ok ? 0 : 1
	}

	const updater = createPluginUpdater({
		pluginDir: resolveInstalledPluginDir(),
	})
	const status = await updater.checkForUpdate({ force: true })
	if (flags.get('json')) printJson(status)
	else if (status.state === 'available') {
		process.stdout.write(`Update available: v${status.currentVersion} -> v${status.latestVersion}\n`)
	} else if (status.state === 'up-to-date') {
		process.stdout.write(`Already up to date (v${status.currentVersion}).\n`)
	} else {
		process.stderr.write(`Update check failed (${status.errorCode ?? 'unknown'}): ${status.error ?? ''}\n`)
	}
	return status.state === 'error' ? 1 : 0
}

async function cmdUpdatePlugin(flags, paths) {
	const client = createIpcClient({ stateFile: paths.stateFile, timeoutMs: 90_000 })
	const ipcResp = await client.sendAction('apply-plugin-update')
	if (ipcResp.ok || ipcResp.error !== 'daemon-not-running') {
		const result = ipcResp.result ?? ipcResp
		if (flags.get('json')) printJson(result)
		else if (ipcResp.ok && result.alreadyLatest) {
			process.stdout.write(`Already up to date (v${result.version}).\n`)
		} else if (ipcResp.ok) {
			process.stdout.write(`Updated plugin from v${result.from} to v${result.to}.\n`)
		} else {
			process.stderr.write(`Plugin update failed (${result.errorCode ?? ipcResp.error ?? 'unknown'}): ${result.error ?? ipcResp.error ?? ''}\n`)
		}
		return ipcResp.ok ? 0 : 1
	}

	const updater = createPluginUpdater({
		pluginDir: resolveInstalledPluginDir(),
		isDshRunning: async () => (await probeDshProcess({ statusFile: paths.pluginStatusFile })).running,
		stopDsh: async () => {
			const proc = await probeDshProcess({ statusFile: paths.pluginStatusFile })
			return stopDsh({ pid: proc.pid, markerFile: paths.shutdownMarkerFile, reason: 'cli-plugin-update' })
		},
		restartDsh: async () => launchDsh({ background: true }),
	})
	const result = await updater.applyUpdate()
	if (flags.get('json')) printJson(result)
	else if (result.ok && result.alreadyLatest) {
		process.stdout.write(`Already up to date (v${result.version}).\n`)
	} else if (result.ok) {
		process.stdout.write(`Updated plugin from v${result.from} to v${result.to}.\n`)
	} else {
		process.stderr.write(`Plugin update failed (${result.errorCode ?? 'unknown'}): ${result.error ?? ''}\n`)
	}
	return result.ok ? 0 : 1
}

async function cmdTray(flags, paths) {
	const port = Number(flags.get('port')) || DEFAULT_BRIDGE_PORT
	const locale = typeof flags.get('locale') === 'string' ? flags.get('locale') : detectDefaultLocale()
	const client = createIpcClient({ stateFile: paths.stateFile })
	if (flags.get('print') || flags.get('json')) {
		const ipcResp = await client.getStatus()
		const status = ipcResp.ok ? ipcResp.status : await collectFallbackStatus(paths, port, locale)
		const model = buildTrayModel(status, { locale })
		if (flags.get('json')) printJson(model)
		else process.stdout.write(`${renderTrayStatusText(model)}\n`)
		return 0
	}
	const target = client.resolveTarget()
	if (!target) {
		process.stderr.write('Narwal daemon is not running. Start it first with `narwal-daemon start`.\n')
		return 1
	}
	const handle = await startTrayAdapter({
		binDir: paths.binDir,
		ipcUrl: target.url,
		ipcToken: target.token,
		locale,
	})
	if (!handle.active) {
		process.stderr.write(`Tray helper unavailable (${handle.reason}).\n`)
		return 1
	}
	process.stdout.write(`Tray helper started (pid ${handle.pid ?? 'unknown'}).\n`)
	return 0
}

async function main() {
	const { command, flags } = parseArgs(process.argv.slice(2))
	const paths = resolveDaemonPaths()

	switch (command) {
		case 'start': return cmdStart(flags, paths)
		case 'stop': return cmdStop(flags, paths)
		case 'status': return cmdStatus(flags, paths)
		case 'install': return cmdInstall(flags, paths)
		case 'uninstall': return cmdUninstall(flags, paths)
		case 'launch-dsh': return cmdLaunchDsh(flags, paths)
		case 'open-dsh': return cmdSimpleIpcOrFallback('open-dsh', paths)
		case 'restart-dsh': return cmdSimpleIpcOrFallback('restart-dsh', paths)
		case 'check-update': return cmdCheckUpdate(flags, paths)
		case 'update-plugin': return cmdUpdatePlugin(flags, paths)
		case 'tray': return cmdTray(flags, paths)
		case 'help':
		case '--help':
		case '-h':
			printHelp()
			return 0
		default:
			process.stderr.write(`Unknown command: ${command}\n`)
			printHelp()
			return 1
	}
}

main().then(
	code => { if (code) process.exitCode = code },
	error => {
		process.stderr.write(`${error?.stack ?? error}\n`)
		process.exitCode = 1
	},
)
