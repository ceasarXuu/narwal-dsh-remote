import { execFile } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newerVersion } from '../runtime-updates.js'
import { comparePolicySemver, PACKAGE } from '../update-policy.js'
import { acquireSingletonLock, releaseSingletonLock } from './paths.js'

export const DEFAULT_REGISTRIES = Object.freeze([
	'https://registry.npmjs.org',
	'https://registry.npmmirror.com',
])

export const ALLOWED_TARBALL_HOSTS = new Set([
	'registry.npmjs.org',
	'registry.npmmirror.com',
	'cdn.npmmirror.com',
])

export const MAX_TARBALL_BYTES = 32 * 1024 * 1024
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60_000
export const INITIAL_CHECK_DELAY_MS = 60_000

const CHECK_TIMEOUT_MS = 8_000
const DOWNLOAD_TIMEOUT_MS = 60_000
const MAX_REDIRECTS = 3
const MAX_METADATA_BYTES = 1_048_576
const TAR_LIST_MAX_BUFFER = 16 * 1024 * 1024

const SRI_SHA512_RE = /^sha512-([A-Za-z0-9+/=]+)$/
const HEX_SHA1_RE = /^[0-9a-f]{40}$/i
const WIN_DRIVE_RE = /^[A-Za-z]:/
const RANGE_COMPARATOR_RE = /(>=|<=|>|<|=)?\s*(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/g

export function resolveInstalledPluginDir(moduleUrl = import.meta.url) {
	return resolve(fileURLToPath(new URL('..', moduleUrl)))
}

export function readInstalledPluginMeta(pluginDir) {
	const isGitCheckout = Boolean(pluginDir && existsSync(join(pluginDir, '.git')))
	if (!pluginDir) {
		return { name: null, version: null, isGitCheckout }
	}
	try {
		const raw = readFileSync(join(pluginDir, 'package.json'), 'utf8')
		const parsed = JSON.parse(raw)
		return {
			name: typeof parsed?.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null,
			version: typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null,
			isGitCheckout,
		}
	} catch {
		return { name: null, version: null, isGitCheckout }
	}
}

export function isTarballUrlAllowed(rawUrl) {
	if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
	let parsed
	try {
		parsed = new URL(rawUrl.trim())
	} catch {
		return false
	}
	if (parsed.protocol !== 'https:') return false
	if (parsed.username !== '' || parsed.password !== '') return false
	return ALLOWED_TARBALL_HOSTS.has(parsed.hostname.toLowerCase())
}

export function verifyTarballIntegrity(bytes, { integrity, shasum } = {}) {
	if (!(bytes instanceof Uint8Array)) return false
	const hasIntegrity = typeof integrity === 'string' && integrity.trim().length > 0
	if (hasIntegrity) {
		const match = SRI_SHA512_RE.exec(integrity.trim())
		if (!match) return false
		let expected
		try {
			expected = Buffer.from(match[1], 'base64')
		} catch {
			return false
		}
		if (expected.length !== 64) return false
		const actual = createHash('sha512').update(bytes).digest()
		return actual.length === expected.length && timingSafeEqual(actual, expected)
	}
	const hasShasum = typeof shasum === 'string' && shasum.trim().length > 0
	if (hasShasum) {
		const normalized = shasum.trim()
		if (!HEX_SHA1_RE.test(normalized)) return false
		const expected = Buffer.from(normalized, 'hex')
		if (expected.length !== 20) return false
		const actual = createHash('sha1').update(bytes).digest()
		return actual.length === expected.length && timingSafeEqual(actual, expected)
	}
	return false
}

export function isDshVersionCompatible(enginesDsh, currentDshVersion) {
	if (typeof currentDshVersion !== 'string' || !currentDshVersion.trim()) return true
	if (typeof enginesDsh !== 'string' || !enginesDsh.trim()) return true
	const current = currentDshVersion.trim()
	const branches = enginesDsh.split('||').map(part => part.trim()).filter(Boolean)
	if (branches.length === 0) return true

	let recognizedAny = false
	for (const branch of branches) {
		const comparators = [...branch.matchAll(RANGE_COMPARATOR_RE)]
		if (comparators.length === 0) continue
		recognizedAny = true
		let branchOk = true
		for (const match of comparators) {
			const op = match[1] || '='
			const target = match[2]
			const cmp = comparePolicySemver(current, target)
			if (cmp === null) {
				branchOk = false
				break
			}
			if (op === '>=' && cmp < 0) branchOk = false
			else if (op === '>' && cmp <= 0) branchOk = false
			else if (op === '<=' && cmp > 0) branchOk = false
			else if (op === '<' && cmp >= 0) branchOk = false
			else if (op === '=' && cmp !== 0) branchOk = false
			if (!branchOk) break
		}
		if (branchOk) return true
	}
	return !recognizedAny
}

export function validateTarEntries(entryPaths) {
	if (!Array.isArray(entryPaths) || entryPaths.length === 0) return false
	for (const entry of entryPaths) {
		if (typeof entry !== 'string' || entry.length === 0) return false
		if (entry.includes('\0')) return false
		if (entry.startsWith('/') || entry.startsWith('\\')) return false
		if (WIN_DRIVE_RE.test(entry)) return false
		const segments = entry.split(/[/\\]/)
		if (segments.some(seg => seg === '..')) return false
	}
	return true
}

export function resolveTarCommand(platform = process.platform, env = process.env, exists = existsSync) {
	if (platform === 'win32') {
		const systemTar = win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
		if (exists(systemTar)) return systemTar
	}
	if (platform === 'linux') {
		for (const candidate of ['/usr/bin/tar', '/bin/tar']) {
			if (exists(candidate)) return candidate
		}
	}
	return 'tar'
}

export function ensureLinuxTrayBinPermissions(packageDir, {
	readdir = readdirSync,
	chmod = chmodSync,
} = {}) {
	const binDir = join(packageDir, 'daemon', 'bin')
	let entries
	try {
		entries = readdir(binDir)
	} catch {
		return []
	}
	const updated = []
	for (const entry of entries) {
		const name = String(entry)
		if (!name.startsWith('narwal-tray-linux-')) continue
		const fullPath = join(binDir, name)
		try {
			chmod(fullPath, 0o755)
			updated.push(fullPath)
		} catch { /* best effort */ }
	}
	return updated
}

function defaultRunExecFile(execFileImpl, cmd, args, options = {}) {
	return new Promise((resolvePromise, rejectPromise) => {
		execFileImpl(cmd, args, { windowsHide: true, ...options }, (error, stdout, stderr) => {
			if (error) {
				rejectPromise(Object.assign(error, { stdout, stderr }))
				return
			}
			resolvePromise({ stdout, stderr })
		})
	})
}

async function cancelBodySafely(response) {
	try {
		if (response?.body && typeof response.body.cancel === 'function') {
			await response.body.cancel()
		}
	} catch { /* ignore cancel errors */ }
}

async function readBoundedStream(response, maxBytes) {
	if (!response?.body || typeof response.body.getReader !== 'function') {
		throw Object.assign(new Error('Response body is not streamable'), { code: 'download-non-streamable' })
	}
	const reader = response.body.getReader()
	const chunks = []
	let total = 0
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) return Buffer.concat(chunks, total)
			const chunk = value instanceof Uint8Array ? Buffer.from(value) : Buffer.from(String(value ?? ''))
			total += chunk.length
			if (total > maxBytes) {
				throw Object.assign(new Error(`Tarball exceeds size limit (${maxBytes} bytes)`), { code: 'tarball-too-large' })
			}
			chunks.push(chunk)
		}
	} finally {
		await reader.cancel().catch(() => {})
	}
}

function logSafely(logger, level, message) {
	try {
		logger?.[level]?.(message)
	} catch { /* ignore logger errors */ }
}

const NON_RETRYABLE_ERROR_CODES = new Set([
	'dsh-incompatible',
	'git-checkout-protected',
	'integrity-missing',
	'integrity-mismatch',
	'invalid-local-manifest',
	'tar-path-unsafe',
	'tarball-too-large',
	'tarball-url-disallowed',
	'version-mismatch',
])

export function createPluginUpdater({
	pluginDir = resolveInstalledPluginDir(),
	stagingRoot = null,
	fetchImpl = globalThis.fetch,
	execFileImpl = execFile,
	renameImpl = rename,
	getDshVersion = () => null,
	isDshRunning = () => false,
	stopDsh = async () => ({ ok: true }),
	restartDsh = async () => ({ ok: true }),
	logger = null,
	clock = () => Date.now(),
	registries = DEFAULT_REGISTRIES,
	platform = process.platform,
	checkCooldownMs = 5_000,
	checkTimeoutMs = CHECK_TIMEOUT_MS,
	downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
	maxTarballBytes = MAX_TARBALL_BYTES,
	autoStage = false,
	onStateChange = null,
} = {}) {
	const resolvedDir = resolve(pluginDir)
	const initialMeta = readInstalledPluginMeta(resolvedDir)
	let state = {
		state: 'idle',
		currentVersion: initialMeta.version,
		latestVersion: null,
		compatible: true,
		tarballUrl: null,
		integrity: null,
		shasum: null,
		stagedVersion: null,
		stagedReady: false,
		checkedAt: null,
		updatedAt: null,
		error: null,
		errorCode: null,
		isGitCheckout: initialMeta.isGitCheckout,
	}

	let checkInFlight = null
	let prepareInFlight = null
	let prepareTargetVersion = null
	let updateInFlight = null
	let lastCheckFinishedAt = null
	let stagedInfo = null // { version, stageDir, packageDir } — internal only, never exposed in snapshot()

	const snapshot = () => ({ ...state })

	const setState = (patch) => {
		state = { ...state, ...patch }
		const snap = snapshot()
		try { onStateChange?.(snap) } catch { /* ignore listener errors */ }
		return snap
	}

	const getStagingParentDir = () => stagingRoot ? resolve(stagingRoot) : dirname(resolvedDir)

	function hasValidStagedPackage(targetVersion) {
		if (!stagedInfo || !targetVersion || stagedInfo.version !== targetVersion) return false
		const manifestPath = join(stagedInfo.packageDir, 'package.json')
		const indexPath = join(stagedInfo.packageDir, 'index.js')
		const cliPath = join(stagedInfo.packageDir, 'daemon', 'cli.js')
		if (!existsSync(manifestPath) || !existsSync(indexPath) || !existsSync(cliPath)) return false
		try {
			const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
			return manifest?.name === PACKAGE && manifest?.version === targetVersion
		} catch {
			return false
		}
	}

	async function cleanupStaleStagedDirs(keepDir = null) {
		const parent = getStagingParentDir()
		let entries
		try {
			entries = readdirSync(parent)
		} catch {
			return
		}
		for (const entry of entries) {
			if (!entry.startsWith('.narwal-plugin-staged-')) continue
			const fullPath = join(parent, entry)
			if (keepDir && resolve(fullPath) === resolve(keepDir)) continue
			await rm(fullPath, { recursive: true, force: true }).catch(() => {})
		}
	}

	async function clearStaged() {
		const current = stagedInfo
		stagedInfo = null
		if (current?.stageDir) {
			await rm(current.stageDir, { recursive: true, force: true }).catch(() => {})
		}
	}

	async function fetchLatestMetadata() {
		let lastError = 'no-registries-configured'
		for (const registry of registries) {
			const base = String(registry || '').trim().replace(/\/$/, '')
			if (!base) continue
			const url = `${base}/${PACKAGE}/latest`
			const controller = new AbortController()
			const timer = setTimeout(() => controller.abort(), checkTimeoutMs)
			timer.unref?.()
			let response = null
			try {
				response = await fetchImpl(url, {
					method: 'GET',
					headers: { accept: 'application/json' },
					signal: controller.signal,
				})
				if (!response || !response.ok) {
					const status = response?.status ?? 'no-response'
					lastError = `${base}: HTTP ${status}`
					await cancelBodySafely(response)
					continue
				}
				const rawMeta = await readBoundedStream(response, MAX_METADATA_BYTES)
				let payload
				try {
					payload = JSON.parse(rawMeta.toString('utf8'))
				} catch {
					lastError = `${base}: invalid JSON metadata`
					continue
				}
				if (!payload || typeof payload !== 'object' || typeof payload.version !== 'string' || !payload.version.trim()) {
					lastError = `${base}: invalid metadata payload`
					continue
				}
				return { ok: true, latest: payload, registry: base }
			} catch (error) {
				await cancelBodySafely(response)
				lastError = error?.name === 'AbortError'
					? `${base}: timeout`
					: `${base}: ${String(error?.message ?? error)}`
			} finally {
				clearTimeout(timer)
			}
		}
		return { ok: false, error: lastError }
	}

	async function checkForUpdate({ force = false } = {}) {
		if (updateInFlight) return snapshot()
		if (checkInFlight) return checkInFlight
		const now = clock()
		if (
			!force
			&& lastCheckFinishedAt !== null
			&& (now - lastCheckFinishedAt) < checkCooldownMs
			&& state.state !== 'idle'
			&& state.state !== 'checking'
		) {
			return snapshot()
		}

		const task = (async () => {
			const meta = readInstalledPluginMeta(resolvedDir)
			if (!meta.version) {
				const finishedAt = clock()
				lastCheckFinishedAt = finishedAt
				return setState({
					state: 'error',
					currentVersion: null,
					isGitCheckout: meta.isGitCheckout,
					checkedAt: finishedAt,
					errorCode: 'invalid-local-manifest',
					error: 'Unable to read installed plugin package.json version',
				})
			}

			setState({
				state: 'checking',
				currentVersion: meta.version,
				isGitCheckout: meta.isGitCheckout,
				error: null,
				errorCode: null,
			})

			const fetched = await fetchLatestMetadata()
			const finishedAt = clock()
			lastCheckFinishedAt = finishedAt

			if (!fetched.ok) {
				logSafely(logger, 'warn', `plugin update check failed: ${fetched.error}`)
				return setState({
					state: 'error',
					checkedAt: finishedAt,
					errorCode: 'registry-unavailable',
					error: fetched.error,
				})
			}

			const { latest } = fetched
			const latestVersion = latest.version.trim()
			const isNewer = newerVersion(latestVersion, meta.version)
			if (!isNewer) {
				await clearStaged()
				return setState({
					state: 'up-to-date',
					currentVersion: meta.version,
					latestVersion,
					compatible: true,
					tarballUrl: null,
					integrity: null,
					shasum: null,
					stagedVersion: null,
					stagedReady: false,
					checkedAt: finishedAt,
					error: null,
					errorCode: null,
					isGitCheckout: meta.isGitCheckout,
				})
			}

			const compatible = isDshVersionCompatible(latest.engines?.dsh, getDshVersion())
			if (!compatible) {
				await clearStaged()
				return setState({
					state: 'error',
					currentVersion: meta.version,
					latestVersion,
					compatible: false,
					tarballUrl: null,
					integrity: null,
					shasum: null,
					stagedVersion: null,
					stagedReady: false,
					checkedAt: finishedAt,
					errorCode: 'dsh-incompatible',
					error: `Plugin v${latestVersion} requires DSH ${latest.engines?.dsh}`,
					isGitCheckout: meta.isGitCheckout,
				})
			}

			const tarballUrl = typeof latest.dist?.tarball === 'string' ? latest.dist.tarball.trim() : ''
			if (!isTarballUrlAllowed(tarballUrl)) {
				await clearStaged()
				return setState({
					state: 'error',
					currentVersion: meta.version,
					latestVersion,
					compatible: true,
					tarballUrl: null,
					integrity: null,
					shasum: null,
					stagedVersion: null,
					stagedReady: false,
					checkedAt: finishedAt,
					errorCode: 'tarball-url-disallowed',
					error: 'Tarball URL is missing or not on an allowed HTTPS registry host',
					isGitCheckout: meta.isGitCheckout,
				})
			}

			const integrity = typeof latest.dist?.integrity === 'string' && latest.dist.integrity.trim()
				? latest.dist.integrity.trim()
				: null
			const shasum = typeof latest.dist?.shasum === 'string' && latest.dist.shasum.trim()
				? latest.dist.shasum.trim()
				: null
			if (!integrity && !shasum) {
				await clearStaged()
				return setState({
					state: 'error',
					currentVersion: meta.version,
					latestVersion,
					compatible: true,
					tarballUrl: null,
					integrity: null,
					shasum: null,
					stagedVersion: null,
					stagedReady: false,
					checkedAt: finishedAt,
					errorCode: 'integrity-missing',
					error: 'Registry metadata lacks dist.integrity and dist.shasum',
					isGitCheckout: meta.isGitCheckout,
				})
			}

			if (hasValidStagedPackage(latestVersion)) {
				return setState({
					state: 'ready',
					currentVersion: meta.version,
					latestVersion,
					compatible: true,
					tarballUrl,
					integrity,
					shasum,
					stagedVersion: latestVersion,
					stagedReady: true,
					checkedAt: finishedAt,
					error: null,
					errorCode: null,
					isGitCheckout: meta.isGitCheckout,
				})
			}

			const availableSnap = setState({
				state: 'available',
				currentVersion: meta.version,
				latestVersion,
				compatible: true,
				tarballUrl,
				integrity,
				shasum,
				stagedVersion: null,
				stagedReady: false,
				checkedAt: finishedAt,
				error: null,
				errorCode: null,
				isGitCheckout: meta.isGitCheckout,
			})
			if (autoStage && !meta.isGitCheckout) {
				void prepareUpdate().catch(err => {
					logSafely(logger, 'warn', `background plugin pre-download failed: ${err?.message ?? err}`)
				})
			}
			return availableSnap
		})()

		checkInFlight = task
		try {
			return await task
		} finally {
			if (checkInFlight === task) checkInFlight = null
		}
	}

	async function downloadTarball(initialUrl) {
		let currentUrl = initialUrl
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), downloadTimeoutMs)
		timer.unref?.()
		try {
			for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
				if (!isTarballUrlAllowed(currentUrl)) {
					throw Object.assign(new Error('Tarball redirect target is not allowed'), { code: 'tarball-url-disallowed' })
				}
				const response = await fetchImpl(currentUrl, {
					method: 'GET',
					redirect: 'manual',
					signal: controller.signal,
				})
				if (response?.status >= 300 && response?.status < 400) {
					const location = response.headers?.get?.('location')
					await cancelBodySafely(response)
					if (!location || redirects === MAX_REDIRECTS) {
						throw Object.assign(new Error('Invalid or excessive tarball redirects'), { code: 'download-failed' })
					}
					currentUrl = new URL(location, currentUrl).toString()
					continue
				}
				if (!response || !response.ok) {
					await cancelBodySafely(response)
					throw Object.assign(new Error(`Tarball download failed (HTTP ${response?.status ?? 'no-response'})`), { code: 'download-failed' })
				}
				return await readBoundedStream(response, maxTarballBytes)
			}
			throw Object.assign(new Error('Too many redirects while downloading tarball'), { code: 'download-failed' })
		} catch (error) {
			if (error?.name === 'AbortError') {
				throw Object.assign(new Error('Tarball download timed out'), { code: 'download-timeout' })
			}
			throw error
		} finally {
			clearTimeout(timer)
		}
	}

	async function downloadAndExtractToStage({ targetVersion, tarballUrl, integrity, shasum, stageDir }) {
		const tgzPath = join(stageDir, 'pkg.tgz')
		const extractDir = join(stageDir, 'extract')
		const bytes = await downloadTarball(tarballUrl)
		if (!verifyTarballIntegrity(bytes, { integrity, shasum })) {
			throw Object.assign(new Error('Downloaded tarball integrity check failed'), { code: 'integrity-mismatch' })
		}

		await mkdir(extractDir, { recursive: true, mode: 0o700 })
		await writeFile(tgzPath, bytes, { mode: 0o600 })

		const tarCmd = resolveTarCommand(platform)
		// Validate entry types via verbose listing: allow ONLY regular files ('-') and directories ('d').
		const { stdout: verboseStdout } = await defaultRunExecFile(
			execFileImpl,
			tarCmd,
			['-tvzf', tgzPath],
			{ maxBuffer: TAR_LIST_MAX_BUFFER, encoding: 'utf8' },
		)
		const verboseLines = String(verboseStdout ?? '').split(/\r?\n/).filter(Boolean)
		if (verboseLines.length === 0 || verboseLines.some(line => line[0] !== '-' && line[0] !== 'd')) {
			throw Object.assign(new Error('Tarball contains disallowed non-regular entry types (symlinks/hardlinks/devices)'), { code: 'tar-entry-type-unsafe' })
		}

		const { stdout: listStdout } = await defaultRunExecFile(
			execFileImpl,
			tarCmd,
			['-tzf', tgzPath],
			{ maxBuffer: TAR_LIST_MAX_BUFFER, encoding: 'utf8' },
		)
		const entries = String(listStdout ?? '').split(/\r?\n/).filter(Boolean)
		if (!validateTarEntries(entries)) {
			throw Object.assign(new Error('Tarball contains unsafe or empty entry paths'), { code: 'tar-path-unsafe' })
		}

		const extractArgs = platform === 'win32'
			? ['-xzf', tgzPath, '-C', extractDir]
			: ['--no-same-owner', '-xzf', tgzPath, '-C', extractDir]
		await defaultRunExecFile(execFileImpl, tarCmd, extractArgs, { maxBuffer: TAR_LIST_MAX_BUFFER })

		const stagedPackageDir = join(extractDir, 'package')
		const stagedManifestPath = join(stagedPackageDir, 'package.json')
		const stagedIndexPath = join(stagedPackageDir, 'index.js')
		const stagedCliPath = join(stagedPackageDir, 'daemon', 'cli.js')
		if (!existsSync(stagedManifestPath) || !existsSync(stagedIndexPath) || !existsSync(stagedCliPath)) {
			throw Object.assign(new Error('Extracted package is missing required files'), { code: 'version-mismatch' })
		}
		const stagedManifest = JSON.parse(readFileSync(stagedManifestPath, 'utf8'))
		if (stagedManifest?.name !== PACKAGE || stagedManifest?.version !== targetVersion) {
			throw Object.assign(
				new Error(`Extracted package version mismatch (expected ${targetVersion}, got ${stagedManifest?.version ?? 'unknown'})`),
				{ code: 'version-mismatch' },
			)
		}
		if (platform === 'linux') {
			ensureLinuxTrayBinPermissions(stagedPackageDir)
		}
		await rm(tgzPath, { force: true }).catch(() => {})
		return stagedPackageDir
	}

	async function prepareUpdate() {
		if (updateInFlight) return { ok: false, errorCode: 'update-in-progress', error: 'Update already in progress' }
		const meta = readInstalledPluginMeta(resolvedDir)
		if (meta.isGitCheckout) {
			return { ok: false, skipped: true, errorCode: 'git-checkout-protected' }
		}
		if (
			!meta.version
			|| !state.latestVersion
			|| !state.tarballUrl
			|| (!state.integrity && !state.shasum)
			|| state.compatible === false
			|| !newerVersion(state.latestVersion, meta.version)
		) {
			return { ok: false, skipped: true, errorCode: 'no-candidate' }
		}
		const targetVersion = state.latestVersion
		if (hasValidStagedPackage(targetVersion)) {
			setState({
				state: 'ready',
				stagedVersion: targetVersion,
				stagedReady: true,
				error: null,
				errorCode: null,
			})
			return { ok: true, alreadyReady: true, version: targetVersion }
		}
		if (prepareInFlight && prepareTargetVersion === targetVersion) {
			return prepareInFlight
		}

		const candidate = snapshot()
		const task = (async () => {
			if (!isTarballUrlAllowed(candidate.tarballUrl)) {
				setState({
					state: 'error',
					tarballUrl: null,
					integrity: null,
					shasum: null,
					stagedVersion: null,
					stagedReady: false,
					errorCode: 'tarball-url-disallowed',
					error: 'Tarball URL is not on an allowed HTTPS registry host',
				})
				return { ok: false, errorCode: 'tarball-url-disallowed', error: state.error }
			}

			const runId = randomBytes(6).toString('hex')
			const stageDir = join(getStagingParentDir(), `.narwal-plugin-staged-${targetVersion}-${runId}`)
			setState({
				state: 'downloading',
				currentVersion: meta.version,
				latestVersion: targetVersion,
				stagedVersion: null,
				stagedReady: false,
				error: null,
				errorCode: null,
			})
			try {
				await cleanupStaleStagedDirs()
				const packageDir = await downloadAndExtractToStage({
					targetVersion,
					tarballUrl: candidate.tarballUrl,
					integrity: candidate.integrity,
					shasum: candidate.shasum,
					stageDir,
				})
				stagedInfo = { version: targetVersion, stageDir, packageDir }
				setState({
					state: 'ready',
					currentVersion: meta.version,
					latestVersion: targetVersion,
					stagedVersion: targetVersion,
					stagedReady: true,
					error: null,
					errorCode: null,
				})
				logSafely(logger, 'info', `plugin v${targetVersion} pre-downloaded and ready for instant restart`)
				return { ok: true, ready: true, version: targetVersion }
			} catch (error) {
				await rm(stageDir, { recursive: true, force: true }).catch(() => {})
				const errorCode = typeof error?.code === 'string' && error.code ? error.code : 'download-failed'
				const message = String(error?.message ?? error)
				const nonRetryable = NON_RETRYABLE_ERROR_CODES.has(errorCode)
				logSafely(logger, 'warn', `plugin pre-download failed (${errorCode}): ${message}`)
				if (nonRetryable) {
					setState({
						state: 'error',
						currentVersion: meta.version,
						latestVersion: targetVersion,
						tarballUrl: null,
						integrity: null,
						shasum: null,
						stagedVersion: null,
						stagedReady: false,
						errorCode,
						error: message,
					})
				} else {
					setState({
						state: 'available',
						currentVersion: meta.version,
						latestVersion: targetVersion,
						stagedVersion: null,
						stagedReady: false,
						errorCode: null,
						error: null,
					})
				}
				return { ok: false, errorCode, error: message }
			}
		})()

		prepareTargetVersion = targetVersion
		prepareInFlight = task
		try {
			return await task
		} finally {
			if (prepareInFlight === task) {
				prepareInFlight = null
				prepareTargetVersion = null
			}
		}
	}

	async function applyUpdate() {
		if (updateInFlight) return updateInFlight
		const task = (async () => {
			const meta = readInstalledPluginMeta(resolvedDir)
			if (meta.isGitCheckout) {
				setState({
					state: 'error',
					currentVersion: meta.version,
					isGitCheckout: true,
					errorCode: 'git-checkout-protected',
					error: 'Refusing to overwrite a git checkout plugin directory',
				})
				return {
					ok: false,
					errorCode: 'git-checkout-protected',
					error: state.error,
				}
			}

			const hasRetryableCandidate = Boolean(
				meta.version
				&& state.latestVersion
				&& (state.tarballUrl || hasValidStagedPackage(state.latestVersion))
				&& (state.integrity || state.shasum || hasValidStagedPackage(state.latestVersion))
				&& state.compatible !== false
				&& newerVersion(state.latestVersion, meta.version)
				&& (state.state === 'ready' || state.state === 'available' || state.state === 'downloading' || state.state === 'error'),
			)
			let candidate = hasRetryableCandidate ? snapshot() : await checkForUpdate({ force: true })
			if (candidate.state === 'up-to-date') {
				return { ok: true, alreadyLatest: true, version: candidate.currentVersion }
			}
			if (candidate.state !== 'ready' && candidate.state !== 'available' && candidate.state !== 'downloading' && !hasRetryableCandidate) {
				return {
					ok: false,
					errorCode: candidate.errorCode ?? 'update-unavailable',
					error: candidate.error ?? 'No compatible plugin update available',
				}
			}
			const previousVersion = meta.version
			const targetVersion = candidate.latestVersion

			// If a background pre-download is already running for this version, wait for it instead of double-downloading.
			if (prepareInFlight && prepareTargetVersion === targetVersion) {
				await prepareInFlight.catch(() => {})
				candidate = snapshot()
			}

			const usePreStaged = hasValidStagedPackage(targetVersion)
			if (!usePreStaged && !isTarballUrlAllowed(candidate.tarballUrl)) {
				setState({
					state: 'error',
					tarballUrl: null,
					integrity: null,
					shasum: null,
					stagedVersion: null,
					stagedReady: false,
					errorCode: 'tarball-url-disallowed',
					error: 'Tarball URL is not on an allowed HTTPS registry host',
				})
				return { ok: false, errorCode: 'tarball-url-disallowed', error: state.error }
			}

			const lockPath = join(dirname(resolvedDir), '.narwal-plugin-update.lock')
			const lock = acquireSingletonLock(lockPath, { now: clock() })
			if (!lock.ok) {
				return {
					ok: false,
					errorCode: 'update-in-progress',
					error: lock.existingPid
						? `Another plugin update is already running (pid ${lock.existingPid})`
						: `Unable to acquire update lock (${lock.error ?? 'locked'})`,
				}
			}

			const runId = randomBytes(6).toString('hex')
			const stageDir = usePreStaged
				? stagedInfo.stageDir
				: join(getStagingParentDir(), `.narwal-plugin-update-${runId}`)
			const backupDir = join(dirname(resolvedDir), `.narwal-plugin-backup-${runId}`)
			let stoppedForSwap = false
			let movedOld = false
			let movedNew = false
			let rollbackFailed = false

			setState({
				state: 'updating',
				currentVersion: previousVersion,
				latestVersion: targetVersion,
				tarballUrl: candidate.tarballUrl,
				integrity: candidate.integrity,
				shasum: candidate.shasum,
				stagedVersion: usePreStaged ? targetVersion : null,
				stagedReady: usePreStaged,
				error: null,
				errorCode: null,
				isGitCheckout: false,
			})

			try {
				const stagedPackageDir = usePreStaged
					? stagedInfo.packageDir
					: await downloadAndExtractToStage({
						targetVersion,
						tarballUrl: candidate.tarballUrl,
						integrity: candidate.integrity,
						shasum: candidate.shasum,
						stageDir,
					})

				const wasRunning = Boolean(await isDshRunning())
				if (platform === 'win32' && wasRunning) {
					const stopRes = await stopDsh()
					if (stopRes?.ok === false) {
						throw Object.assign(new Error(stopRes.error ?? 'Failed to stop DSH before Windows swap'), { code: 'stop-dsh-failed' })
					}
					stoppedForSwap = true
				}

				try {
					await renameImpl(resolvedDir, backupDir)
					movedOld = true
					await renameImpl(stagedPackageDir, resolvedDir)
					movedNew = true
				} catch (swapError) {
					if (movedOld && !movedNew) {
						try {
							await rename(backupDir, resolvedDir)
							movedOld = false
						} catch (rollbackError) {
							rollbackFailed = true
							logSafely(logger, 'error', `CRITICAL: plugin rollback failed: ${rollbackError?.message ?? rollbackError}; backup preserved at ${backupDir}`)
							throw Object.assign(
								new Error(`Plugin swap and rollback failed; backup preserved at ${backupDir}: ${rollbackError?.message ?? rollbackError}`),
								{ code: 'rollback-failed', backupPath: backupDir, cause: rollbackError },
							)
						}
					}
					throw Object.assign(
						new Error(`Plugin directory swap failed: ${swapError?.message ?? swapError}`),
						{ code: 'swap-failed', cause: swapError },
					)
				}

				if (usePreStaged) {
					stagedInfo = null
				}

				let restartErrorMessage = null
				if (wasRunning) {
					try {
						const restartRes = await restartDsh()
						if (restartRes?.ok === false) {
							restartErrorMessage = restartRes.error ?? 'unknown'
							logSafely(logger, 'warn', `DSH restart after plugin update failed: ${restartErrorMessage}`)
						}
					} catch (restartError) {
						restartErrorMessage = String(restartError?.message ?? restartError)
						logSafely(logger, 'warn', `DSH restart after plugin update threw: ${restartErrorMessage}`)
					}
				}

				const updatedAt = clock()
				if (restartErrorMessage) {
					setState({
						state: 'error',
						currentVersion: targetVersion,
						latestVersion: targetVersion,
						compatible: true,
						tarballUrl: null,
						integrity: null,
						shasum: null,
						stagedVersion: null,
						stagedReady: false,
						updatedAt,
						errorCode: 'restart-failed',
						error: `Updated to v${targetVersion}, but DSH restart failed: ${restartErrorMessage}`,
						isGitCheckout: false,
					})
					return {
						ok: false,
						updated: true,
						restarted: false,
						from: previousVersion,
						to: targetVersion,
						errorCode: 'restart-failed',
						error: state.error,
					}
				}

				setState({
					state: 'updated',
					currentVersion: targetVersion,
					latestVersion: targetVersion,
					compatible: true,
					tarballUrl: null,
					integrity: null,
					shasum: null,
					stagedVersion: null,
					stagedReady: false,
					updatedAt,
					error: null,
					errorCode: null,
					isGitCheckout: false,
				})
				return {
					ok: true,
					updated: true,
					restarted: wasRunning ? true : undefined,
					from: previousVersion,
					to: targetVersion,
				}
			} catch (error) {
				if (stoppedForSwap && !movedNew && !rollbackFailed) {
					try { await restartDsh() } catch { /* best-effort restore */ }
				}
				const errorCode = typeof error?.code === 'string' && error.code ? error.code : 'apply-failed'
				const message = String(error?.message ?? error)
				const clearCandidate = NON_RETRYABLE_ERROR_CODES.has(errorCode)
				if (clearCandidate && usePreStaged) {
					stagedInfo = null
				}
				logSafely(logger, 'warn', `plugin update failed (${errorCode}): ${message}`)
				setState({
					state: 'error',
					currentVersion: previousVersion,
					latestVersion: targetVersion,
					...(clearCandidate ? { tarballUrl: null, integrity: null, shasum: null, stagedVersion: null, stagedReady: false } : {}),
					...(error?.backupPath ? { backupPath: error.backupPath } : {}),
					errorCode,
					error: message,
				})
				return {
					ok: false,
					errorCode,
					error: message,
					...(error?.backupPath ? { backupPath: error.backupPath } : {}),
				}
			} finally {
				releaseSingletonLock(lockPath)
				if (!usePreStaged || movedNew) {
					await rm(stageDir, { recursive: true, force: true }).catch(() => {})
				}
				if (movedNew || (!movedOld && existsSync(backupDir))) {
					await rm(backupDir, { recursive: true, force: true }).catch(() => {})
				}
			}
		})()

		updateInFlight = task
		try {
			return await task
		} finally {
			if (updateInFlight === task) updateInFlight = null
		}
	}

	return {
		snapshot,
		checkForUpdate,
		prepareUpdate,
		applyUpdate,
	}
}
