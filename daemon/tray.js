import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backfillLinuxGuiEnv } from './dsh-launcher.js'
import { ensureDir } from './paths.js'
import { normalizeTrayLocale } from './tray-model.js'

const DAEMON_DIR = fileURLToPath(new URL('./', import.meta.url))

export function resolveTrayAssets(baseDir = DAEMON_DIR) {
	const assetsDir = join(baseDir, 'assets')
	return {
		assetsDir,
		png16: join(assetsDir, 'narwal-tray-16.png'),
		png32: join(assetsDir, 'narwal-tray-32.png'),
		png48: join(assetsDir, 'narwal-tray-48.png'),
		png64: join(assetsDir, 'narwal-tray-64.png'),
		png128: join(assetsDir, 'narwal-tray-128.png'),
		icns: join(assetsDir, 'narwal-tray.icns'),
		ico: join(assetsDir, 'narwal-tray.ico'),
		svgTemplate: join(assetsDir, 'narwal-tray-template.svg'),
		macBundledBinary: join(baseDir, 'bin', 'narwal-tray-darwin-universal'),
		macHelperSource: join(baseDir, 'tray-macos.swift'),
		winBundledBinary: join(baseDir, 'bin', 'narwal-tray-win32.exe'),
		winHelperScript: join(baseDir, 'tray-windows.ps1'),
		linuxBundledBinaryX64: join(baseDir, 'bin', 'narwal-tray-linux-x64'),
		linuxBundledBinaryArm64: join(baseDir, 'bin', 'narwal-tray-linux-arm64'),
	}
}

export function resolveLinuxTrayBinary(assets = resolveTrayAssets(), arch = process.arch) {
	if (arch === 'x64') return assets.linuxBundledBinaryX64
	if (arch === 'arm64') return assets.linuxBundledBinaryArm64
	return null
}

export function hasLinuxDbusSession({
	env = process.env,
	exists = existsSync,
	uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
	if (String(env?.DBUS_SESSION_BUS_ADDRESS ?? '').trim()) return true
	if (uid !== null && Number.isInteger(uid) && uid >= 0 && exists(`/run/user/${uid}/bus`)) {
		return true
	}
	return false
}

function execFileAsync(runExecFile, cmd, args, timeout = 30_000) {
	return new Promise((resolve, reject) => {
		runExecFile(cmd, args, { encoding: 'utf8', timeout, windowsHide: true }, (error, stdout, stderr) => {
			if (error) reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
			else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
		})
	})
}

export function detectDefaultLocale(env = process.env) {
	return normalizeTrayLocale(env.NARWAL_TRAY_LOCALE || env.LC_ALL || env.LC_MESSAGES || env.LANG || 'en')
}

export async function ensureMacTrayBinary({
	binDir,
	sourcePath = resolveTrayAssets().macHelperSource,
	runExecFile = execFile,
	exists = existsSync,
} = {}) {
	if (!exists(sourcePath)) return { ok: false, error: 'missing-swift-source' }
	ensureDir(binDir)
	const sourceBytes = readFileSync(sourcePath)
	const hash = createHash('sha256').update(sourceBytes).digest('hex').slice(0, 16)
	const binaryPath = join(binDir, 'narwal-tray')
	const stampPath = join(binDir, 'narwal-tray.sha256')

	if (exists(binaryPath) && exists(stampPath)) {
		try {
			if (readFileSync(stampPath, 'utf8').trim() === hash) {
				return { ok: true, binaryPath, cached: true }
			}
		} catch { /* rebuild */ }
	}

	try {
		await execFileAsync(runExecFile, 'swiftc', ['-O', sourcePath, '-o', binaryPath])
		writeFileSync(stampPath, `${hash}\n`, 'utf8')
		return { ok: true, binaryPath, cached: false }
	} catch (error) {
		return { ok: false, error: 'swiftc-failed', detail: String(error?.stderr || error?.message || error) }
	}
}

export function buildTrayLaunchSpec({
	platform = process.platform,
	arch = process.arch,
	ipcUrl,
	ipcToken,
	locale = detectDefaultLocale(),
	assets = resolveTrayAssets(),
	macBinaryPath = null,
	winBinaryPath = null,
	linuxBinaryPath = null,
	fallbackGuiEnv = null,
	hostEnv = process.env,
	uid = typeof process.getuid === 'function' ? process.getuid() : null,
	exists = existsSync,
} = {}) {
	const env = {
		NARWAL_IPC_URL: ipcUrl,
		NARWAL_IPC_TOKEN: ipcToken,
		NARWAL_TRAY_LOCALE: normalizeTrayLocale(locale),
	}
	if (platform === 'darwin') {
		if (!macBinaryPath) return null
		return {
			command: macBinaryPath,
			args: [],
			env: { ...env, NARWAL_TRAY_ICON: exists(assets.png64) ? assets.png64 : assets.png32 },
		}
	}
	if (platform === 'win32') {
		const nativeExe = winBinaryPath ?? assets.winBundledBinary
		if (nativeExe && exists(nativeExe)) {
			return {
				command: nativeExe,
				args: [],
				env: { ...env, NARWAL_TRAY_ICON: assets.ico },
			}
		}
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
				assets.winHelperScript,
			],
			env: { ...env, NARWAL_TRAY_ICON: assets.ico },
		}
	}
	if (platform === 'linux') {
		const linuxBinary = linuxBinaryPath ?? resolveLinuxTrayBinary(assets, arch)
		if (!linuxBinary || !exists(linuxBinary)) return null
		const backfilled = backfillLinuxGuiEnv(hostEnv, { fallbackGuiEnv, exists, uid })
		const guiEntries = {}
		for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY', 'XDG_SESSION_TYPE']) {
			if (typeof backfilled[key] === 'string' && backfilled[key].trim()) {
				guiEntries[key] = backfilled[key].trim()
			}
		}
		return {
			command: linuxBinary,
			args: [],
			env: {
				...guiEntries,
				...env,
				NARWAL_TRAY_ICON: exists(assets.png64) ? assets.png64 : assets.png32,
			},
		}
	}
	return null
}

function defaultIsExecutable(filePath) {
	try {
		accessSync(filePath, constants.X_OK)
		return true
	} catch {
		return false
	}
}

function attachStderrLogger(child, logger) {
	if (!child?.stderr?.on) return () => {}
	let stderrBuf = ''
	const flushStderr = (final = false) => {
		if (!stderrBuf) return
		const parts = stderrBuf.split(/\r?\n/)
		stderrBuf = final ? '' : (parts.pop() ?? '')
		for (const rawLine of parts) {
			const line = rawLine.trim()
			if (line) logger?.warn(`tray helper stderr: ${line}`)
		}
	}
	child.stderr.setEncoding?.('utf8')
	child.stderr.on('data', chunk => {
		stderrBuf += String(chunk ?? '')
		flushStderr(false)
		if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192)
	})
	child.stderr.on('end', () => flushStderr(true))
	return () => flushStderr(true)
}

async function spawnAndAwaitStart(spawnImpl, spec, { spawnTimeoutMs = 5_000, logger = null } = {}) {
	let child
	try {
		child = spawnImpl(spec.command, spec.args, {
			env: { ...process.env, ...spec.env },
			stdio: ['ignore', 'ignore', 'pipe'],
			windowsHide: true,
		})
	} catch (error) {
		return { ok: false, error, child: null, flushStderr: () => {} }
	}
	const flushStderr = attachStderrLogger(child, logger)
	if (!child || typeof child.once !== 'function') {
		return { ok: true, child, flushStderr }
	}
	return new Promise(resolve => {
		let settled = false
		let timer = null
		const finish = (result) => {
			if (settled) return
			settled = true
			if (timer) clearTimeout(timer)
			child.removeListener?.('spawn', onSpawn)
			child.removeListener?.('error', onError)
			resolve(result)
		}
		const onSpawn = () => finish({ ok: true, child, flushStderr })
		const onError = (error) => {
			flushStderr()
			finish({ ok: false, error, child: null, flushStderr: () => {} })
		}
		child.once('spawn', onSpawn)
		child.once('error', onError)
		timer = setTimeout(() => {
			if (typeof child.pid === 'number' && child.pid > 0) onSpawn()
			else onError(Object.assign(new Error('tray-spawn-timeout'), { code: 'ETIMEDOUT' }))
		}, spawnTimeoutMs)
		timer.unref?.()
	})
}

/**
 * Start a cross-platform tray/menu bar helper attached to the daemon's loopback IPC.
 * Gracefully returns a headless handle if the platform/compiler is unavailable.
 */
export async function startTrayAdapter({
	platform = process.platform,
	arch = process.arch,
	binDir,
	ipcUrl,
	ipcToken,
	locale = detectDefaultLocale(),
	enabled = true,
	spawnImpl = spawn,
	runExecFile = execFile,
	exists = existsSync,
	isExecutable = defaultIsExecutable,
	chmodImpl = chmodSync,
	macBundledBinaryPath = null,
	linuxBundledBinaryPath = null,
	fallbackGuiEnv = null,
	hostEnv = process.env,
	uid = typeof process.getuid === 'function' ? process.getuid() : null,
	logger = null,
} = {}) {
	const noop = (reason) => ({
		active: false,
		reason,
		pid: null,
		stop: async () => {},
	})

	if (!enabled) return noop('disabled')

	const assets = resolveTrayAssets()
	const tryLaunchSpec = async (spec) => {
		const started = await spawnAndAwaitStart(spawnImpl, spec, { logger })
		if (!started.ok) {
			return { ok: false, error: started.error }
		}
		const { child, flushStderr } = started
		let stopped = false
		child?.on?.('error', err => {
			logger?.warn(`tray helper error: ${err?.message ?? err}`)
		})
		child?.on?.('exit', (code, signal) => {
			flushStderr()
			if (!stopped) logger?.info(`tray helper exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
		})
		return {
			ok: true,
			handle: {
				active: true,
				reason: 'running',
				pid: typeof child?.pid === 'number' ? child.pid : null,
				stop: async () => {
					if (stopped) return
					stopped = true
					try {
						child?.kill?.('SIGTERM')
					} catch { /* already gone */ }
				},
			},
		}
	}

	if (platform === 'darwin') {
		const bundledBinary = macBundledBinaryPath ?? assets.macBundledBinary
		if (bundledBinary && exists(bundledBinary) && isExecutable(bundledBinary)) {
			const spec = buildTrayLaunchSpec({ platform, ipcUrl, ipcToken, locale, assets, macBinaryPath: bundledBinary })
			if (spec) {
				const launched = await tryLaunchSpec(spec)
				if (launched.ok) return launched.handle
				logger?.warn(`bundled macOS tray binary failed to launch (${launched.error?.message ?? launched.error}); falling back to swiftc`)
			}
		}

		const compiled = await ensureMacTrayBinary({ binDir, sourcePath: assets.macHelperSource, runExecFile, exists })
		if (!compiled.ok) {
			const hint = compiled.error === 'swiftc-failed'
				? ' (install Xcode Command Line Tools via `xcode-select --install` to enable the macOS menu bar icon)'
				: ''
			logger?.warn(`tray helper unavailable (${compiled.error})${hint}; continuing headless`)
			return noop(compiled.error)
		}
		const fallbackSpec = buildTrayLaunchSpec({ platform, ipcUrl, ipcToken, locale, assets, macBinaryPath: compiled.binaryPath })
		if (!fallbackSpec) return noop('unsupported-platform')
		const fallbackLaunched = await tryLaunchSpec(fallbackSpec)
		if (!fallbackLaunched.ok) {
			logger?.warn(`failed to launch compiled tray helper: ${fallbackLaunched.error?.message ?? fallbackLaunched.error}`)
			return noop('spawn-failed')
		}
		return fallbackLaunched.handle
	}

	if (platform === 'linux') {
		const mergedEnv = backfillLinuxGuiEnv(hostEnv, { fallbackGuiEnv, exists, uid })
		if (!hasLinuxDbusSession({ env: mergedEnv, exists, uid })) {
			logger?.info('no D-Bus session bus detected; tray helper skipped (headless mode)')
			return noop('no-dbus-session')
		}
		const linuxBinary = linuxBundledBinaryPath ?? resolveLinuxTrayBinary(assets, arch)
		if (!linuxBinary || !exists(linuxBinary)) {
			logger?.warn(`bundled Linux tray binary missing for arch=${arch}; continuing headless`)
			return noop('missing-linux-tray-binary')
		}
		if (!isExecutable(linuxBinary)) {
			try {
				chmodImpl(linuxBinary, 0o755)
			} catch { /* best effort */ }
			if (!isExecutable(linuxBinary)) {
				logger?.warn(`bundled Linux tray binary is not executable: ${linuxBinary}`)
				return noop('not-executable')
			}
		}
		const linuxSpec = buildTrayLaunchSpec({
			platform,
			arch,
			ipcUrl,
			ipcToken,
			locale,
			assets,
			linuxBinaryPath: linuxBinary,
			fallbackGuiEnv,
			hostEnv,
			uid,
			exists,
		})
		if (!linuxSpec) return noop('unsupported-platform')
		const launched = await tryLaunchSpec(linuxSpec)
		if (!launched.ok) {
			logger?.warn(`failed to launch Linux tray helper: ${launched.error?.message ?? launched.error}`)
			return noop('spawn-failed')
		}
		return launched.handle
	}

	const spec = buildTrayLaunchSpec({ platform, arch, ipcUrl, ipcToken, locale, assets, exists, fallbackGuiEnv, hostEnv, uid })
	if (!spec) return noop('unsupported-platform')

	const launched = await tryLaunchSpec(spec)
	if (!launched.ok) {
		logger?.warn(`failed to launch tray helper: ${launched.error?.message ?? launched.error}`)
		return noop('spawn-failed')
	}
	return launched.handle
}
