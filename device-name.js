import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

export const MAX_DEVICE_NAME_LENGTH = 64
const DEVICE_NAME_FILE = 'device-name.json'
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/
const WIN_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms) {
	try {
		Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
	} catch { /* fallback if Atomics.wait unavailable */ }
}

function renameSyncWithRetry(from, to) {
	let lastError
	for (let attempt = 0; attempt < 6; attempt++) {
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

function sanitizeOsName(raw) {
	if (typeof raw !== 'string') return ''
	const cleaned = raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim()
	if (!cleaned) return ''
	const chars = Array.from(cleaned)
	return chars.length > MAX_DEVICE_NAME_LENGTH ? chars.slice(0, MAX_DEVICE_NAME_LENGTH).join('').trim() : cleaned
}

/**
 * 校验并规范化用户自定义设备名称：
 * - `null` / `undefined` / 空白字符串表示清空自定义名称，恢复系统默认；
 * - 仅允许单行无控制字符，最长 64 个字符。
 */
export function normalizeDeviceName(value) {
	if (value === null || value === undefined) return { ok: true, value: null }
	if (typeof value !== 'string') return { ok: false, error: 'invalid-device-name' }
	if (CONTROL_CHARS.test(value)) return { ok: false, error: 'invalid-device-name' }
	const trimmed = value.trim()
	if (!trimmed) return { ok: true, value: null }
	if (Array.from(trimmed).length > MAX_DEVICE_NAME_LENGTH) {
		return { ok: false, error: 'device-name-too-long' }
	}
	return { ok: true, value: trimmed }
}

/** 同步读取操作系统默认主机名（绝不返回通用占位名 "narwal" / "desktop"）。 */
export function readSyncFallbackOsName({
	platform = process.platform,
	env = process.env,
	getHostname = hostname,
} = {}) {
	if (platform === 'win32') {
		const winName = sanitizeOsName(env?.COMPUTERNAME) || sanitizeOsName(safeHostname(getHostname))
		return winName || 'Desktop'
	}
	const rawHost = safeHostname(getHostname).replace(/\.local$/i, '')
	return sanitizeOsName(rawHost) || 'Desktop'
}

function safeHostname(getHostname) {
	try {
		return String(getHostname() ?? '')
	} catch {
		return ''
	}
}

function unquoteShellValue(raw) {
	const value = String(raw ?? '').trim()
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		return value.slice(1, -1).replace(/\\(["\\$`])/g, '$1')
	}
	if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
		return value.slice(1, -1)
	}
	return value
}

export function parseLinuxPrettyHostname(content) {
	for (const rawLine of String(content ?? '').split(/\r?\n/)) {
		const line = rawLine.trim()
		if (!line || line.startsWith('#')) continue
		if (!line.startsWith('PRETTY_HOSTNAME=')) continue
		return sanitizeOsName(unquoteShellValue(line.slice('PRETTY_HOSTNAME='.length)))
	}
	return ''
}

/** 异步读取更友好的系统设备名（macOS 读取 `scutil --get ComputerName`，Linux 读取 `/etc/machine-info`）。 */
export async function detectOsDeviceName({
	platform = process.platform,
	env = process.env,
	getHostname = hostname,
	runExecFile = execFile,
	readFile = readFileSync,
} = {}) {
	const fallback = readSyncFallbackOsName({ platform, env, getHostname })
	if (platform === 'linux') {
		try {
			const content = readFile('/etc/machine-info', 'utf8')
			return parseLinuxPrettyHostname(content) || fallback
		} catch {
			return fallback
		}
	}
	if (platform !== 'darwin') return fallback
	try {
		const friendly = await new Promise((resolve, reject) => {
			runExecFile('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 1500 }, (error, stdout) => {
				if (error) reject(error)
				else resolve(stdout)
			})
		})
		return sanitizeOsName(friendly) || fallback
	} catch {
		return fallback
	}
}

export class DeviceNameStore {
	constructor(dir, options = {}) {
		this.dir = dir
		this.file = join(dir, DEVICE_NAME_FILE)
		this.options = options
		this.defaultDeviceName = readSyncFallbackOsName(options)
		this.customDeviceName = null
		this.load()
	}

	load() {
		if (!existsSync(this.file)) {
			this.customDeviceName = null
			return
		}
		try {
			const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
			const normalized = normalizeDeviceName(parsed?.customName ?? null)
			this.customDeviceName = normalized.ok ? normalized.value : null
		} catch {
			this.customDeviceName = null
		}
	}

	async refreshDefault() {
		const detected = await detectOsDeviceName(this.options)
		if (!detected || detected === this.defaultDeviceName) return false
		const previousResolved = this.resolve()
		this.defaultDeviceName = detected
		return this.resolve() !== previousResolved
	}

	resolve() {
		return this.customDeviceName || this.defaultDeviceName || 'Desktop'
	}

	snapshot() {
		return {
			deviceName: this.resolve(),
			defaultDeviceName: this.defaultDeviceName,
			customDeviceName: this.customDeviceName,
			isCustom: Boolean(this.customDeviceName),
		}
	}

	setCustomName(raw) {
		const normalized = normalizeDeviceName(raw)
		if (!normalized.ok) return normalized
		const next = normalized.value
		const previousResolved = this.resolve()
		const payload = JSON.stringify({
			customName: next,
			updatedAt: new Date().toISOString(),
		}, null, 2)
		mkdirSync(this.dir, { recursive: true, mode: 0o700 })
		const tmp = `${this.file}.${randomBytes(8).toString('hex')}.tmp`
		const fd = openSync(tmp, 'wx', 0o600)
		try {
			try {
				writeFileSync(fd, payload, 'utf8')
			} finally {
				closeSync(fd)
			}
			renameSyncWithRetry(tmp, this.file)
		} finally {
			rmSync(tmp, { force: true })
		}
		this.customDeviceName = next
		const snapshot = this.snapshot()
		return {
			ok: true,
			changed: snapshot.deviceName !== previousResolved,
			snapshot,
		}
	}
}
