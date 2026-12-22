import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { readJsonSafe, resolveProfileDataDirs, writeShutdownMarker } from './paths.js'

export const DEFAULT_BRIDGE_PORT = 48317
export const MAC_DSH_BUNDLE_ID = 'com.deepseek.dsh'
export const MAC_DSH_APP_NAME = 'DeepSeek Harness'
export const PID_VERIFY_CACHE_TTL_MS = 5 * 60_000

const defaultPidVerifyCache = new Map()

export function clearPidVerifyCache() {
	defaultPidVerifyCache.clear()
}

export function defaultIsPidAlive(pid) {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return error?.code === 'EPERM'
	}
}

export function resolveDshPathFromExecPath(execPath, platform = process.platform) {
	const raw = String(execPath ?? '').trim()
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

export function detectDshInstallation({
	platform = process.platform,
	env = process.env,
	home = homedir(),
	exists = existsSync,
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
	if (saved && exists(saved)) {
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
		const fromStatus = resolveDshPathFromExecPath(status?.execPath, platform)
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

import { fileURLToPath } from 'node:url'

const WIN_NATIVE_HELPER = fileURLToPath(new URL('./bin/narwal-tray-win32.exe', import.meta.url))
const DAEMON_CMD_PATTERN = /narwal-dsh-remote|daemon[\\/](?:daemon|cli)\.js/i

export function sanitizeGuiLaunchEnv(env = process.env) {
	const clean = { ...env }
	for (const key of Object.keys(clean)) {
		if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
			delete clean[key]
		}
	}
	return clean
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

	const isDaemonCommandLine = async (pid) => {
		if (!Number.isInteger(pid) || pid <= 0) return false
		if (pidVerifyCache) {
			const cached = pidVerifyCache.get(pid)
			if (cached && cached.platform === platform && (now - cached.verifiedAt) < pidVerifyCacheTtlMs) {
				return cached.isDaemon
			}
		}
		try {
			let stdout = ''
			if (platform === 'win32') {
				if (existsSync(WIN_NATIVE_HELPER)) {
					const res = await execFileAsync(runExecFile, WIN_NATIVE_HELPER, ['--pid-cmdline', '--pid', String(pid)])
					try {
						const parsed = JSON.parse(res.stdout)
						stdout = String(parsed?.commandLine ?? '')
					} catch {
						stdout = ''
					}
				} else {
					({ stdout } = await execFileAsync(runExecFile, 'powershell.exe', [
						'-NoProfile',
						'-NonInteractive',
						'-Command',
						`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
					]))
				}
			} else {
				({ stdout } = await execFileAsync(runExecFile, 'ps', ['-p', String(pid), '-o', 'args=']))
			}
			const isDaemon = DAEMON_CMD_PATTERN.test(stdout)
			if (pidVerifyCache) {
				pruneVerifyCache()
				pidVerifyCache.set(pid, { platform, isDaemon, verifiedAt: now })
			}
			return isDaemon
		} catch {
			return false
		}
	}

	// 1. Fast path: previously tracked PID (also guard against PID reuse by an Electron daemon).
	if (typeof expectedPid === 'number' && isCandidate(expectedPid) && checkAliveAndTrackCache(expectedPid)) {
		if (!(await isDaemonCommandLine(expectedPid))) {
			return { running: true, pid: expectedPid, source: 'tracked-pid' }
		}
	}

	// 2. Plugin status.json PID (also guard against PID reuse by an Electron daemon).
	if (statusFile) {
		const status = readJsonSafe(statusFile)
		const statusPid = Number(status?.pid)
		if (isCandidate(statusPid) && checkAliveAndTrackCache(statusPid) && !(await isDaemonCommandLine(statusPid))) {
			return { running: true, pid: statusPid, source: 'status-json' }
		}
	}

	// 3. OS process scan fallback
	if (platform === 'darwin') {
		try {
			const { stdout } = await execFileAsync(runExecFile, 'pgrep', ['-x', MAC_DSH_APP_NAME])
			const pids = stdout.split(/\s+/).map(v => Number(v)).filter(isCandidate)
			for (const pid of pids) {
				if (await isDaemonCommandLine(pid)) continue
				return { running: true, pid, source: 'pgrep' }
			}
		} catch { /* not running or pgrep unavailable */ }
	} else if (platform === 'win32') {
		try {
			const { stdout } = await execFileAsync(
				runExecFile,
				'tasklist',
				['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/FO', 'CSV', '/NH'],
			)
			for (const line of stdout.split(/\r?\n/)) {
				if (!/DeepSeek Harness\.exe/i.test(line)) continue
				const match = line.match(/"[^"]+","(\d+)"/)
				const pid = match ? Number(match[1]) : null
				if (pid !== null && !isCandidate(pid)) continue
				if (pid !== null && await isDaemonCommandLine(pid)) continue
				return { running: true, pid: isCandidate(pid) ? pid : null, source: 'tasklist' }
			}
		} catch { /* not running or tasklist unavailable */ }
	} else {
		try {
			const { stdout } = await execFileAsync(runExecFile, 'pgrep', ['-f', 'deepseek-harness|DeepSeek Harness'])
			const pids = stdout.split(/\s+/).map(v => Number(v)).filter(isCandidate)
			for (const pid of pids) {
				if (await isDaemonCommandLine(pid)) continue
				return { running: true, pid, source: 'pgrep' }
			}
		} catch { /* not running */ }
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
	spawnImpl = spawn,
	exists = existsSync,
	statusFile = null,
	persistedAppPath = null,
	onError = null,
	spawnTimeoutMs = 5_000,
} = {}) {
	const install = appPath ? { appPath, bundleId } : detectDshInstallation({ platform, exists, statusFile, persistedAppPath })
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
			env: sanitizeGuiLaunchEnv(env),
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
	markerFile = null,
	killImpl = (target, sig) => process.kill(target, sig),
	runExecFile = execFile,
	isPidAlive = defaultIsPidAlive,
	timeoutMs = 8000,
	reason = 'dsh-quit',
} = {}) {
	// Always write clean-stop marker BEFORE terminating so daemon never treats it as a crash.
	if (markerFile) {
		writeShutdownMarker(markerFile, { kind: 'dsh-quit', pid, reason })
	}

	let quitError = null
	if (platform === 'darwin') {
		try {
			await execFileAsync(runExecFile, 'osascript', ['-e', `tell application "${MAC_DSH_APP_NAME}" to quit`])
		} catch (error) {
			quitError = error
			if (pid) {
				try {
					killImpl(pid, 'SIGTERM')
					quitError = null
				} catch (killErr) {
					quitError = killErr
				}
			}
		}
	} else if (pid) {
		try { killImpl(pid, 'SIGTERM') } catch (error) { quitError = error }
	} else if (platform === 'win32') {
		try {
			if (existsSync(WIN_NATIVE_HELPER)) {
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

	if (!pid) {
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
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return { ok: true, waited: true, clean: true }
		await new Promise(resolve => setTimeout(resolve, 150))
	}
	return { ok: false, waited: true, clean: false, error: 'stop-timeout' }
}
