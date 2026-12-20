import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
		macBundledBinary: join(baseDir, 'bin', 'narwal-tray-darwin-universal'),
		macHelperSource: join(baseDir, 'tray-macos.swift'),
		winHelperScript: join(baseDir, 'tray-windows.ps1'),
	}
}

function execFileAsync(runExecFile, cmd, args, timeout = 30_000) {
	return new Promise((resolve, reject) => {
		runExecFile(cmd, args, { encoding: 'utf8', timeout }, (error, stdout, stderr) => {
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
	ipcUrl,
	ipcToken,
	locale = detectDefaultLocale(),
	assets = resolveTrayAssets(),
	macBinaryPath = null,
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
			env: { ...env, NARWAL_TRAY_ICON: existsSync(assets.png64) ? assets.png64 : assets.png32 },
		}
	}
	if (platform === 'win32') {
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
	return null
}

/**
 * Start a cross-platform tray/menu bar helper attached to the daemon's loopback IPC.
 * Gracefully returns a headless handle if the platform/compiler is unavailable.
 */
export async function startTrayAdapter({
	platform = process.platform,
	binDir,
	ipcUrl,
	ipcToken,
	locale = detectDefaultLocale(),
	enabled = true,
	spawnImpl = spawn,
	runExecFile = execFile,
	exists = existsSync,
	macBundledBinaryPath = null,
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
	let macBinaryPath = null
	if (platform === 'darwin') {
		const bundledBinary = macBundledBinaryPath ?? assets.macBundledBinary
		if (bundledBinary && exists(bundledBinary)) {
			macBinaryPath = bundledBinary
		} else {
			const compiled = await ensureMacTrayBinary({ binDir, sourcePath: assets.macHelperSource, runExecFile, exists })
			if (!compiled.ok) {
				const hint = compiled.error === 'swiftc-failed'
					? ' (install Xcode Command Line Tools via `xcode-select --install` to enable the macOS menu bar icon)'
					: ''
				logger?.warn(`tray helper unavailable (${compiled.error})${hint}; continuing headless`)
				return noop(compiled.error)
			}
			macBinaryPath = compiled.binaryPath
		}
	}

	const spec = buildTrayLaunchSpec({ platform, ipcUrl, ipcToken, locale, assets, macBinaryPath })
	if (!spec) return noop('unsupported-platform')

	let child
	try {
		child = spawnImpl(spec.command, spec.args, {
			env: { ...process.env, ...spec.env },
			stdio: 'ignore',
			windowsHide: true,
		})
	} catch (error) {
		logger?.warn(`failed to launch tray helper: ${error?.message ?? error}`)
		return noop('spawn-failed')
	}

	let stopped = false
	child?.on?.('error', err => {
		logger?.warn(`tray helper error: ${err?.message ?? err}`)
	})
	child?.on?.('exit', (code, signal) => {
		if (!stopped) logger?.info(`tray helper exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
	})

	return {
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
	}
}
