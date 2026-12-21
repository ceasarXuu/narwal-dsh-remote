import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DAEMON_DIR = fileURLToPath(new URL('./', import.meta.url))

export const MAC_LAUNCH_AGENT_LABEL = 'com.xuyutech.narwal.daemon'
export const WIN_TASK_NAME = 'NarwalDshDaemon'

export function resolveWindowsNativeHelper(baseDir = DAEMON_DIR) {
	return join(baseDir, 'bin', 'narwal-tray-win32.exe')
}

export function buildWindowsRegistryRunValue({
	helperPath,
	nodePath = 'node.exe',
	cliPath,
	daemonHome = '',
	extraEnv = {},
} = {}) {
	const mergedEnv = { ...detectHostRuntimeEnv(), ...extraEnv }
	const args = [`"${helperPath}"`, '--launch-daemon', '--node', `"${nodePath}"`, '--cli', `"${cliPath}"`]
	if (daemonHome) args.push('--daemon-home', `"${daemonHome}"`)
	if (mergedEnv.ELECTRON_RUN_AS_NODE === '1') args.push('--electron-node')
	return args.join(' ')
}

export function escapeXml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;')
}

export function escapeVbsString(value) {
	return String(value ?? '').replace(/"/g, '""')
}

export function escapePowerShellSingleQuoted(value) {
	return String(value ?? '').replace(/'/g, "''")
}

function defaultExecFile(runExecFile, cmd, args) {
	return new Promise((resolve, reject) => {
		runExecFile(cmd, args, { encoding: 'utf8', timeout: 8000, windowsHide: true }, (error, stdout, stderr) => {
			if (error) reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
			else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
		})
	})
}

export function getMacLaunchAgentPath({ home = homedir(), label = MAC_LAUNCH_AGENT_LABEL } = {}) {
	return join(home, 'Library', 'LaunchAgents', `${label}.plist`)
}

export function detectHostRuntimeEnv({ versions = process.versions, env = process.env } = {}) {
	if (versions?.electron || env?.ELECTRON_RUN_AS_NODE === '1') {
		return { ELECTRON_RUN_AS_NODE: '1' }
	}
	return {}
}

/**
 * Generate macOS LaunchAgent plist XML.
 * Uses `KeepAlive.SuccessfulExit = false` so launchd respawns the daemon after
 * an unexpected crash, while respecting intentional clean stops (exit code 0).
 */
export function generateMacLaunchAgentPlist({
	nodePath = process.execPath,
	cliPath,
	daemonHome,
	logPath,
	label = MAC_LAUNCH_AGENT_LABEL,
	runAtLoad = true,
	keepAliveOnCrash = true,
	throttleInterval = 10,
	pathEnv = process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
	extraEnv = {},
} = {}) {
	if (!cliPath) throw new Error('cliPath is required to generate LaunchAgent plist')
	const envEntries = {
		PATH: pathEnv,
		...detectHostRuntimeEnv(),
		...(daemonHome ? { NARWAL_DAEMON_HOME: daemonHome } : {}),
		...extraEnv,
	}
	const envXml = Object.entries(envEntries)
		.map(([k, v]) => `\t\t<key>${escapeXml(k)}</key>\n\t\t<string>${escapeXml(v)}</string>`)
		.join('\n')

	const keepAliveXml = keepAliveOnCrash
		? `\t<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>`
		: `\t<key>KeepAlive</key>\n\t<false/>`

	const stdoutLog = logPath || (daemonHome ? join(daemonHome, 'launchd-out.log') : '/tmp/narwal-daemon-out.log')
	const stderrLog = logPath || (daemonHome ? join(daemonHome, 'launchd-err.log') : '/tmp/narwal-daemon-err.log')

	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${escapeXml(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${escapeXml(nodePath)}</string>
\t\t<string>${escapeXml(cliPath)}</string>
\t\t<string>start</string>
\t\t<string>--foreground</string>
\t</array>
\t<key>RunAtLoad</key>
\t<${runAtLoad ? 'true' : 'false'}/>
${keepAliveXml}
\t<key>ThrottleInterval</key>
\t<integer>${Math.max(1, Math.floor(Number(throttleInterval) || 10))}</integer>
\t<key>ProcessType</key>
\t<string>Background</string>
\t<key>LowPriorityIO</key>
\t<true/>
\t<key>StandardOutPath</key>
\t<string>${escapeXml(stdoutLog)}</string>
\t<key>StandardErrorPath</key>
\t<string>${escapeXml(stderrLog)}</string>
\t<key>EnvironmentVariables</key>
\t<dict>
${envXml}
\t</dict>
</dict>
</plist>
`
}

export async function installMacLaunchAgent({
	home = homedir(),
	uid = typeof process.getuid === 'function' ? process.getuid() : 0,
	label = MAC_LAUNCH_AGENT_LABEL,
	plistOptions = {},
	load = true,
	dryRun = false,
	runExecFile = execFile,
} = {}) {
	const plistPath = getMacLaunchAgentPath({ home, label })
	const content = generateMacLaunchAgentPlist({ label, ...plistOptions })
	const domain = `gui/${uid}`
	const bootstrapArgs = ['bootstrap', domain, plistPath]
	const bootoutArgs = ['bootout', `${domain}/${label}`]

	if (dryRun) {
		return { ok: true, platform: 'darwin', dryRun: true, label, plistPath, content, commands: [['launchctl', ...bootstrapArgs]] }
	}

	mkdirSync(dirname(plistPath), { recursive: true })
	writeFileSync(plistPath, content, { encoding: 'utf8', mode: 0o644 })

	const commands = []
	if (load) {
		try {
			await defaultExecFile(runExecFile, 'launchctl', bootoutArgs)
		} catch { /* ignore when not yet loaded */ }
		await defaultExecFile(runExecFile, 'launchctl', bootstrapArgs)
		commands.push(['launchctl', ...bootstrapArgs])
	}
	return { ok: true, platform: 'darwin', label, plistPath, loaded: Boolean(load), commands }
}

export async function uninstallMacLaunchAgent({
	home = homedir(),
	uid = typeof process.getuid === 'function' ? process.getuid() : 0,
	label = MAC_LAUNCH_AGENT_LABEL,
	unload = true,
	dryRun = false,
	runExecFile = execFile,
} = {}) {
	const plistPath = getMacLaunchAgentPath({ home, label })
	const domain = `gui/${uid}`
	const bootoutArgs = ['bootout', `${domain}/${label}`]

	if (dryRun) {
		return { ok: true, platform: 'darwin', dryRun: true, label, plistPath, commands: [['launchctl', ...bootoutArgs]] }
	}

	let unloaded = false
	if (unload) {
		try {
			await defaultExecFile(runExecFile, 'launchctl', bootoutArgs)
			unloaded = true
		} catch { /* ignore if not currently loaded */ }
	}
	const existed = existsSync(plistPath)
	if (existed) rmSync(plistPath, { force: true })
	return { ok: true, platform: 'darwin', label, plistPath, removed: existed, unloaded }
}

export async function getMacLaunchAgentStatus({
	home = homedir(),
	uid = typeof process.getuid === 'function' ? process.getuid() : 0,
	label = MAC_LAUNCH_AGENT_LABEL,
	runExecFile = execFile,
} = {}) {
	const plistPath = getMacLaunchAgentPath({ home, label })
	const installed = existsSync(plistPath)
	let loaded = false
	try {
		await defaultExecFile(runExecFile, 'launchctl', ['print', `gui/${uid}/${label}`])
		loaded = true
	} catch { /* not loaded */ }
	return { platform: 'darwin', label, plistPath, installed, loaded }
}

/* ---------------- Windows Startup / Task Scheduler ---------------- */

export function getWindowsAutostartPaths({ appData = process.env.APPDATA || '', daemonHome = '' } = {}) {
	const startupDir = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
	return {
		startupDir,
		vbsPath: join(startupDir, 'NarwalDshDaemon.vbs'),
		ps1Path: join(daemonHome || startupDir, 'narwal-daemon-start.ps1'),
	}
}

/**
 * Hidden-window VBScript launcher so Windows login does not flash a console window.
 */
export function generateWindowsVbsLauncher({
	nodePath = 'node.exe',
	cliPath,
	daemonHome = '',
	extraEnv = {},
} = {}) {
	if (!cliPath) throw new Error('cliPath is required to generate Windows VBS launcher')
	const cmd = `"${nodePath}" "${cliPath}" start --foreground`
	const lines = [
		'Option Explicit',
		'Dim WshShell, Env',
		'Set WshShell = CreateObject("WScript.Shell")',
		'Set Env = WshShell.Environment("PROCESS")',
	]
	const mergedEnv = {
		...detectHostRuntimeEnv(),
		...(daemonHome ? { NARWAL_DAEMON_HOME: daemonHome } : {}),
		...extraEnv,
	}
	for (const [k, v] of Object.entries(mergedEnv)) {
		lines.push(`Env("${escapeVbsString(k)}") = "${escapeVbsString(v)}"`)
	}
	lines.push(`WshShell.Run "${escapeVbsString(cmd)}", 0, False`)
	return `${lines.join('\r\n')}\r\n`
}

export function generateWindowsPowerShellScript({
	nodePath = 'node.exe',
	cliPath,
	daemonHome = '',
	logPath = '',
	extraEnv = {},
} = {}) {
	if (!cliPath) throw new Error('cliPath is required to generate Windows PowerShell launcher')
	const lines = [
		"$ErrorActionPreference = 'Stop'",
	]
	const mergedEnv = {
		...detectHostRuntimeEnv(),
		...(daemonHome ? { NARWAL_DAEMON_HOME: daemonHome } : {}),
		...extraEnv,
	}
	for (const [k, v] of Object.entries(mergedEnv)) {
		lines.push(`$env:${k} = '${escapePowerShellSingleQuoted(v)}'`)
	}
	const argList = `'${escapePowerShellSingleQuoted(cliPath)}','start','--foreground'`
	const redirect = logPath
		? ` -RedirectStandardError '${escapePowerShellSingleQuoted(logPath)}'`
		: ''
	lines.push(
		`Start-Process -FilePath '${escapePowerShellSingleQuoted(nodePath)}' -ArgumentList ${argList} -WindowStyle Hidden${redirect}`,
	)
	return `${lines.join('\r\n')}\r\n`
}

export function generateWindowsSchtasksArgs({
	action = 'create',
	taskName = WIN_TASK_NAME,
	launcherPath,
} = {}) {
	if (action === 'create') {
		if (!launcherPath) throw new Error('launcherPath is required for schtasks create')
		const tr = launcherPath.toLowerCase().endsWith('.vbs')
			? `wscript.exe //B //NoLogo "${launcherPath}"`
			: `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launcherPath}"`
		return ['/Create', '/F', '/TN', taskName, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TR', tr]
	}
	if (action === 'delete') {
		return ['/Delete', '/F', '/TN', taskName]
	}
	if (action === 'query') {
		return ['/Query', '/TN', taskName]
	}
	throw new Error(`Unsupported schtasks action: ${action}`)
}

export async function installWindowsAutostart({
	appData = process.env.APPDATA || '',
	daemonHome = '',
	nodePath = 'node.exe',
	cliPath,
	mode = 'auto',
	taskName = WIN_TASK_NAME,
	extraEnv = {},
	dryRun = false,
	runExecFile = execFile,
	winNativeHelper = resolveWindowsNativeHelper(),
	exists = existsSync,
} = {}) {
	const paths = getWindowsAutostartPaths({ appData, daemonHome })
	const useRegistry = (mode === 'registry') || (mode === 'auto' && winNativeHelper && exists(winNativeHelper))
	if (useRegistry) {
		const runValue = buildWindowsRegistryRunValue({
			helperPath: winNativeHelper,
			nodePath,
			cliPath,
			daemonHome,
			extraEnv,
		})
		if (dryRun) {
			return {
				ok: true,
				platform: 'win32',
				dryRun: true,
				mode: 'registry',
				taskName,
				runValue,
				vbsPath: paths.vbsPath,
				ps1Path: paths.ps1Path,
				commands: [[winNativeHelper, '--autostart-set', '--name', taskName, '--value', runValue]],
			}
		}
		await defaultExecFile(runExecFile, winNativeHelper, ['--autostart-set', '--name', taskName, '--value', runValue])
		// Remove any legacy Startup folder VBS launcher so only one Run entry exists.
		if (existsSync(paths.vbsPath)) rmSync(paths.vbsPath, { force: true })
		return {
			ok: true,
			platform: 'win32',
			mode: 'registry',
			taskName,
			runValue,
			vbsPath: paths.vbsPath,
			ps1Path: paths.ps1Path,
			commands: [[winNativeHelper, '--autostart-set', '--name', taskName, '--value', runValue]],
		}
	}

	const vbsContent = generateWindowsVbsLauncher({ nodePath, cliPath, daemonHome, extraEnv })
	const ps1Content = generateWindowsPowerShellScript({
		nodePath,
		cliPath,
		daemonHome,
		logPath: daemonHome ? join(daemonHome, 'daemon-stderr.log') : '',
		extraEnv,
	})
	const effectiveMode = mode === 'auto' ? 'startup' : mode
	const taskLauncherPath = effectiveMode === 'startup' ? paths.vbsPath : paths.ps1Path
	const schtasksArgs = generateWindowsSchtasksArgs({ action: 'create', taskName, launcherPath: taskLauncherPath })

	if (dryRun) {
		return {
			ok: true,
			platform: 'win32',
			dryRun: true,
			mode: effectiveMode,
			taskName,
			vbsPath: paths.vbsPath,
			ps1Path: paths.ps1Path,
			vbsContent,
			ps1Content,
			commands: effectiveMode === 'startup' ? [] : [['schtasks.exe', ...schtasksArgs]],
		}
	}

	const commands = []
	if (effectiveMode === 'startup') {
		mkdirSync(dirname(paths.vbsPath), { recursive: true })
		writeFileSync(paths.vbsPath, vbsContent, 'utf8')
		return {
			ok: true,
			platform: 'win32',
			mode: 'startup',
			taskName,
			vbsPath: paths.vbsPath,
			ps1Path: paths.ps1Path,
			commands,
		}
	}

	mkdirSync(dirname(paths.ps1Path), { recursive: true })
	writeFileSync(paths.ps1Path, ps1Content, 'utf8')

	if (effectiveMode === 'task') {
		await defaultExecFile(runExecFile, 'schtasks.exe', schtasksArgs)
		commands.push(['schtasks.exe', ...schtasksArgs])
		// Ensure no duplicate Startup folder launcher remains active.
		if (existsSync(paths.vbsPath)) rmSync(paths.vbsPath, { force: true })
		return {
			ok: true,
			platform: 'win32',
			mode: 'task',
			taskName,
			vbsPath: paths.vbsPath,
			ps1Path: paths.ps1Path,
			commands,
		}
	}

	throw new Error(`Unsupported Windows autostart mode: ${mode}`)
}

export async function uninstallWindowsAutostart({
	appData = process.env.APPDATA || '',
	daemonHome = '',
	mode = 'auto',
	taskName = WIN_TASK_NAME,
	dryRun = false,
	runExecFile = execFile,
	winNativeHelper = resolveWindowsNativeHelper(),
	exists = existsSync,
} = {}) {
	const paths = getWindowsAutostartPaths({ appData, daemonHome })
	const useRegistry = (mode === 'registry') || (mode === 'auto' && winNativeHelper && exists(winNativeHelper))
	const useTaskScheduler = mode === 'task'
	const schtasksArgs = generateWindowsSchtasksArgs({ action: 'delete', taskName })

	if (dryRun) {
		return {
			ok: true,
			platform: 'win32',
			dryRun: true,
			taskName,
			vbsPath: paths.vbsPath,
			ps1Path: paths.ps1Path,
			commands: useRegistry
				? [[winNativeHelper, '--autostart-remove', '--name', taskName]]
				: (useTaskScheduler ? [['schtasks.exe', ...schtasksArgs]] : []),
		}
	}

	let deleteError = null
	if (useRegistry) {
		try {
			await defaultExecFile(runExecFile, winNativeHelper, ['--autostart-remove', '--name', taskName])
		} catch (error) {
			deleteError = String(error?.stderr || error?.message || error || 'registry-delete-failed').trim()
		}
	}
	if (useTaskScheduler) {
		try {
			await defaultExecFile(runExecFile, 'schtasks.exe', schtasksArgs)
		} catch (error) {
			const detail = `${error?.stderr ?? ''} ${error?.stdout ?? ''} ${error?.message ?? ''}`.trim()
			const notFound = /cannot find|not found|does not exist|找不到|指定的文件/i.test(detail)
			if (!notFound) {
				let taskStillExists = true
				try {
					await defaultExecFile(runExecFile, 'schtasks.exe', generateWindowsSchtasksArgs({ action: 'query', taskName }))
				} catch {
					taskStillExists = false
				}
				if (taskStillExists) {
					deleteError = detail || 'schtasks-delete-failed'
				}
			}
		}
	}
	const removedVbs = existsSync(paths.vbsPath)
	const removedPs1 = existsSync(paths.ps1Path)
	if (removedVbs) rmSync(paths.vbsPath, { force: true })
	if (removedPs1) rmSync(paths.ps1Path, { force: true })
	if (deleteError) {
		return {
			ok: false,
			platform: 'win32',
			taskName,
			error: deleteError,
			removedVbs,
			removedPs1,
		}
	}
	return { ok: true, platform: 'win32', taskName, removedVbs, removedPs1 }
}

export async function getWindowsAutostartStatus({
	appData = process.env.APPDATA || '',
	daemonHome = '',
	mode = 'auto',
	taskName = WIN_TASK_NAME,
	runExecFile = execFile,
	winNativeHelper = resolveWindowsNativeHelper(),
	exists = existsSync,
} = {}) {
	const paths = getWindowsAutostartPaths({ appData, daemonHome })
	const startupInstalled = existsSync(paths.vbsPath)
	let registryInstalled = false
	const useRegistry = (mode === 'registry') || (mode === 'auto' && winNativeHelper && exists(winNativeHelper))
	if (useRegistry) {
		try {
			const { stdout } = await defaultExecFile(runExecFile, winNativeHelper, ['--autostart-status', '--name', taskName])
			const parsed = JSON.parse(stdout)
			registryInstalled = Boolean(parsed?.installed)
		} catch { /* registry helper unavailable */ }
	}
	let taskInstalled = false
	if (mode === 'task') {
		try {
			await defaultExecFile(runExecFile, 'schtasks.exe', generateWindowsSchtasksArgs({ action: 'query', taskName }))
			taskInstalled = true
		} catch { /* not registered */ }
	}
	return {
		platform: 'win32',
		taskName,
		vbsPath: paths.vbsPath,
		installed: registryInstalled || startupInstalled || taskInstalled,
		loaded: registryInstalled || startupInstalled || taskInstalled,
		registryInstalled,
		startupInstalled,
		taskInstalled,
	}
}

/* ---------------- Cross-platform Dispatch ---------------- */

export async function installAutostart({ platform = process.platform, ...opts } = {}) {
	if (platform === 'darwin') {
		const { home, uid, label, load, dryRun, runExecFile, nodePath, cliPath, daemonHome, logPath, pathEnv, extraEnv } = opts
		return installMacLaunchAgent({
			home,
			uid,
			label,
			load,
			dryRun,
			runExecFile,
			plistOptions: { nodePath, cliPath, daemonHome, logPath, pathEnv, extraEnv },
		})
	}
	if (platform === 'win32') {
		return installWindowsAutostart(opts)
	}
	return { ok: false, platform, error: 'unsupported-platform' }
}

export async function uninstallAutostart({ platform = process.platform, ...opts } = {}) {
	if (platform === 'darwin') return uninstallMacLaunchAgent(opts)
	if (platform === 'win32') return uninstallWindowsAutostart(opts)
	return { ok: false, platform, error: 'unsupported-platform' }
}

export async function getAutostartStatus({ platform = process.platform, ...opts } = {}) {
	if (platform === 'darwin') return getMacLaunchAgentStatus(opts)
	if (platform === 'win32') return getWindowsAutostartStatus(opts)
	return { platform, installed: false, loaded: false, unsupported: true }
}

export function readInstalledAutostartHint(plistPath) {
	try {
		if (!existsSync(plistPath)) return null
		return readFileSync(plistPath, 'utf8')
	} catch {
		return null
	}
}
