/**
 * 桌面文件系统目录浏览工具（仅限已端到端加密配对设备使用），
 * 用于支持移动端远程「添加工作区」时浏览电脑目录并注册到 DSH 工作区。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, lstat, opendir, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const WIN_NATIVE_HELPER = fileURLToPath(new URL('./daemon/bin/narwal-tray-win32.exe', import.meta.url))

const execFileAsync = promisify(execFile)
const MAX_ENTRIES = 300
const MAX_SCAN_ENTRIES = 5000
const WIN_DRIVE_CACHE_TTL_MS = 15_000
const WIN_ATTR_TIMEOUT_MS = 400
const WINDOWS_HIDDEN_AND_SYSTEM_DIRS = new Set([
	'$recycle.bin',
	'system volume information',
	'recovery',
	'msocache',
	'config.msi',
	'documents and settings',
	'appdata',
	'application data',
	'local settings',
	'programdata',
	'nethood',
	'printhood',
	'sendto',
	'cookies',
	'recent',
	'templates',
])
let cachedWinDrives = { at: 0, roots: [] }
let inFlightWinDrives = null

function isNetworkPath(value) {
	if (typeof value !== 'string') return false
	const trimmed = value.trim()
	return /^(?:\\\\|\/\/|\\\\\?\\unc\\|\/\/\?\/unc\/|\\\\\.\\)/i.test(trimmed)
}

function fsError(code, message) {
	return Object.assign(new Error(message), { code })
}

function expandTilde(input, home) {
	if (input === '~') return home
	if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2))
	if (process.platform === 'win32' && /^[A-Za-z]:$/.test(input)) return `${input}\\`
	return input
}

const WIN_HIDDEN_SCRIPT_B64 = Buffer.from(
	"$p=$env:NARWAL_FS_DIR;if($p){Get-ChildItem -LiteralPath $p -Directory -Force -ErrorAction SilentlyContinue|Where-Object{($_.Attributes -band ([IO.FileAttributes]::Hidden -bor [IO.FileAttributes]::System)) -ne 0}|ForEach-Object{$_.Name}}",
	'utf16le',
).toString('base64')
const WIN_DRIVES_SCRIPT_B64 = Buffer.from(
	"[System.IO.DriveInfo]::GetDrives()|Where-Object{$_.DriveType -in @('Fixed','Removable')}|ForEach-Object{$_.Name}",
	'utf16le',
).toString('base64')
const WIN_DRIVE_TYPE_SCRIPT_B64 = Buffer.from(
	"$d=$env:NARWAL_FS_DRIVE;if($d){try{[System.IO.DriveInfo]::new($d).DriveType.ToString()}catch{'Unknown'}}",
	'utf16le',
).toString('base64')

/** 在调用 realpath() 前逐级检查目标路径及其全部祖先是否包含指向 UNC/网络路径的重解析点或符号链接。 */
async function inspectLinkTargetBeforeRealpath(targetPath) {
	let info
	try {
		info = await lstat(targetPath)
	} catch (error) {
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
		throw fsError('narwal/fs-unsupported-path', '无法验证路径安全性。')
	}
	if (!info.isSymbolicLink()) return info
	let rawLink
	try {
		rawLink = await readlink(targetPath)
	} catch {
		throw fsError('narwal/fs-unsupported-path', '无法解析符号链接目标。')
	}
	if (isNetworkPath(rawLink)) {
		throw fsError('narwal/fs-unsupported-path', '不支持浏览网络共享路径。')
	}
	return info
}

async function inspectAncestorsBeforeRealpath(targetPath) {
	const prefixes = []
	let cur = targetPath
	while (cur) {
		prefixes.push(cur)
		const parent = dirname(cur)
		if (parent === cur) break
		cur = parent
	}
	prefixes.reverse()
	for (const prefix of prefixes) {
		await inspectLinkTargetBeforeRealpath(prefix)
	}
}

async function assertLocalWindowsDrive(targetPath) {
	if (process.platform !== 'win32') return
	const match = /^([A-Za-z]):/.exec(targetPath)
	if (!match) return
	const root = `${match[1].toUpperCase()}:\\`
	const known = cachedWinDrives.roots.some(item => item.path.toUpperCase() === root)
	if (known && Date.now() - cachedWinDrives.at < WIN_DRIVE_CACHE_TTL_MS) return
	let driveType = ''
	if (existsSync(WIN_NATIVE_HELPER)) {
		try {
			const { stdout } = await execFileAsync(WIN_NATIVE_HELPER, ['--fs-drive-type', '--path', root], {
				timeout: 1000,
				windowsHide: true,
				maxBuffer: 8 * 1024,
			})
			driveType = String(JSON.parse(stdout)?.driveType ?? '').trim().toLowerCase()
		} catch {
			driveType = ''
		}
	}
	if (!driveType) {
		let stdout
		try {
			({ stdout } = await execFileAsync(
				'powershell.exe',
				['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_DRIVE_TYPE_SCRIPT_B64],
				{ timeout: 1000, windowsHide: true, maxBuffer: 8 * 1024, env: { ...process.env, NARWAL_FS_DRIVE: root } },
			))
			driveType = stdout.trim().toLowerCase()
		} catch {
			throw fsError('narwal/fs-unsupported-path', '无法确认目标驱动器为本地磁盘。')
		}
	}
	if (driveType !== 'fixed' && driveType !== 'removable') {
		throw fsError('narwal/fs-unsupported-path', '不支持浏览网络共享或未识别驱动器。')
	}
}

async function queryLocalWindowsDrives() {
	if (existsSync(WIN_NATIVE_HELPER)) {
		try {
			const { stdout } = await execFileAsync(WIN_NATIVE_HELPER, ['--fs-drives'], {
				timeout: 1200,
				windowsHide: true,
				maxBuffer: 64 * 1024,
			})
			const parsed = JSON.parse(stdout)
			const roots = []
			for (const entry of Array.isArray(parsed?.drives) ? parsed.drives : []) {
				const trimmed = String(entry ?? '').trim()
				if (/^[A-Za-z]:\\$/.test(trimmed)) {
					const letter = trimmed[0].toUpperCase()
					roots.push({ label: `${letter}:`, path: `${letter}:\\`, kind: 'volume' })
				}
			}
			if (roots.length > 0) return roots
		} catch { /* fall back */ }
	}
	try {
		const { stdout } = await execFileAsync(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_DRIVES_SCRIPT_B64],
			{ timeout: 1200, windowsHide: true, maxBuffer: 64 * 1024 },
		)
		const roots = []
		for (const line of stdout.split(/\r?\n/)) {
			const trimmed = line.trim()
			if (/^[A-Za-z]:\\$/.test(trimmed)) {
				const letter = trimmed[0].toUpperCase()
				roots.push({ label: `${letter}:`, path: `${letter}:\\`, kind: 'volume' })
			}
		}
		if (roots.length > 0) return roots
	} catch { /* fall back to home drive only — never probe unclassified letters */ }
	return null
}

/** 非 shell 方式读取 Windows 隐藏/系统目录属性（优先走原生 Win32 helper，杜绝 PowerShell 冷启动）。 */
async function listWindowsHiddenNames(dirPath) {
	if (process.platform !== 'win32') return null
	if (existsSync(WIN_NATIVE_HELPER)) {
		try {
			const { stdout } = await execFileAsync(WIN_NATIVE_HELPER, ['--fs-hidden', '--path', dirPath], {
				timeout: WIN_ATTR_TIMEOUT_MS,
				windowsHide: true,
				maxBuffer: 256 * 1024,
			})
			const parsed = JSON.parse(stdout)
			const hidden = new Set()
			for (const entry of Array.isArray(parsed?.hidden) ? parsed.hidden : []) {
				const name = String(entry ?? '').trim()
				if (name) hidden.add(name.toLowerCase())
			}
			return hidden
		} catch { /* fall back */ }
	}
	try {
		const { stdout } = await execFileAsync(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_HIDDEN_SCRIPT_B64],
			{ timeout: WIN_ATTR_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024, env: { ...process.env, NARWAL_FS_DIR: dirPath } },
		)
		const hidden = new Set()
		for (const line of stdout.split(/\r?\n/)) {
			const name = line.trim()
			if (name) hidden.add(name.toLowerCase())
		}
		return hidden
	} catch {
		return null
	}
}

async function discoverWindowsDrives() {
	const now = Date.now()
	if (now - cachedWinDrives.at < WIN_DRIVE_CACHE_TTL_MS && cachedWinDrives.roots.length > 0) {
		return cachedWinDrives.roots
	}
	if (inFlightWinDrives) return inFlightWinDrives
	inFlightWinDrives = (async () => {
		const queried = await queryLocalWindowsDrives()
		if (queried) {
			cachedWinDrives = { at: Date.now(), roots: queried }
			return queried
		}
		// 无法获取 DriveType 时仅临时返回主目录盘符，绝不写入已验证缓存。
		const homeDrive = /^[A-Za-z]:/.exec(homedir())?.[0]?.toUpperCase()
		return homeDrive ? [{ label: homeDrive, path: `${homeDrive}\\`, kind: 'volume' }] : []
	})().finally(() => {
		inFlightWinDrives = null
	})
	return inFlightWinDrives
}

async function discoverRoots(home) {
	const roots = [{ label: '主目录', path: home, kind: 'home' }]
	const desktop = join(home, 'Desktop')
	const documents = join(home, 'Documents')
	const [hasDesktop, hasDocuments] = await Promise.all([
		access(desktop).then(() => true, () => false),
		access(documents).then(() => true, () => false),
	])
	if (hasDesktop) roots.push({ label: '桌面', path: desktop, kind: 'desktop' })
	if (hasDocuments) roots.push({ label: '文稿', path: documents, kind: 'documents' })

	if (process.platform === 'darwin') {
		try {
			const volumes = await readdir('/Volumes', { withFileTypes: true })
			for (const entry of volumes) {
				if (entry.name.startsWith('.')) continue
				const volPath = join('/Volumes', entry.name)
				if (volPath === '/Volumes/Macintosh HD') continue
				if (entry.isDirectory() || entry.isSymbolicLink()) {
					try {
						const info = await stat(volPath)
						if (info.isDirectory()) roots.push({ label: entry.name, path: volPath, kind: 'volume' })
					} catch { /* unreadable volume */ }
				}
			}
		} catch { /* ignore */ }
		roots.push({ label: '根目录 /', path: '/', kind: 'root' })
	} else if (process.platform === 'win32') {
		roots.push(...await discoverWindowsDrives())
	} else {
		roots.push({ label: '根目录 /', path: '/', kind: 'root' })
	}
	return roots
}

export async function listDesktopDirectory(args = {}) {
	const home = homedir()
	const showHidden = args?.showHidden === true
	const rawPath = typeof args?.path === 'string' ? args.path.trim() : ''
	if (rawPath && (isNetworkPath(rawPath) || /[\u0000-\u001f\u007f]/.test(rawPath))) {
		throw fsError('narwal/fs-unsupported-path', '不支持浏览网络共享路径。')
	}
	const target = rawPath ? resolve(expandTilde(rawPath, home)) : home
	if (isNetworkPath(target)) {
		throw fsError('narwal/fs-unsupported-path', '不支持浏览网络共享路径。')
	}

	await assertLocalWindowsDrive(target)
	await inspectAncestorsBeforeRealpath(target)
	let resolvedTarget = target
	try {
		resolvedTarget = await realpath(target)
	} catch { /* validated by stat below */ }
	if (isNetworkPath(resolvedTarget)) {
		throw fsError('narwal/fs-unsupported-path', '不支持浏览网络共享路径。')
	}

	let targetStat
	try {
		targetStat = await stat(target)
	} catch {
		throw fsError('narwal/fs-not-found', `目录不存在或无权访问：${target}`)
	}
	if (!targetStat.isDirectory()) {
		throw fsError('narwal/fs-not-directory', `目标路径不是目录：${target}`)
	}

	let dirHandle
	try {
		dirHandle = await opendir(target)
	} catch {
		throw fsError('narwal/fs-permission-denied', `无权读取目录：${target}`)
	}

	const winHiddenNames = !showHidden && process.platform === 'win32'
		? await listWindowsHiddenNames(target)
		: null
	const dirs = []
	let scanned = 0
	try {
		for await (const entry of dirHandle) {
			scanned += 1
			if (scanned > MAX_SCAN_ENTRIES) break
			if (!showHidden) {
				if (entry.name.startsWith('.')) continue
				if (process.platform === 'win32') {
					const lower = entry.name.toLowerCase()
					if (entry.name.startsWith('$') || WINDOWS_HIDDEN_AND_SYSTEM_DIRS.has(lower) || winHiddenNames?.has(lower)) continue
				}
			}
			const fullPath = join(target, entry.name)
			let isDir = entry.isDirectory()
			if (!isDir && entry.isSymbolicLink()) {
				try {
					await inspectLinkTargetBeforeRealpath(fullPath)
					const real = await realpath(fullPath)
					if (isNetworkPath(real)) continue
					isDir = (await stat(real)).isDirectory()
				} catch {
					isDir = false
				}
			}
			if (!isDir) continue
			dirs.push({ name: entry.name, path: fullPath, isDirectory: true })
			if (dirs.length >= MAX_ENTRIES) break
		}
	} finally {
		await dirHandle.close().catch(() => {})
	}

	dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))

	// 仅在目录项不太多时附带 Git 仓库标识，避免机械盘大量 stat 拖慢列表。
	if (dirs.length <= 80) {
		await Promise.all(dirs.map(async item => {
			item.isGitRepo = await access(join(item.path, '.git')).then(() => true, () => false)
		}))
	}

	const parentPath = dirname(target)
	const parent = parentPath !== target ? parentPath : null
	const roots = await discoverRoots(home)

	return {
		path: target,
		parent,
		home,
		roots,
		entries: dirs,
	}
}
