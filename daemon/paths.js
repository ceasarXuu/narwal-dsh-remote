import { randomBytes } from 'node:crypto'
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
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
		configFile: join(daemonHome, 'config.json'),
		stateFile: join(daemonHome, 'daemon.json'),
		lockFile: join(daemonHome, 'daemon.lock'),
		shutdownMarkerFile: join(daemonHome, 'shutdown-marker.json'),
		logFile: join(daemonHome, 'daemon.log'),
		binDir: join(daemonHome, 'bin'),
	}
}

/**
 * Resolve candidate Narwal server data directories for a given `profileDir`.
 * Supports:
 * 1. Explicit profile home (e.g. `~/.dsh/profiles/desktop` -> `.../narwal-server`)
 * 2. DSH root home with default `desktop` profile (`~/.dsh/profiles/desktop/narwal-server`)
 * 3. Any other DSH profile under `~/.dsh/profiles/<name>/narwal-server` (sorted)
 * 4. Legacy / fixture layout where `relay-v2/` sits directly under `profileDir`
 */
export function resolveProfileDataDirs(profileDir) {
	if (!profileDir || typeof profileDir !== 'string') return []
	const seen = new Set()
	const dirs = []
	const pushIfDir = (candidate) => {
		if (!candidate || seen.has(candidate)) return
		try {
			if (!existsSync(candidate) || !statSync(candidate).isDirectory()) return
		} catch {
			return
		}
		seen.add(candidate)
		dirs.push(candidate)
	}

	pushIfDir(join(profileDir, 'narwal-server'))
	pushIfDir(join(profileDir, 'profiles', 'desktop', 'narwal-server'))

	const profilesDir = join(profileDir, 'profiles')
	try {
		if (existsSync(profilesDir) && statSync(profilesDir).isDirectory()) {
			const entries = readdirSync(profilesDir, { withFileTypes: true })
				.filter(entry => entry.isDirectory() && entry.name !== 'desktop')
				.map(entry => entry.name)
				.sort()
			for (const name of entries) {
				pushIfDir(join(profilesDir, name, 'narwal-server'))
			}
		}
	} catch { /* ignore unreadable profiles dir */ }

	pushIfDir(profileDir)
	return dirs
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

export function defaultPidAlive(pid, { platform = process.platform, readFile = readFileSync } = {}) {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
	try {
		process.kill(pid, 0)
	} catch (error) {
		return error?.code === 'EPERM'
	}
	if (platform === 'linux') {
		try {
			const stat = readFile(`/proc/${pid}/stat`, 'utf8')
			const closeIdx = stat.lastIndexOf(') ')
			if (closeIdx !== -1 && stat.slice(closeIdx + 2, closeIdx + 3) === 'Z') {
				return false
			}
		} catch { /* ignore unreadable /proc entry */ }
	}
	return true
}

/**
 * Acquire an atomic singleton lock file for the daemon process.
 * Recovers automatically from stale locks left by a dead process.
 */
function readReapToken(reapFile) {
	const parsed = readJsonSafe(reapFile)
	return typeof parsed?.token === 'string' && parsed.token ? parsed.token : null
}

export function ownsReapLock(reapFile, token) {
	if (!reapFile || !token) return false
	return readReapToken(reapFile) === token
}

export function releaseReapLock(reapFile, token) {
	if (!ownsReapLock(reapFile, token)) return false
	removeFileSafe(reapFile)
	return true
}

function tryAcquireReapLock(reapFile, { now, pid, corruptGraceMs }) {
	const token = `${pid}:${randomBytes(12).toString('hex')}`
	for (let i = 0; i < 2; i += 1) {
		try {
			const fd = openSync(reapFile, 'wx', 0o600)
			try {
				writeFileSync(fd, `${JSON.stringify({ pid, token, atMs: now })}\n`, 'utf8')
			} finally {
				closeSync(fd)
			}
			return token
		} catch (error) {
			if (error?.code !== 'EEXIST') return null
			try {
				const st = statSync(reapFile)
				if (now - st.mtimeMs >= corruptGraceMs) {
					const staleToken = readReapToken(reapFile)
					// Only remove stale .reap if it still carries the same token/inode.
					try {
						const st2 = statSync(reapFile)
						if (st2.ino === st.ino && st2.dev === st.dev && readReapToken(reapFile) === staleToken) {
							removeFileSafe(reapFile)
						}
					} catch { /* vanished */ }
					continue
				}
			} catch {
				continue
			}
			return null
		}
	}
	return null
}

// Pure-Node POSIX boundary: Node `fs` exposes no atomic `unlink_if_inode_matches` syscall,
// so OS scheduler policies (launchd KeepAlive / schtasks IgnoreNew) + `.reap` token/inode/content checks provide defense-in-depth.
export function safeUnlinkDeadLock(lockFile, reapFile, reapToken, { expectedRaw, expectedIno, expectedDev }) {
	if (!ownsReapLock(reapFile, reapToken)) return false
	try {
		const currentStat = statSync(lockFile)
		const currentRaw = readFileSync(lockFile, 'utf8')
		if (currentStat.ino !== expectedIno || currentStat.dev !== expectedDev || currentRaw !== expectedRaw) {
			return false
		}
		if (!ownsReapLock(reapFile, reapToken)) return false
		removeFileSafe(lockFile)
		return true
	} catch {
		return false
	}
}

export function acquireSingletonLock(lockFile, {
	pid = process.pid,
	now = Date.now(),
	isPidAlive = defaultPidAlive,
	corruptGraceMs = 5_000,
} = {}) {
	ensureDir(dirname(lockFile))
	const reapFile = `${lockFile}.reap`
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			const fd = openSync(lockFile, 'wx', 0o600)
			try {
				writeFileSync(
					fd,
					`${JSON.stringify({ pid, at: new Date(now).toISOString(), atMs: now }, null, 2)}\n`,
					'utf8',
				)
			} finally {
				closeSync(fd)
			}
			return { ok: true, lockFile, pid }
		} catch (error) {
			if (error?.code !== 'EEXIST') {
				return { ok: false, error: `lock-failed:${error?.code ?? error?.message ?? 'unknown'}` }
			}
			// Coordinate stale-lock eviction through a token-owned `.reap` lock so a
			// paused or contending reaper can never unlink a winner's fresh lock or `.reap`.
			const reapToken = tryAcquireReapLock(reapFile, { now, pid, corruptGraceMs })
			if (!reapToken) {
				sleepSyncMs(15)
				continue
			}
			try {
				let st
				let raw
				try {
					st = statSync(lockFile)
					raw = readFileSync(lockFile, 'utf8')
				} catch {
					continue
				}
				let existing = null
				try { existing = JSON.parse(raw) } catch { existing = null }
				const existingPid = Number(existing?.pid)
				if (Number.isInteger(existingPid) && existingPid > 0) {
					if (isPidAlive(existingPid)) {
						return { ok: false, error: 'daemon-already-running', existingPid }
					}
					safeUnlinkDeadLock(lockFile, reapFile, reapToken, {
						expectedRaw: raw,
						expectedIno: st.ino,
						expectedDev: st.dev,
					})
					continue
				}
				if (now - st.mtimeMs < corruptGraceMs) {
					return { ok: false, error: 'daemon-already-running', pending: true }
				}
				safeUnlinkDeadLock(lockFile, reapFile, reapToken, {
					expectedRaw: raw,
					expectedIno: st.ino,
					expectedDev: st.dev,
				})
			} finally {
				releaseReapLock(reapFile, reapToken)
			}
		}
	}
	return { ok: false, error: 'daemon-already-running', pending: true }
}

export function releaseSingletonLock(lockFile, { pid = process.pid } = {}) {
	if (!lockFile) return
	const existing = readJsonSafe(lockFile)
	if (existing && Number(existing.pid) !== pid) return
	removeFileSafe(lockFile)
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
