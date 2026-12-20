import { randomBytes } from 'node:crypto'
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	appendFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const SHUTDOWN_MARKER_TTL_MS = 120_000
export const MAX_LOG_BYTES = 512 * 1024

const WIN_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms) {
	try {
		Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
	} catch { /* ignore if unavailable */ }
}

function renameSyncWithRetry(from, to) {
	let lastError
	for (let attempt = 0; attempt < 6; attempt += 1) {
		try {
			renameSync(from, to)
			return
		} catch (error) {
			lastError = error
			if (process.platform !== 'win32' || !WIN_RENAME_RETRY_CODES.has(error?.code) || attempt === 5) {
				throw error
			}
			sleepSyncMs(15 * (attempt + 1))
		}
	}
	throw lastError
}

/**
 * Resolve Narwal daemon state paths from environment or explicit overrides.
 * Keeps compatibility with `index.js` (`NARWAL_PROFILE_HOME || DSH_HOME || ~/.dsh`).
 */
export function resolveDaemonPaths({ env = process.env, home = homedir() } = {}) {
	const profileHome = env.NARWAL_PROFILE_HOME || env.DSH_HOME || join(home, '.dsh')
	const pluginStatusDir = join(profileHome, 'narwal-server')
	const daemonHome = env.NARWAL_DAEMON_HOME || join(pluginStatusDir, 'daemon')
	return {
		profileHome,
		pluginStatusDir,
		pluginStatusFile: join(pluginStatusDir, 'status.json'),
		daemonHome,
		stateFile: join(daemonHome, 'daemon.json'),
		shutdownMarkerFile: join(daemonHome, 'shutdown-marker.json'),
		logFile: join(daemonHome, 'daemon.log'),
		binDir: join(daemonHome, 'bin'),
	}
}

export function ensureDir(dir, mode = 0o700) {
	mkdirSync(dir, { recursive: true, mode })
}

export function writeJsonAtomic(filePath, data, { mode = 0o600 } = {}) {
	ensureDir(dirname(filePath))
	const tmp = `${filePath}.${randomBytes(8).toString('hex')}.tmp`
	const fd = openSync(tmp, 'wx', mode)
	try {
		try {
			writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
		} finally {
			closeSync(fd)
		}
		renameSyncWithRetry(tmp, filePath)
	} finally {
		rmSync(tmp, { force: true })
	}
}

export function readJsonSafe(filePath) {
	try {
		if (!existsSync(filePath)) return null
		return JSON.parse(readFileSync(filePath, 'utf8'))
	} catch {
		return null
	}
}

export function removeFileSafe(filePath) {
	try {
		rmSync(filePath, { force: true })
	} catch { /* ignore */ }
}

/**
 * Clean-stop markers distinguish intentional user quits from crashes.
 * Kinds:
 *   - `user-quit`: explicit user quit via tray/CLI/IPC
 *   - `dsh-quit`: daemon requested DSH to stop cleanly
 *   - `daemon-stop`: daemon itself stopped cleanly
 *   - `plugin-dispose`: DSH ran plugin dispose hook during shutdown (or reload)
 */
export const CLEAN_SHUTDOWN_KINDS = new Set([
	'user-quit',
	'dsh-quit',
	'daemon-stop',
	'plugin-dispose',
])

export function writeShutdownMarker(markerFile, { kind = 'user-quit', pid = null, reason = '', now = Date.now() } = {}) {
	const safeKind = CLEAN_SHUTDOWN_KINDS.has(kind) ? kind : 'user-quit'
	const payload = {
		kind: safeKind,
		...(typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? { pid } : {}),
		...(reason ? { reason: String(reason).slice(0, 200) } : {}),
		at: new Date(now).toISOString(),
		atMs: now,
	}
	writeJsonAtomic(markerFile, payload)
	return payload
}

export function readShutdownMarker(markerFile) {
	const parsed = readJsonSafe(markerFile)
	if (!parsed || typeof parsed !== 'object') return null
	if (!CLEAN_SHUTDOWN_KINDS.has(parsed.kind)) return null
	const atMs = Number.isFinite(parsed.atMs)
		? parsed.atMs
		: (typeof parsed.at === 'string' ? Date.parse(parsed.at) : NaN)
	if (!Number.isFinite(atMs)) return null
	return {
		kind: parsed.kind,
		pid: typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
		reason: typeof parsed.reason === 'string' ? parsed.reason : '',
		at: typeof parsed.at === 'string' ? parsed.at : new Date(atMs).toISOString(),
		atMs,
	}
}

export function clearShutdownMarker(markerFile) {
	removeFileSafe(markerFile)
}

/**
 * Check whether a shutdown marker represents an intentional stop for `expectedPid`
 * (or a global user-quit/daemon-stop within `ttlMs`).
 */
export function isCleanShutdownMarkerValid(marker, {
	expectedPid = null,
	now = Date.now(),
	ttlMs = SHUTDOWN_MARKER_TTL_MS,
	requireRecent = true,
} = {}) {
	if (!marker || !CLEAN_SHUTDOWN_KINDS.has(marker.kind)) return false
	if (requireRecent && now - marker.atMs > ttlMs) return false
	if (marker.kind === 'plugin-dispose') {
		// Plugin dispose can also happen on hot-reload: caller must check PID match and non-liveness.
		if (expectedPid !== null && marker.pid !== null && marker.pid !== expectedPid) return false
		return true
	}
	// Explicit user-quit / dsh-quit / daemon-stop applies to matching PID or unspecified PID.
	if (expectedPid !== null && marker.pid !== null && marker.pid !== expectedPid) return false
	return true
}

export function createRotatingLogger(logFile, { maxBytes = MAX_LOG_BYTES, echo = false } = {}) {
	const write = (level, message) => {
		const line = `${new Date().toISOString()} [${level}] ${String(message).replace(/\r?\n/g, ' ')}\n`
		try {
			ensureDir(dirname(logFile))
			try {
				const st = statSync(logFile)
				if (st.size >= maxBytes) {
					const backup = `${logFile}.1`
					removeFileSafe(backup)
					renameSyncWithRetry(logFile, backup)
				}
			} catch { /* file does not exist yet */ }
			appendFileSync(logFile, line, { encoding: 'utf8', mode: 0o600 })
		} catch { /* logging must never crash daemon */ }
		if (echo) {
			try { process.stderr.write(`[narwal-daemon] ${line}`) } catch { /* ignore */ }
		}
	}
	return {
		info: msg => write('INFO', msg),
		warn: msg => write('WARN', msg),
		error: msg => write('ERROR', msg),
	}
}
