/**
 * Agent CLI 会话识别与 Resume 命令适配器 + 持久化存储。
 *
 * 四层会话识别策略（按优先级递增精度）：
 * 1. 命令行显式参数（如 `codex resume <id>` / `claude --resume <id>` / `opencode -s <id>`）；
 * 2. Warp / OSC 协议上报的 `session_id`；
 * 3. PTY 输出尾部扫描（捕获 CLI 退出/启动时打印的 resume 提示命令）；
 * 4. 本地 Agent 会话目录快照识别（~/.claude/projects、~/.codex/sessions、~/.pi/agent/sessions、
 *    ~/.omp/agent/sessions、~/.gemini/antigravity-cli/brain、~/.local/share/opencode/opencode.db）。
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import { TOOL_DISPLAY_NAMES } from './terminal-signals.js'

const RESUME_STORE_FILE = 'remote-terminals-resume.json'
const MAX_PERSISTED_TERMINALS = 30
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

const DEFAULT_BINARIES = Object.freeze({
	claude: 'claude',
	codex: 'codex',
	opencode: 'opencode',
	pi: 'pi',
	omp: 'omp',
	antigravity: 'agy',
	copilot: 'copilot',
	gemini: 'gemini',
	cursor: 'cursor-agent',
	goose: 'goose',
	grok: 'grok',
	amp: 'amp',
	kiro: 'kiro-cli',
	droid: 'droid',
	auggie: 'auggie',
	devin: 'devin',
	'command-code': 'command-code',
})

const WRAPPER_BINARIES = new Set(['sudo', 'env', 'nohup', 'time', 'npx', 'pnpx', 'bunx', 'gh', 'node', 'pwsh', 'powershell', 'cmd'])
const WIN_EXE_SUFFIX_RE = /\.(?:exe|cmd|bat|ps1)$/i
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const SAFE_TERMINAL_ID_RE = /^[A-Za-z0-9_-]{8,128}$/
// PowerShell 识别 ASCII 及 Unicode 弯引号作定界符，严格禁止出现在任何可复用参数中。
const UNSAFE_ARG_CHARS_RE = /[\u0000-\u001f\u007f'"`\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f;&|$<>(){}[\]!\\*?~#%^]/u
const STRICT_UUID_OR_SLUG_RE = /^[A-Za-z0-9_-]{6,128}$/
const TOOL_SESSION_ID_PATTERNS = Object.freeze({
	claude: STRICT_UUID_OR_SLUG_RE,
	codex: STRICT_UUID_OR_SLUG_RE,
	opencode: STRICT_UUID_OR_SLUG_RE,
	antigravity: STRICT_UUID_OR_SLUG_RE,
	copilot: STRICT_UUID_OR_SLUG_RE,
	gemini: STRICT_UUID_OR_SLUG_RE,
	cursor: STRICT_UUID_OR_SLUG_RE,
	goose: STRICT_UUID_OR_SLUG_RE,
	grok: STRICT_UUID_OR_SLUG_RE,
	amp: STRICT_UUID_OR_SLUG_RE,
	kiro: STRICT_UUID_OR_SLUG_RE,
	droid: STRICT_UUID_OR_SLUG_RE,
	auggie: STRICT_UUID_OR_SLUG_RE,
	devin: STRICT_UUID_OR_SLUG_RE,
	'command-code': STRICT_UUID_OR_SLUG_RE,
	pi: /^[A-Za-z0-9._:-]{4,128}$/,
	omp: /^[A-Za-z0-9._:-]{4,128}$/,
})
const ALLOWED_TOOL_EXECUTABLES = Object.freeze({
	claude: new Set(['claude']),
	codex: new Set(['codex']),
	opencode: new Set(['opencode']),
	pi: new Set(['pi']),
	omp: new Set(['omp']),
	antigravity: new Set(['agy', 'antigravity']),
	copilot: new Set(['copilot']),
	gemini: new Set(['gemini']),
	cursor: new Set(['cursor-agent', 'cursor']),
	goose: new Set(['goose']),
	grok: new Set(['grok']),
	amp: new Set(['amp']),
	kiro: new Set(['kiro-cli', 'kiro']),
	droid: new Set(['droid']),
	auggie: new Set(['auggie']),
	devin: new Set(['devin']),
	'command-code': new Set(['command-code']),
})

export function sanitizeSessionId(agentTool, sessionId) {
	if (typeof sessionId !== 'string') return null
	const trimmed = sessionId.trim()
	if (!trimmed || trimmed.length > 128 || trimmed.startsWith('-')) return null
	if (trimmed === 'last' || trimmed === 'latest') return null
	if (trimmed.includes('..') || /\s/.test(trimmed) || UNSAFE_ARG_CHARS_RE.test(trimmed)) return null
	const pattern = TOOL_SESSION_ID_PATTERNS[agentTool]
	if (!pattern) return null
	return pattern.test(trimmed) ? trimmed : null
}

function resolveShellKind(shellName, platform = process.platform) {
	const name = typeof shellName === 'string'
		? shellName.trim().replaceAll('\\', '/').split('/').pop()?.toLowerCase().replace(/^-/, '') ?? ''
		: ''
	if (name === 'cmd' || name === 'cmd.exe') return 'cmd'
	if (name === 'powershell' || name === 'powershell.exe' || name === 'pwsh' || name === 'pwsh.exe') return 'powershell'
	if (name === 'bash' || name === 'bash.exe' || name === 'zsh' || name === 'sh' || name === 'sh.exe') return 'posix'
	return platform === 'win32' ? 'powershell' : 'posix'
}

export function quoteShellArg(arg, { shellKind = resolveShellKind() } = {}) {
	if (typeof arg !== 'string') return ''
	// 剥离控制字符，防止通过换行/NUL 注入第二条命令。
	const clean = arg.replace(/[\u0000-\u001f\u007f]/gu, '')
	if (shellKind === 'powershell') {
		if (/^[A-Za-z0-9_./:=+\\-]+$/.test(clean)) return clean
		// PowerShell 将 ASCII ' 以及 Unicode 弯单引号均视为单引号定界符，全部双写转义。
		return `'${clean.replace(/['\u2018\u2019\u201a\u201b]/gu, m => m + m)}'`
	}
	if (shellKind === 'cmd') {
		if (/^[A-Za-z0-9_./:=+\\-]+$/.test(clean)) return clean
		return `"${clean.replace(/"/g, '""')}"`
	}
	if (/^[A-Za-z0-9_./:=+-]+$/.test(clean)) return clean
	return `'${clean.replace(/'/g, `'\\''`)}'`
}

function normalizeComparePath(value) {
	if (typeof value !== 'string') return ''
	const slash = value.trim().replaceAll('\\', '/').replace(/\/+$/, '')
	return /^[A-Za-z]:(?:\/|$)/.test(slash) ? slash.toLowerCase() : slash
}

function stripWrappedCommand(raw) {
	let trimmed = raw.trim()
	if (/^[&.]\s+/.test(trimmed)) trimmed = trimmed.replace(/^[&.]\s+/, '').trim()
	if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		trimmed = trimmed.slice(1, -1).replace(/''/g, "'")
	}
	return trimmed.trim()
}

function safeExecutable(rawExecutable, agentTool) {
	const fallback = DEFAULT_BINARIES[agentTool]
	if (!fallback) return null
	if (typeof rawExecutable !== 'string' || !rawExecutable.trim()) return fallback
	const cleaned = stripWrappedCommand(rawExecutable)
	if (!cleaned || UNSAFE_ARG_CHARS_RE.test(cleaned) || /\s/.test(cleaned)) return fallback
	// 仅允许白名单内的受信任 CLI 命令名，绝不接受来自不可信 PTY 输出的任意路径或命令。
	const rawBase = cleaned.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? ''
	const base = rawBase.replace(WIN_EXE_SUFFIX_RE, '')
	if (!base || WRAPPER_BINARIES.has(base)) return fallback
	const allowed = ALLOWED_TOOL_EXECUTABLES[agentTool]
	if (!allowed?.has(base)) return fallback
	return base
}

export function buildResumeCommand(agentTool, { executable, sessionId, shellName, platform = process.platform } = {}) {
	if (typeof agentTool !== 'string' || !Object.hasOwn(DEFAULT_BINARIES, agentTool)) return null
	const shellKind = resolveShellKind(shellName, platform)
	const bin = safeExecutable(executable, agentTool)
	if (!bin) return null
	const validId = sanitizeSessionId(agentTool, sessionId)
	const id = validId ? quoteShellArg(validId, { shellKind }) : null
	switch (agentTool) {
		case 'claude':
			return id ? `${bin} --resume ${id}` : `${bin} --continue`
		case 'codex':
			return id ? `${bin} resume ${id}` : `${bin} resume --last`
		case 'opencode':
			return id ? `${bin} --session ${id}` : `${bin} --continue`
		case 'pi':
			return id ? `${bin} --session ${id}` : `${bin} --continue`
		case 'omp':
			return id ? `${bin} --resume=${id}` : `${bin} --continue`
		case 'antigravity':
			return id ? `${bin} --conversation ${id}` : `${bin} --continue`
		case 'copilot':
			return id ? `${bin} --resume ${id}` : `${bin} --continue`
		case 'gemini':
			return id ? `${bin} --resume ${id}` : `${bin} --resume latest`
		case 'cursor':
			return id ? `${bin} --resume ${id}` : `${bin} --continue`
		case 'goose':
			return id ? `${bin} session -r --name ${id}` : `${bin} session -r`
		case 'grok':
			return id ? `${bin} --resume ${id}` : `${bin} --continue`
		case 'amp':
			return id ? `${bin} threads continue ${id}` : `${bin} threads continue --last`
		case 'kiro':
			return `${bin} chat --resume`
		case 'droid':
		case 'auggie':
		case 'devin':
		case 'command-code':
			return id ? `${bin} --resume ${id}` : `${bin} --continue`
		default:
			return null
	}
}

/** 执行前始终按受信任字段重建 Resume 命令，绝不直接执行磁盘上遗留的任意命令串。 */
export function resolveSafeResumeCommand(record, { shellName, platform = process.platform } = {}) {
	if (!record || typeof record !== 'object') return null
	return buildResumeCommand(record.agentTool, {
		executable: record.executable,
		sessionId: record.sessionId,
		shellName,
		platform,
	})
}

export function extractSessionFromCommand(commandLine, agentTool) {
	if (typeof commandLine !== 'string' || !commandLine.trim()) return null
	const line = commandLine.trim()
	const patterns = [
		/(?:--resume|-r)(?:=|\s+)([A-Za-z0-9_.:/-]{4,128})/,
		/(?:--session|-s)(?:=|\s+)([A-Za-z0-9_.:/-]{4,128})/,
		/--conversation(?:=|\s+)([A-Za-z0-9_.:-]{4,128})/,
		/\bresume\s+([A-Za-z0-9_.:-]{6,128})/,
		/\bthreads\s+continue\s+([A-Za-z0-9_.:-]{4,128})/,
	]
	for (const re of patterns) {
		const m = line.match(re)
		const candidate = m?.[1]?.trim()
		if (!candidate || candidate.startsWith('-') || candidate === 'last' || candidate === 'latest') continue
		if (agentTool === 'codex' && candidate === '--last') continue
		return candidate
	}
	return null
}

export function extractSessionFromOutput(agentTool, plainText) {
	if (typeof plainText !== 'string' || !plainText) return null
	const text = plainText.slice(-8192)
	const specific = {
		claude: [
			/claude[^\n]*?--resume(?:=|\s+)([A-Za-z0-9_-]{6,128})/gi,
			/session(?:\s+id)?[:\s]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
		],
		codex: [
			/codex[^\n]*?\bresume\s+([A-Za-z0-9_-]{6,128})/gi,
			/session(?:\s+id)?[:\s]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
		],
		opencode: [
			/opencode[^\n]*?(?:--session|-s)(?:=|\s+)(ses_[A-Za-z0-9_-]{6,128}|[A-Za-z0-9_-]{8,128})/gi,
			/\b(ses_[A-Za-z0-9]{12,64})\b/g,
		],
		antigravity: [
			/agy[^\n]*?--conversation(?:=|\s+)([0-9a-f-]{8,64})/gi,
		],
		omp: [
			/omp[^\n]*?(?:--resume|-r)(?:=|\s+)([A-Za-z0-9_.:-]{6,128})/gi,
		],
		pi: [
			/\bpi[^\n]*?--session(?:=|\s+)([A-Za-z0-9_.:/-]{6,128})/gi,
		],
		copilot: [
			/copilot[^\n]*?(?:--resume|-r)(?:=|\s+)([A-Za-z0-9_-]{6,128})/gi,
		],
		gemini: [
			/gemini[^\n]*?--resume(?:=|\s+)([A-Za-z0-9_-]{6,128})/gi,
		],
		amp: [
			/amp[^\n]*?threads\s+continue\s+(T-[A-Za-z0-9_-]{6,128}|[A-Za-z0-9_-]{6,128})/gi,
		],
	}
	const list = specific[agentTool] ?? [
		/(?:--resume|--session|--conversation)(?:=|\s+)([A-Za-z0-9_-]{6,128})/gi,
	]
	let found = null
	for (const re of list) {
		let m
		while ((m = re.exec(text)) !== null) {
			const candidate = m[1]?.trim()
			if (candidate && !candidate.startsWith('-') && candidate !== 'last' && candidate !== 'latest') {
				found = candidate
			}
		}
		if (found) return found
	}
	return null
}

function encodeClaudeProjectDir(cwd) {
	return cwd.replace(/[^A-Za-z0-9-]/g, '-')
}

function encodePiSessionDir(cwd) {
	const cleaned = cwd.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9-]/g, '-')
	return `--${cleaned}--`
}

async function newestFileMatching(dir, minMtimeMs, predicate) {
	let entries
	try {
		entries = await readdir(dir, { withFileTypes: true })
	} catch {
		return null
	}
	let best = null
	for (const entry of entries) {
		if (!predicate(entry)) continue
		const full = join(dir, entry.name)
		try {
			const info = await stat(full)
			if (info.mtimeMs < minMtimeMs) continue
			if (!best || info.mtimeMs > best.mtimeMs) {
				best = { name: entry.name, path: full, mtimeMs: info.mtimeMs }
			}
		} catch { /* skip */ }
	}
	return best
}

async function readFirstLine(filePath) {
	let fh
	try {
		fh = await open(filePath, 'r')
		const buf = Buffer.alloc(4096)
		const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
		const text = buf.toString('utf8', 0, bytesRead)
		const nl = text.indexOf('\n')
		return nl >= 0 ? text.slice(0, nl) : text
	} catch {
		return ''
	} finally {
		await fh?.close?.().catch(() => {})
	}
}

async function discoverCodexSessionId(home, cwd, minMtimeMs) {
	const root = join(home, '.codex', 'sessions')
	const now = new Date()
	const days = [now, new Date(now.getTime() - 86_400_000)]
	const seenDirs = new Set()
	const candidates = []
	for (const d of days) {
		for (const useUtc of [false, true]) {
			const y = String(useUtc ? d.getUTCFullYear() : d.getFullYear())
			const m = String((useUtc ? d.getUTCMonth() : d.getMonth()) + 1).padStart(2, '0')
			const day = String(useUtc ? d.getUTCDate() : d.getDate()).padStart(2, '0')
			const dir = join(root, y, m, day)
			if (seenDirs.has(dir)) continue
			seenDirs.add(dir)
			let entries
			try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
			for (const entry of entries) {
				if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
				const full = join(dir, entry.name)
				try {
					const info = await stat(full)
					if (info.mtimeMs >= minMtimeMs) candidates.push({ name: entry.name, path: full, mtimeMs: info.mtimeMs })
				} catch { /* skip */ }
			}
		}
	}
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
	const normCwd = normalizeComparePath(cwd)
	for (const item of candidates.slice(0, 8)) {
		const firstLine = await readFirstLine(item.path)
		if (normCwd && firstLine) {
			try {
				const parsed = JSON.parse(firstLine)
				const metaCwd = normalizeComparePath(parsed?.payload?.cwd || parsed?.cwd || '')
				if (metaCwd && metaCwd !== normCwd) continue
			} catch { /* ignore */ }
		}
		const m = item.name.match(UUID_RE)
		if (m) return m[0]
	}
	return null
}

async function resolveCaseInsensitiveSubdir(parentDir, expectedName) {
	const direct = join(parentDir, expectedName)
	if (existsSync(direct)) return direct
	if (process.platform !== 'win32') return direct
	try {
		const target = expectedName.toLowerCase()
		const entries = await readdir(parentDir, { withFileTypes: true })
		const matched = entries.find(e => e.isDirectory() && e.name.toLowerCase() === target)
		if (matched) return join(parentDir, matched.name)
	} catch { /* ignore */ }
	return direct
}

async function discoverOpenCodeSessionId(home, cwd, minMtimeMs) {
	const dbCandidates = []
	if (process.platform === 'win32') {
		if (process.env.LOCALAPPDATA) dbCandidates.push(join(process.env.LOCALAPPDATA, 'opencode', 'opencode.db'))
		dbCandidates.push(join(home, 'AppData', 'Local', 'opencode', 'opencode.db'))
	}
	dbCandidates.push(join(home, '.local', 'share', 'opencode', 'opencode.db'))
	const dbPath = dbCandidates.find(candidate => candidate && existsSync(candidate))
	if (!dbPath) return null
	try {
		const sqlite = await import('node:sqlite')
		const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
		try {
			const normCwd = normalizeComparePath(cwd)
			let row
			if (normCwd) {
				const slashCwd = (cwd || '').replaceAll('\\', '/').replace(/\/+$/, '')
				row = db.prepare('SELECT id, time_updated FROM session WHERE directory = ? OR directory = ? ORDER BY time_updated DESC LIMIT 1')
					.get(slashCwd, (cwd || '').replace(/[\\/]+$/, ''))
				if (!row) {
					const recent = db.prepare('SELECT id, directory, time_updated FROM session ORDER BY time_updated DESC LIMIT 50').all()
					row = recent.find(candidate => normalizeComparePath(candidate?.directory) === normCwd)
				}
			} else {
				row = db.prepare('SELECT id, time_updated FROM session ORDER BY time_updated DESC LIMIT 1').get()
			}
			if (row && typeof row.id === 'string') {
				const updated = Number(row.time_updated || 0)
				const updatedMs = updated > 1e12 ? updated : updated * 1000
				if (updatedMs === 0 || updatedMs >= minMtimeMs) return row.id
			}
		} finally {
			db.close()
		}
	} catch { /* node:sqlite unavailable or schema differs */ }
	return null
}

export async function discoverLocalSessionId(agentTool, { cwd = '', startedAt = Date.now() } = {}) {
	const home = homedir()
	const minMtimeMs = Math.max(0, startedAt - 2500)
	try {
		if (agentTool === 'claude' && cwd) {
			const dir = await resolveCaseInsensitiveSubdir(join(home, '.claude', 'projects'), encodeClaudeProjectDir(cwd))
			const newest = await newestFileMatching(dir, minMtimeMs, e => e.isFile() && e.name.endsWith('.jsonl'))
			if (newest) return newest.name.slice(0, -6)
		}
		if (agentTool === 'codex') {
			return await discoverCodexSessionId(home, cwd, minMtimeMs)
		}
		if (agentTool === 'pi' && cwd) {
			const dir = await resolveCaseInsensitiveSubdir(join(home, '.pi', 'agent', 'sessions'), encodePiSessionDir(cwd))
			const newest = await newestFileMatching(dir, minMtimeMs, e => e.isFile() && e.name.endsWith('.jsonl'))
			if (newest) {
				const stem = newest.name.slice(0, -6)
				const idx = stem.lastIndexOf('_')
				return idx >= 0 ? stem.slice(idx + 1) : stem
			}
		}
		if (agentTool === 'omp' && cwd) {
			const dir = await resolveCaseInsensitiveSubdir(join(home, '.omp', 'agent', 'sessions'), encodePiSessionDir(cwd))
			const newest = await newestFileMatching(dir, minMtimeMs, e => e.isFile() && e.name.endsWith('.jsonl'))
			if (newest) {
				const stem = newest.name.slice(0, -6)
				const idx = stem.lastIndexOf('_')
				return idx >= 0 ? stem.slice(idx + 1) : stem
			}
		}
		if (agentTool === 'antigravity') {
			const dir = join(home, '.gemini', 'antigravity-cli', 'brain')
			const newest = await newestFileMatching(dir, minMtimeMs, e => e.isDirectory() && UUID_RE.test(e.name))
			if (newest) return newest.name
		}
		if (agentTool === 'opencode') {
			return await discoverOpenCodeSessionId(home, cwd, minMtimeMs)
		}
	} catch { /* non-fatal */ }
	return null
}

function renameSyncWithRetry(from, to) {
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			renameSync(from, to)
			return
		} catch (error) {
			if (!TRANSIENT_RENAME_CODES.has(error?.code) || attempt === 4) throw error
			try { Atomics.wait(SLEEP_BUFFER, 0, 0, 15 * (attempt + 1)) } catch { /* ignore */ }
		}
	}
}

export function createAgentResumeRecord({ agentTool, executable, sessionId = null, cwd = '', shellName, platform = process.platform, updatedAt = Date.now() }) {
	if (typeof agentTool !== 'string' || !Object.hasOwn(DEFAULT_BINARIES, agentTool)) return null
	const validSessionId = sanitizeSessionId(agentTool, sessionId)
	const safeBin = safeExecutable(executable, agentTool)
	const resumeCommand = buildResumeCommand(agentTool, { executable: safeBin, sessionId: validSessionId, shellName, platform })
	if (!resumeCommand) return null
	return {
		agentTool,
		agentName: TOOL_DISPLAY_NAMES[agentTool] ?? agentTool,
		executable: safeBin,
		sessionId: validSessionId,
		resumeCommand,
		cwd,
		updatedAt,
	}
}

function writeExclusiveAtomic(targetPath, data) {
	const tmp = `${targetPath}.${randomBytes(8).toString('hex')}.tmp`
	const fd = openSync(tmp, 'wx', 0o600)
	try {
		writeFileSync(fd, data)
	} finally {
		closeSync(fd)
	}
	try {
		renameSyncWithRetry(tmp, targetPath)
	} catch (error) {
		try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
		throw error
	}
}

export function createTerminalResumeStore(stateDir) {
	const filePath = stateDir ? join(stateDir, RESUME_STORE_FILE) : null
	const historyDir = stateDir ? join(stateDir, 'terminal-history') : null
	const MAX_HISTORY_BYTES = 256 * 1024
	let retainedIds = null

	function safeHistoryPath(terminalId) {
		if (!historyDir || typeof terminalId !== 'string') return null
		const trimmed = terminalId.trim()
		// 严格精确 ID 校验，杜绝字符清洗导致的 ID 别名碰撞。
		if (!SAFE_TERMINAL_ID_RE.test(trimmed)) return null
		return join(historyDir, `${trimmed}.log`)
	}

	function load() {
		if (!filePath || !existsSync(filePath)) {
			retainedIds = new Set()
			pruneHistoryDir(retainedIds)
			return []
		}
		try {
			const raw = JSON.parse(readFileSync(filePath, 'utf8'))
			if (!Array.isArray(raw?.terminals)) {
				retainedIds = new Set()
				pruneHistoryDir(retainedIds)
				return []
			}
			const valid = raw.terminals.filter(item => item && typeof item.id === 'string' && SAFE_TERMINAL_ID_RE.test(item.id))
			retainedIds = new Set(valid.map(item => item.id))
			pruneHistoryDir(retainedIds)
			return valid
		} catch {
			return []
		}
	}

	function pruneHistoryDir(activeIds) {
		if (!historyDir || !existsSync(historyDir)) return
		try {
			for (const entry of readdirSync(historyDir, { withFileTypes: true })) {
				if (!entry.isFile() || !entry.name.endsWith('.log')) continue
				const id = entry.name.slice(0, -4)
				if (!activeIds.has(id)) {
					try { rmSync(join(historyDir, entry.name), { force: true }) } catch { /* ignore */ }
				}
			}
		} catch { /* non-fatal */ }
	}

	function save(records) {
		if (!filePath) return
		try {
			mkdirSync(stateDir, { recursive: true, mode: 0o700 })
			const trimmed = records
				.filter(item => item && typeof item.id === 'string' && SAFE_TERMINAL_ID_RE.test(item.id))
				.slice()
				.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
				.slice(0, MAX_PERSISTED_TERMINALS)
			writeExclusiveAtomic(filePath, Buffer.from(JSON.stringify({ version: 1, terminals: trimmed }, null, 2), 'utf8'))
			retainedIds = new Set(trimmed.map(item => item.id))
			pruneHistoryDir(retainedIds)
		} catch { /* non-fatal persistence failure */ }
	}

	function readHistory(terminalId) {
		const path = safeHistoryPath(terminalId)
		if (!path || !existsSync(path)) return ''
		let fd
		try {
			const info = statSync(path)
			if (!info.isFile() || info.size <= 0) return ''
			const toRead = Math.min(info.size, MAX_HISTORY_BYTES)
			const startOffset = info.size - toRead
			fd = openSync(path, 'r')
			const buf = Buffer.alloc(toRead)
			let read = 0
			while (read < toRead) {
				const n = readSync(fd, buf, read, toRead - read, startOffset + read)
				if (n <= 0) break
				read += n
			}
			return buf.subarray(0, read).toString('utf8')
		} catch {
			return ''
		} finally {
			if (fd !== undefined) {
				try { closeSync(fd) } catch { /* ignore */ }
			}
		}
	}

	function writeHistory(terminalId, text) {
		const path = safeHistoryPath(terminalId)
		if (!path || typeof text !== 'string' || !text) return
		// 已从 30 条持久化索引驱逐或关闭的终端，绝不通过延迟落盘重建历史文件。
		if (retainedIds !== null && !retainedIds.has(terminalId.trim())) return
		try {
			mkdirSync(historyDir, { recursive: true, mode: 0o700 })
			const buf = Buffer.from(text, 'utf8')
			const sliced = buf.length > MAX_HISTORY_BYTES ? buf.subarray(buf.length - MAX_HISTORY_BYTES) : buf
			writeExclusiveAtomic(path, sliced)
		} catch { /* non-fatal */ }
	}

	function deleteHistory(terminalId) {
		const path = safeHistoryPath(terminalId)
		if (!path) return
		try { rmSync(path, { force: true }) } catch { /* ignore */ }
	}

	return { load, save, readHistory, writeHistory, deleteHistory, basename }
}
