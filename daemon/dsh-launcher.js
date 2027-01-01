import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultPidAlive, readJsonSafe, resolveProfileDataDirs, writeShutdownMarker } from './paths.js'

export const DEFAULT_BRIDGE_PORT = 48317
export const MAC_DSH_BUNDLE_ID = 'com.deepseek.dsh'
export const MAC_DSH_APP_NAME = 'DeepSeek Harness'
export const PID_VERIFY_CACHE_TTL_MS = 5 * 60_000
export const LINUX_GUI_ENV_KEYS = Object.freeze([
	'DISPLAY',
	'WAYLAND_DISPLAY',
	'XDG_RUNTIME_DIR',
	'DBUS_SESSION_BUS_ADDRESS',
	'XAUTHORITY',
	'XDG_SESSION_TYPE',
])
const APPIMAGE_MOUNT_RE = /^\/tmp\/\.mount_[^/]+(?:\/|$)/
const LINUX_DSH_BASENAME_RE = /^(?:deepseek[\s_-]*harness(?:\.appimage)?|dsh)$/i
const LINUX_APPIMAGE_FILE_RE = /deepseek[\s_-]*harness.*\.appimage$/i
const LINUX_DESKTOP_FILE_RE = /(?:deepseek[\s_-]*harness|com\.deepseek\.dsh).*\.desktop$/i
const ELECTRON_SUBPROCESS_FLAG_RE = /^--type=(?:renderer|gpu-process|utility|zygote|crashpad-handler|broker|ppapi)\b/i

const defaultPidVerifyCache = new Map()

export function clearPidVerifyCache() {
	defaultPidVerifyCache.clear()
}

export function defaultIsPidAlive(pid, options) {
	return defaultPidAlive(pid, options)
}

export function resolveDshPathFromExecPath(execPath, platform = process.platform, { appImage = null } = {}) {
	const raw = String(execPath ?? '').trim()
	if (platform === 'linux') {
		const cleanAppImage = String(appImage ?? '').trim()
		if (cleanAppImage && !APPIMAGE_MOUNT_RE.test(cleanAppImage)) {
			return cleanAppImage
		}
		if (!raw || APPIMAGE_MOUNT_RE.test(raw) || /\/node$/i.test(raw)) return null
		return LINUX_DSH_BASENAME_RE.test(posix.basename(raw)) ? raw : null
	}
	if (!raw) return null
	if (platform === 'win32') {
		return /deepseek\s*harness\.exe$/i.test(raw) ? raw : null
	}
	if (platform === 'darwin') {
		const idx = raw.indexOf('.app/Contents/')
		if (idx > 0) {
			const bundle = raw.slice(0, idx + 4)
			return /deepseek\s*harness\.app$/i.test(bundle) ? bundle : null
		}
		return null
	}
	return null
}

function tokenizeDesktopExecLine(execValue) {
	const tokens = []
	let i = 0
	const len = execValue.length
	while (i < len) {
		while (i < len && /\s/.test(execValue[i])) i += 1
		if (i >= len) break
		let token = ''
		let quote = null
		while (i < len) {
			const ch = execValue[i]
			if (quote) {
				if (ch === '\\' && quote === '"' && i + 1 < len) {
					token += execValue[i + 1]
					i += 2
				} else if (ch === quote) {
					quote = null
					i += 1
				} else {
					token += ch
					i += 1
				}
			} else if (ch === '"' || ch === "'") {
				quote = ch
				i += 1
			} else if (ch === '\\' && i + 1 < len) {
				token += execValue[i + 1]
				i += 2
			} else if (/\s/.test(ch)) {
				break
			} else {
				token += ch
				i += 1
			}
		}
		if (token) tokens.push(token)
	}
	return tokens
}

function parseDesktopExecPath(content) {
	let inDesktopEntry = false
	for (const rawLine of String(content ?? '').split(/\r?\n/)) {
		const line = rawLine.trim()
		if (!line || line.startsWith('#')) continue
		if (line.startsWith('[') && line.endsWith(']')) {
			inDesktopEntry = line === '[Desktop Entry]'
			continue
		}
		if (!inDesktopEntry || !line.startsWith('Exec=')) continue
		const execValue = line.slice('Exec='.length).trim()
		if (!execValue) return null
		const tokens = tokenizeDesktopExecLine(execValue)
		let idx = 0
		if (tokens[idx] === '/usr/bin/env' || tokens[idx] === 'env') {
			idx += 1
			while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
				idx += 1
			}
		}
		const token = (tokens[idx] || '').replace(/%[fFuUdDnNickvm]/g, '').trim()
		return token || null
	}
	return null
}

export function backfillLinuxGuiEnv(env = {}, {
	fallbackGuiEnv = null,
	exists = existsSync,
	uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
	const result = { ...env }
	if (fallbackGuiEnv && typeof fallbackGuiEnv === 'object') {
		for (const key of LINUX_GUI_ENV_KEYS) {
			if (String(result[key] ?? '').trim()) continue
			const fallbackValue = typeof fallbackGuiEnv[key] === 'string' ? fallbackGuiEnv[key].trim() : ''
			if (fallbackValue) result[key] = fallbackValue
		}
	}
	if (uid !== null && Number.isInteger(uid) && uid >= 0) {
		const runtimeDir = `/run/user/${uid}`
		if (!String(result.XDG_RUNTIME_DIR ?? '').trim() && exists(runtimeDir)) {
			result.XDG_RUNTIME_DIR = runtimeDir
		}
		const busPath = `${runtimeDir}/bus`
		if (!String(result.DBUS_SESSION_BUS_ADDRESS ?? '').trim() && exists(busPath)) {
			result.DBUS_SESSION_BUS_ADDRESS = `unix:path=${busPath}`
		}
	}
	return result
}

export function detectDshInstallation({
	platform = process.platform,
	env = process.env,
	home = homedir(),
	exists = existsSync,
	readdir = readdirSync,
	readFile = readFileSync,
	stat = statSync,
	statusFile = null,
	persistedAppPath = null,
} = {}) {
	const override = String(env.DSH_APP_PATH ?? '').trim()
	if (override) {
		return {
			platform,
			found: exists(override),
			appPath: override,
			bundleId: platform === 'darwin' ? MAC_DSH_BUNDLE_ID : null,
			source: 'env:DSH_APP_PATH',
		}
	}

	const saved = String(persistedAppPath ?? '').trim()
	if (saved && !(platform === 'linux' && APPIMAGE_MOUNT_RE.test(saved)) && exists(saved)) {
		return {
			platform,
			found: true,
			appPath: saved,
			bundleId: platform === 'darwin' ? MAC_DSH_BUNDLE_ID : null,
			source: 'persisted',
		}
	}

	if (statusFile) {
		const status = readJsonSafe(statusFile)
		const fromStatus = resolveDshPathFromExecPath(status?.execPath, platform, { appImage: status?.appImage })
		if (fromStatus && exists(fromStatus)) {
			return {
				platform,
				found: true,
				appPath: fromStatus,
				bundleId: platform === 'darwin' ? MAC_DSH_BUNDLE_ID : null,
				source: 'status-file',
			}
		}
	}

	if (platform === 'darwin') {
		const candidates = [
			posix.join('/Applications', `${MAC_DSH_APP_NAME}.app`),
			posix.join(home, 'Applications', `${MAC_DSH_APP_NAME}.app`),
		]
		for (const candidate of candidates) {
			if (exists(candidate)) {
				return { platform, found: true, appPath: candidate, bundleId: MAC_DSH_BUNDLE_ID, source: 'applications' }
			}
		}
		return { platform, found: false, appPath: candidates[0], bundleId: MAC_DSH_BUNDLE_ID, source: 'default-missing' }
	}

	if (platform === 'win32') {
		const localAppData = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local')
		const programFiles = env.ProgramFiles || 'C:\\Program Files'
		const candidates = [
			win32.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
			win32.join(programFiles, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
		]
		for (const candidate of candidates) {
			if (exists(candidate)) {
				return { platform, found: true, appPath: candidate, bundleId: null, source: 'program-files' }
			}
		}
		return { platform, found: false, appPath: candidates[0], bundleId: null, source: 'default-missing' }
	}

	// Tier 4: env.APPIMAGE if pointing to a persistent DeepSeek Harness AppImage
	const envAppImage = String(env.APPIMAGE ?? '').trim()
	if (
		envAppImage
		&& !APPIMAGE_MOUNT_RE.test(envAppImage)
		&& /deepseek[\s_-]*harness/i.test(posix.basename(envAppImage))
		&& exists(envAppImage)
	) {
		return { platform, found: true, appPath: envAppImage, bundleId: null, source: 'env:APPIMAGE' }
	}

	// Tier 5: Official DSH Linux symlink
	const launchSymlink = posix.join(home, '.local', 'share', 'deepseek-harness', 'launch')
	if (exists(launchSymlink)) {
		return { platform, found: true, appPath: launchSymlink, bundleId: null, source: 'dsh-launch-symlink' }
	}

	// Tier 6: XDG .desktop entries
	const desktopDirs = [
		posix.join(home, '.local', 'share', 'applications'),
		'/usr/local/share/applications',
		'/usr/share/applications',
	]
	for (const dir of desktopDirs) {
		let entries
		try {
			entries = readdir(dir)
		} catch {
			continue
		}
		for (const entry of entries) {
			const name = String(entry)
			if (!LINUX_DESKTOP_FILE_RE.test(name)) continue
			try {
				const execTarget = parseDesktopExecPath(readFile(posix.join(dir, name), 'utf8'))
				if (execTarget && !APPIMAGE_MOUNT_RE.test(execTarget) && exists(execTarget)) {
					return { platform, found: true, appPath: execTarget, bundleId: null, source: 'desktop-entry' }
				}
			} catch { /* unreadable desktop file */ }
		}
	}

	// Tier 7: AppImage scan (newest mtime first)
	const appImageDirs = [
		posix.join(home, 'Applications'),
		posix.join(home, 'Desktop'),
		posix.join(home, '.local', 'bin'),
	]
	const foundAppImages = []
	for (const dir of appImageDirs) {
		let entries
		try {
			entries = readdir(dir)
		} catch {
			continue
		}
		for (const entry of entries) {
			const name = String(entry)
			if (!LINUX_APPIMAGE_FILE_RE.test(name)) continue
			const fullPath = posix.join(dir, name)
			if (!exists(fullPath)) continue
			let mtimeMs = 0
			try {
				mtimeMs = Number(stat(fullPath)?.mtimeMs) || 0
			} catch { /* ignore stat failure */ }
			foundAppImages.push({ fullPath, mtimeMs })
		}
	}
	if (foundAppImages.length > 0) {
		foundAppImages.sort((a, b) => b.mtimeMs - a.mtimeMs)
		return { platform, found: true, appPath: foundAppImages[0].fullPath, bundleId: null, source: 'appimage' }
	}

	// Tier 8: System desktop binaries
	const desktopBinaries = [
		'/opt/DeepSeek Harness/deepseek-harness',
		'/usr/lib/deepseek-harness/deepseek-harness',
		'/usr/bin/deepseek-harness',
		'/usr/local/bin/deepseek-harness',
	]
	for (const candidate of desktopBinaries) {
		if (exists(candidate)) {
			return { platform, found: true, appPath: candidate, bundleId: null, source: 'applications' }
		}
	}

	// Tier 9: CLI fallback
	const linuxCandidates = [
		posix.join(home, '.local', 'bin', 'dsh'),
		'/usr/local/bin/dsh',
		'/usr/bin/dsh',
	]
	for (const candidate of linuxCandidates) {
		if (exists(candidate)) {
			return { platform, found: true, appPath: candidate, bundleId: null, source: 'path' }
		}
	}
	return { platform, found: false, appPath: 'dsh', bundleId: null, source: 'default-missing' }
}

function execFileAsync(runExecFile, cmd, args, options = {}) {
	return new Promise((resolve, reject) => {
		runExecFile(cmd, args, { encoding: 'utf8', timeout: 4000, windowsHide: true, ...options }, (error, stdout, stderr) => {
			if (error) reject(Object.assign(error, { stdout, stderr }))
			else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
		})
	})
}

const WIN_NATIVE_HELPER = fileURLToPath(new URL('./bin/narwal-tray-win32.exe', import.meta.url))
const DAEMON_CMD_PATTERN = /narwal-dsh-remote|narwal-tray-linux|appimagelauncher|daemon[\\/](?:daemon|cli)\.js/i
const WIN_DSH_SUBPROCESS_PATTERN = /--type=(?:renderer|gpu-process|utility|zygote|crashpad-handler|broker|ppapi)\b|dsh-desktop-host|dsh-subprocess-local/i

async function readWin32PidCommandLine(pid, { runExecFile = execFile, exists = existsSync } = {}) {
	if (exists(WIN_NATIVE_HELPER)) {
		const res = await execFileAsync(runExecFile, WIN_NATIVE_HELPER, ['--pid-cmdline', '--pid', String(pid)])
		try {
			const parsed = JSON.parse(res.stdout)
			return String(parsed?.commandLine ?? '')
		} catch {
			return ''
		}
	}
	const { stdout } = await execFileAsync(runExecFile, 'powershell.exe', [
		'-NoProfile',
		'-NonInteractive',
		'-Command',
		`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
	])
	return stdout
}

async function listWin32DshProcesses({
	selfPid = process.pid,
	runExecFile = execFile,
	exists = existsSync,
	inspectPid = null,
} = {}) {
	const { stdout } = await execFileAsync(
		runExecFile,
		'tasklist',
		['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/FO', 'CSV', '/NH'],
	)
	const mainPids = []
	const subPids = []
	const seen = new Set()
	for (const line of stdout.split(/\r?\n/)) {
		if (!/DeepSeek Harness\.exe/i.test(line)) continue
		const match = line.match(/"[^"]+","(\d+)"/)
		const pid = match ? Number(match[1]) : null
		if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid || seen.has(pid)) continue
		seen.add(pid)
		let info
		if (typeof inspectPid === 'function') {
			info = await inspectPid(pid)
		} else {
			let cmdline = ''
			try {
				cmdline = await readWin32PidCommandLine(pid, { runExecFile, exists })
			} catch {
				cmdline = ''
			}
			info = {
				isDaemon: DAEMON_CMD_PATTERN.test(cmdline),
				isSubprocess: WIN_DSH_SUBPROCESS_PATTERN.test(cmdline),
			}
		}
		if (info.isDaemon) continue
		if (info.isSubprocess) subPids.push(pid)
		else mainPids.push(pid)
	}
	return { mainPids, subPids }
}

export function sanitizeGuiLaunchEnv(env = process.env, {
	platform = process.platform,
	fallbackGuiEnv = null,
	exists = existsSync,
	uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
	const clean = { ...env }
	for (const key of Object.keys(clean)) {
		const upper = key.toUpperCase()
		if (upper === 'ELECTRON_RUN_AS_NODE') {
			delete clean[key]
			continue
		}
		if (platform === 'linux' && (upper === 'APPDIR' || upper === 'APPIMAGE' || upper === 'ARGV0' || upper === 'OWD')) {
			delete clean[key]
		}
	}
	if (platform === 'linux') {
		if (typeof clean.LD_LIBRARY_PATH === 'string') {
			const filtered = clean.LD_LIBRARY_PATH
				.split(':')
				.filter(entry => entry && !APPIMAGE_MOUNT_RE.test(entry))
			if (filtered.length > 0) clean.LD_LIBRARY_PATH = filtered.join(':')
			else delete clean.LD_LIBRARY_PATH
		}
		clean.APPIMAGELAUNCHER_DISABLE = clean.APPIMAGELAUNCHER_DISABLE || '1'
		return backfillLinuxGuiEnv(clean, { fallbackGuiEnv, exists, uid })
	}
	return clean
}

function readLinuxProcStatInfo(procDir, pid, readFile) {
	try {
		const statText = String(readFile(posix.join(procDir, String(pid), 'stat'), 'utf8'))
		const closeIdx = statText.lastIndexOf(') ')
		if (closeIdx === -1) return null
		const rest = statText.slice(closeIdx + 2).trim().split(/\s+/)
		return {
			state: rest[0] || '',
			ppid: Number(rest[1]) || 0,
		}
	} catch {
		return null
	}
}

function readLinuxProcArgv(procDir, pid, readFile) {
	try {
		const raw = readFile(posix.join(procDir, String(pid), 'cmdline'))
		const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
		return text.split('\0').filter(Boolean)
	} catch {
		return []
	}
}

export async function probeDshProcess({
	platform = process.platform,
	statusFile,
	expectedPid = null,
	selfPid = process.pid,
	isPidAlive = defaultIsPidAlive,
	runExecFile = execFile,
	pidVerifyCache = defaultPidVerifyCache,
	pidVerifyCacheTtlMs = PID_VERIFY_CACHE_TTL_MS,
	procDir = '/proc',
	readdir = readdirSync,
	readFile = readFileSync,
	now = Date.now(),
} = {}) {
	// Never mistake the daemon itself (e.g. running under Electron with ELECTRON_RUN_AS_NODE=1) for DSH.
	const isCandidate = pid => Number.isInteger(pid) && pid > 0 && pid !== selfPid

	const pruneVerifyCache = () => {
		if (!pidVerifyCache || pidVerifyCache.size <= 64) return
		for (const [cachedPid, entry] of pidVerifyCache.entries()) {
			if (!entry || entry.platform !== platform || (now - entry.verifiedAt) >= pidVerifyCacheTtlMs) {
				pidVerifyCache.delete(cachedPid)
			}
		}
	}

	const checkAliveAndTrackCache = (pid) => {
		const alive = isPidAlive(pid)
		if (!alive && pidVerifyCache) {
			pidVerifyCache.delete(pid)
		}
		return alive
	}

	const inspectPidCommandLine = async (pid) => {
		if (!Number.isInteger(pid) || pid <= 0) return { isDaemon: false, isSubprocess: false }
		if (pidVerifyCache) {
			const cached = pidVerifyCache.get(pid)
			if (cached && cached.platform === platform && (now - cached.verifiedAt) < pidVerifyCacheTtlMs) {
				return {
					isDaemon: Boolean(cached.isDaemon),
					isSubprocess: Boolean(cached.isSubprocess),
				}
			}
		}
		try {
			let stdout = ''
			if (platform === 'win32') {
				stdout = await readWin32PidCommandLine(pid, { runExecFile })
			} else {
				({ stdout } = await execFileAsync(runExecFile, 'ps', ['-p', String(pid), '-o', 'args=']))
			}
			const isDaemon = DAEMON_CMD_PATTERN.test(stdout)
			const isSubprocess = platform === 'win32' ? WIN_DSH_SUBPROCESS_PATTERN.test(stdout) : false
			if (pidVerifyCache) {
				pruneVerifyCache()
				pidVerifyCache.set(pid, { platform, isDaemon, isSubprocess, verifiedAt: now })
			}
			return { isDaemon, isSubprocess }
		} catch {
			return { isDaemon: false, isSubprocess: false }
		}
	}

	let winFallbackSubprocess = null

	// 1. Fast path: previously tracked PID (also guard against PID reuse by an Electron daemon).
	if (typeof expectedPid === 'number' && isCandidate(expectedPid) && checkAliveAndTrackCache(expectedPid)) {
		const info = await inspectPidCommandLine(expectedPid)
		if (!info.isDaemon) {
			if (platform !== 'win32' || !info.isSubprocess) {
				return { running: true, pid: expectedPid, source: 'tracked-pid' }
			}
			winFallbackSubprocess = { pid: expectedPid, source: 'tracked-pid' }
		}
	}

	// 2. Plugin status.json PID (also guard against PID reuse by an Electron daemon).
	if (statusFile) {
		const status = readJsonSafe(statusFile)
		const statusPid = Number(status?.pid)
		if (isCandidate(statusPid) && checkAliveAndTrackCache(statusPid)) {
			const info = await inspectPidCommandLine(statusPid)
			if (!info.isDaemon) {
				if (platform === 'linux') {
					let cursor = statusPid
					for (let hop = 0; hop < 4; hop += 1) {
						const statInfo = readLinuxProcStatInfo(procDir, cursor, readFile)
						if (!statInfo || !isCandidate(statInfo.ppid)) break
						const parentInfo = readLinuxProcStatInfo(procDir, statInfo.ppid, readFile)
						if (!parentInfo || parentInfo.state === 'Z') break
						const parentArgv = readLinuxProcArgv(procDir, statInfo.ppid, readFile)
						if (
							parentArgv.length > 0
							&& !DAEMON_CMD_PATTERN.test(parentArgv.join(' '))
							&& !parentArgv.some(arg => ELECTRON_SUBPROCESS_FLAG_RE.test(arg))
							&& LINUX_DSH_BASENAME_RE.test(posix.basename(parentArgv[0]))
							&& checkAliveAndTrackCache(statInfo.ppid)
						) {
							return { running: true, pid: statInfo.ppid, source: 'status-json-parent' }
						}
						cursor = statInfo.ppid
					}
				}
				if (platform !== 'win32' || !info.isSubprocess) {
					return { running: true, pid: statusPid, source: 'status-json' }
				}
				if (!winFallbackSubprocess) {
					winFallbackSubprocess = { pid: statusPid, source: 'status-json' }
				}
			}
		}
	}

	// 3. OS process scan fallback
	if (platform === 'darwin') {
		try {
			const { stdout } = await execFileAsync(runExecFile, 'pgrep', ['-x', MAC_DSH_APP_NAME])
			const pids = stdout.split(/\s+/).map(v => Number(v)).filter(isCandidate)
			for (const pid of pids) {
				if ((await inspectPidCommandLine(pid)).isDaemon) continue
				return { running: true, pid, source: 'pgrep' }
			}
		} catch { /* not running or pgrep unavailable */ }
	} else if (platform === 'win32') {
		try {
			const { mainPids, subPids } = await listWin32DshProcesses({
				selfPid,
				runExecFile,
				inspectPid: inspectPidCommandLine,
			})
			if (mainPids.length > 0) {
				return { running: true, pid: mainPids[0], source: 'tasklist' }
			}
			if (subPids.length > 0) {
				return { running: true, pid: subPids[0], source: 'tasklist' }
			}
		} catch { /* not running or tasklist unavailable */ }
		if (winFallbackSubprocess) {
			return { running: true, pid: winFallbackSubprocess.pid, source: winFallbackSubprocess.source }
		}
	} else {
		let scannedProc = false
		try {
			const entries = readdir(procDir)
			scannedProc = true
			for (const entry of entries) {
				const name = String(entry)
				if (!/^\d+$/.test(name)) continue
				const pid = Number(name)
				if (!isCandidate(pid)) continue
				const info = readLinuxProcStatInfo(procDir, pid, readFile)
				if (info && info.state === 'Z') continue
				const argv = readLinuxProcArgv(procDir, pid, readFile)
				if (argv.length === 0) continue
				if (DAEMON_CMD_PATTERN.test(argv.join(' '))) continue
				if (argv.some(arg => ELECTRON_SUBPROCESS_FLAG_RE.test(arg))) continue
				if (!LINUX_DSH_BASENAME_RE.test(posix.basename(argv[0]))) continue
				return { running: true, pid, source: 'proc' }
			}
		} catch { /* /proc unavailable, fall back to ps */ }
		if (!scannedProc) {
			try {
				const { stdout } = await execFileAsync(runExecFile, 'ps', ['-eo', 'pid=,args='])
				for (const rawLine of stdout.split(/\r?\n/)) {
					const match = /^\s*(\d+)\s+(.+)$/.exec(rawLine)
					if (!match) continue
					const pid = Number(match[1])
					const argsText = match[2]
					if (!isCandidate(pid)) continue
					if (DAEMON_CMD_PATTERN.test(argsText)) continue
					const tokens = argsText.split(/\s+/).filter(Boolean)
					if (tokens.some(arg => ELECTRON_SUBPROCESS_FLAG_RE.test(arg))) continue
					if (!LINUX_DSH_BASENAME_RE.test(posix.basename(tokens[0]))) continue
					return { running: true, pid, source: 'ps' }
				}
			} catch { /* not running */ }
		}
	}

	return { running: false, pid: null, source: 'none' }
}

function sanitizePairedDevice(entry) {
	if (!entry || typeof entry !== 'object') return null
	const id = typeof entry.id === 'string' ? entry.id.trim() : ''
	if (!id) return null
	const connected = Boolean(entry.connected)
	const connectionMode = !connected
		? 'offline'
		: (entry.connectionMode === 'relay' ? 'relay' : 'lan')
	const label = typeof entry.label === 'string' && entry.label.trim()
		? entry.label.trim().slice(0, 80)
		: id
	const connectedAt = connected && Number.isFinite(entry.connectedAt) ? entry.connectedAt : null
	return { id, label, connected, connectionMode, connectedAt }
}

/**
 * Read-only fallback that lists paired mobile devices from v2 pairings.json and
 * v1 tokens.json when DSH is stopped. Never returns secrets, tokens, or deviceIds.
 */
export function readPersistedPairedDevices(profileDir) {
	if (typeof profileDir !== 'string' || !profileDir) return []
	const seen = new Set()
	const devices = []
	const pushOffline = (id, label) => {
		const cleanId = typeof id === 'string' ? id.trim() : ''
		if (!cleanId || seen.has(cleanId)) return
		seen.add(cleanId)
		const cleanLabel = typeof label === 'string' && label.trim()
			? label.trim().slice(0, 80)
			: cleanId
		devices.push({
			id: cleanId,
			label: cleanLabel,
			connected: false,
			connectionMode: 'offline',
			connectedAt: null,
		})
	}

	const dataDirs = resolveProfileDataDirs(profileDir)
	for (const dataDir of dataDirs) {
		const pairings = readJsonSafe(join(dataDir, 'relay-v2', 'pairings.json'))
		if (Array.isArray(pairings?.records)) {
			for (const record of pairings.records) {
				if (!record || typeof record !== 'object') continue
				if (typeof record.phoneKey !== 'string' || !record.phoneKey) continue
				pushOffline(record.id, record.label)
			}
		}
	}

	for (const dataDir of dataDirs) {
		const tokenData = readJsonSafe(join(dataDir, 'tokens.json'))
		if (Array.isArray(tokenData?.tokens)) {
			for (const token of tokenData.tokens) {
				if (!token || typeof token !== 'object') continue
				if (typeof token.deviceId !== 'string' || !token.deviceId) continue
				pushOffline(token.id, token.label)
			}
		}
	}

	return devices
}

export async function probePluginHealth({
	port = DEFAULT_BRIDGE_PORT,
	statusFile = null,
	fetchImpl = globalThis.fetch,
	timeoutMs = 2500,
} = {}) {
	const status = statusFile ? readJsonSafe(statusFile) : null
	if (typeof fetchImpl !== 'function') {
		return {
			healthy: Boolean(status?.ok),
			reachable: false,
			port,
			version: status?.version ?? null,
			deviceName: null,
			deviceCount: 0,
			devices: [],
			pairedDevices: [],
			encryptedPairing: null,
			dshVersion: null,
			update: status?.update ?? null,
		}
	}

	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const response = await fetchImpl(`http://127.0.0.1:${port}/stats`, {
			method: 'GET',
			headers: { accept: 'application/json' },
			signal: controller.signal,
		})
		if (!response.ok) {
			return {
				healthy: false,
				reachable: true,
				httpStatus: response.status,
				port,
				version: status?.version ?? null,
				deviceName: null,
				deviceCount: 0,
				devices: [],
				pairedDevices: [],
				encryptedPairing: null,
				dshVersion: null,
				update: status?.update ?? null,
			}
		}
		const payload = await response.json()
		const devices = Array.isArray(payload?.devices) ? payload.devices : []
		const pairedDevices = Array.isArray(payload?.pairedDevices)
			? payload.pairedDevices.map(sanitizePairedDevice).filter(Boolean)
			: []
		return {
			healthy: true,
			reachable: true,
			port: Number(payload?.port) || port,
			version: typeof payload?.version === 'string' ? payload.version : (status?.version ?? null),
			deviceName: typeof payload?.deviceName === 'string' ? payload.deviceName : null,
			deviceCount: devices.length,
			devices,
			pairedDevices,
			pairedTokens: Number.isFinite(payload?.tokens) ? payload.tokens : null,
			encryptedPairing: typeof payload?.encryptedPairing === 'boolean' ? payload.encryptedPairing : null,
			dshVersion: typeof payload?.compat?.dshVersion === 'string' ? payload.compat.dshVersion : null,
			update: status?.update ?? null,
		}
	} catch (error) {
		return {
			healthy: false,
			reachable: false,
			error: String(error?.name === 'AbortError' ? 'timeout' : (error?.message ?? error)),
			port,
			version: status?.version ?? null,
			deviceName: null,
			deviceCount: 0,
			devices: [],
			pairedDevices: [],
			encryptedPairing: null,
			dshVersion: null,
			update: status?.update ?? null,
		}
	} finally {
		clearTimeout(timer)
	}
}

export async function notifyPluginWake({
	port = DEFAULT_BRIDGE_PORT,
	fetchImpl = globalThis.fetch,
	timeoutMs = 3_000,
	source = 'system-wake',
} = {}) {
	if (typeof fetchImpl !== 'function') {
		return { ok: false, error: 'fetch-unavailable' }
	}
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	timer.unref?.()
	try {
		const response = await fetchImpl(`http://127.0.0.1:${port}/daemon/system-wake`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body: JSON.stringify({ source }),
			signal: controller.signal,
		})
		if (!response.ok) {
			await response.body?.cancel?.().catch(() => {})
			return { ok: false, httpStatus: response.status, error: `http-${response.status}` }
		}
		const payload = await response.json().catch(() => ({}))
		return { ok: true, ...(payload && typeof payload === 'object' ? payload : {}) }
	} catch (error) {
		return {
			ok: false,
			error: String(error?.name === 'AbortError' ? 'timeout' : (error?.message ?? error)),
		}
	} finally {
		clearTimeout(timer)
	}
}

export function buildLaunchCommand({ platform = process.platform, appPath, bundleId = MAC_DSH_BUNDLE_ID, background = false } = {}) {
	if (platform === 'darwin') {
		const args = []
		if (background) args.push('-g')
		if (appPath) args.push('-a', appPath)
		else args.push('-b', bundleId)
		return { command: 'open', args }
	}
	if (platform === 'win32') {
		return { command: appPath || 'DeepSeek Harness.exe', args: [] }
	}
	return { command: appPath || 'dsh', args: [] }
}

export async function launchDsh({
	platform = process.platform,
	appPath = null,
	bundleId = MAC_DSH_BUNDLE_ID,
	background = false,
	env = process.env,
	fallbackGuiEnv = null,
	spawnImpl = spawn,
	exists = existsSync,
	statusFile = null,
	persistedAppPath = null,
	onError = null,
	spawnTimeoutMs = 5_000,
} = {}) {
	const install = appPath ? { appPath, bundleId } : detectDshInstallation({ platform, env, exists, statusFile, persistedAppPath })
	const { command, args } = buildLaunchCommand({
		platform,
		appPath: install.appPath,
		bundleId: install.bundleId ?? bundleId,
		background,
	})

	// Fail fast with structured error when a concrete executable/bundle path is missing.
	if (platform === 'darwin' && install.appPath && !exists(install.appPath)) {
		return { ok: false, error: 'executable-not-found', command, args, appPath: install.appPath, pid: null }
	}
	if (platform !== 'darwin' && command && (command.includes('/') || command.includes('\\')) && !exists(command)) {
		return { ok: false, error: 'executable-not-found', command, args, appPath: install.appPath, pid: null }
	}

	let child
	try {
		child = spawnImpl(command, args, {
			detached: true,
			stdio: 'ignore',
			windowsHide: false,
			env: sanitizeGuiLaunchEnv(env, { platform, fallbackGuiEnv, exists }),
		})
	} catch (error) {
		const message = String(error?.code || error?.message || error)
		onError?.(error)
		return { ok: false, error: message, command, args, pid: null }
	}

	if (!child || typeof child.once !== 'function') {
		child?.unref?.()
		return { ok: true, command, args, pid: typeof child?.pid === 'number' ? child.pid : null }
	}

	// Wait for 'spawn' vs 'error' before unref/returning so async ENOENT/EACCES
	// returns { ok: false, error } cleanly instead of false success.
	return new Promise(resolve => {
		let settled = false
		let timer = null
		const finish = (result) => {
			if (settled) return
			settled = true
			if (timer) clearTimeout(timer)
			child.removeListener?.('spawn', onSpawn)
			child.removeListener?.('error', onSpawnError)
			resolve(result)
		}
		const onSpawn = () => {
			child.unref?.()
			finish({ ok: true, command, args, pid: typeof child.pid === 'number' ? child.pid : null })
		}
		const onSpawnError = (error) => {
			onError?.(error)
			finish({
				ok: false,
				error: String(error?.code || error?.message || error),
				command,
				args,
				pid: null,
			})
		}
		child.once('spawn', onSpawn)
		child.once('error', onSpawnError)
		// If a fake/stub process already has a numeric pid and never emits 'spawn', avoid hanging forever.
		timer = setTimeout(() => {
			if (typeof child.pid === 'number' && child.pid > 0) onSpawn()
			else onSpawnError(Object.assign(new Error('spawn-timeout'), { code: 'ETIMEDOUT' }))
		}, spawnTimeoutMs)
		timer.unref?.()
	})
}

export function openDsh(options = {}) {
	return launchDsh({ ...options, background: false })
}

export async function stopDsh({
	platform = process.platform,
	pid = null,
	selfPid = process.pid,
	markerFile = null,
	statusFile = null,
	probeProcess = probeDshProcess,
	killImpl = (target, sig) => process.kill(target, sig),
	runExecFile = execFile,
	isPidAlive = defaultIsPidAlive,
	exists = existsSync,
	timeoutMs = 8000,
	reason = 'dsh-quit',
} = {}) {
	let targetPid = pid
	if (platform === 'linux' && !targetPid && typeof probeProcess === 'function') {
		try {
			const probed = await probeProcess({ platform: 'linux', statusFile, isPidAlive, runExecFile })
			if (probed?.running && Number.isInteger(probed.pid) && probed.pid > 0) {
				targetPid = probed.pid
			}
		} catch { /* ignore probe failure */ }
	}

	let winMainPids = []
	let winSubPids = []
	if (platform === 'win32') {
		try {
			const discovered = await listWin32DshProcesses({ selfPid, runExecFile, exists })
			winMainPids = discovered.mainPids
			winSubPids = discovered.subPids
			if (!targetPid && winMainPids.length > 0) {
				targetPid = winMainPids[0]
			} else if (!targetPid && winSubPids.length > 0) {
				targetPid = winSubPids[0]
			}
		} catch { /* fall through to explicit pid or legacy fallback */ }
	}

	// Always write clean-stop marker BEFORE terminating so daemon never treats it as a crash.
	if (markerFile) {
		writeShutdownMarker(markerFile, { kind: 'dsh-quit', pid: targetPid, reason })
	}

	if (platform === 'win32' && (winMainPids.length > 0 || winSubPids.length > 0 || targetPid)) {
		const trackedPids = new Set([...winMainPids, ...winSubPids])
		if (trackedPids.size === 0 && Number.isInteger(targetPid) && targetPid > 0 && targetPid !== selfPid) {
			trackedPids.add(targetPid)
		}
		const hasNativeHelper = exists(WIN_NATIVE_HELPER)
		const gracefulTargets = winMainPids.length > 0 ? winMainPids : [...trackedPids]
		for (const p of gracefulTargets) {
			try {
				if (hasNativeHelper) {
					await execFileAsync(runExecFile, WIN_NATIVE_HELPER, ['--stop-process', '--pid', String(p)])
				} else {
					killImpl(p, 'SIGTERM')
				}
			} catch { /* ignore individual stop errors; loop below verifies exit */ }
		}

		const gracefulMs = Math.min(timeoutMs, 6000)
		const deadline = Date.now() + gracefulMs
		while (Date.now() < deadline) {
			const remaining = [...trackedPids].filter(p => isPidAlive(p))
			if (remaining.length === 0) return { ok: true, waited: true, clean: true }
			await new Promise(resolve => setTimeout(resolve, 150))
		}

		// Force-stop ONLY verified non-daemon DSH PIDs that lingered past graceful shutdown.
		let remaining = [...trackedPids].filter(p => isPidAlive(p))
		for (const p of remaining) {
			try {
				if (hasNativeHelper) {
					await execFileAsync(runExecFile, WIN_NATIVE_HELPER, ['--stop-process', '--pid', String(p), '--force'])
				} else {
					killImpl(p, 'SIGTERM')
				}
			} catch { /* ignore */ }
		}
		const killDeadline = Date.now() + 2000
		while (Date.now() < killDeadline) {
			remaining = [...trackedPids].filter(p => isPidAlive(p))
			if (remaining.length === 0) return { ok: true, waited: true, clean: false, forcedKill: true }
			await new Promise(resolve => setTimeout(resolve, 100))
		}
		return { ok: false, waited: true, clean: false, error: 'stop-timeout' }
	}

	let quitError = null
	if (platform === 'darwin') {
		try {
			await execFileAsync(runExecFile, 'osascript', ['-e', `tell application "${MAC_DSH_APP_NAME}" to quit`])
		} catch (error) {
			quitError = error
			if (targetPid) {
				try {
					killImpl(targetPid, 'SIGTERM')
					quitError = null
				} catch (killErr) {
					quitError = killErr
				}
			}
		}
	} else if (targetPid) {
		try {
			killImpl(targetPid, 'SIGTERM')
		} catch (error) {
			if (error?.code === 'ESRCH') {
				return { ok: true, waited: false, clean: true }
			}
			quitError = error
		}
	} else if (platform === 'win32') {
		try {
			if (exists(WIN_NATIVE_HELPER)) {
				await execFileAsync(runExecFile, WIN_NATIVE_HELPER, ['--stop-process', '--name', 'DeepSeek Harness.exe'])
			} else {
				await execFileAsync(runExecFile, 'taskkill', ['/IM', 'DeepSeek Harness.exe'])
			}
		} catch (error) {
			quitError = error
		}
	} else {
		quitError = new Error('no-pid-to-stop')
	}

	if (!targetPid) {
		if (quitError) {
			return {
				ok: false,
				waited: false,
				clean: false,
				error: String(quitError?.code || quitError?.message || quitError || 'stop-failed'),
			}
		}
		return { ok: true, waited: false }
	}
	const gracefulMs = platform === 'linux' ? Math.min(timeoutMs, 6000) : timeoutMs
	const deadline = Date.now() + gracefulMs
	while (Date.now() < deadline) {
		if (!isPidAlive(targetPid)) return { ok: true, waited: true, clean: true }
		await new Promise(resolve => setTimeout(resolve, 150))
	}
	if (platform === 'linux') {
		try {
			killImpl(targetPid, 'SIGKILL')
		} catch (error) {
			if (error?.code === 'ESRCH') return { ok: true, waited: true, clean: true }
		}
		const killDeadline = Date.now() + 2000
		while (Date.now() < killDeadline) {
			if (!isPidAlive(targetPid)) return { ok: true, waited: true, clean: false, forcedKill: true }
			await new Promise(resolve => setTimeout(resolve, 100))
		}
	}
	return { ok: false, waited: true, clean: false, error: 'stop-timeout' }
}
