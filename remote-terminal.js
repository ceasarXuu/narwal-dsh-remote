/**
 * Headless Remote Terminal 管理器（仅移动端可见，桌面端完全无 UI、不注册桌面标签页）。
 *
 * 核心原则：
 * - 移动端画布尺寸 `(cols, rows)` 是唯一权威；`open` 时必须由移动端传入实测尺寸，
 *   并在移动端横竖屏/键盘弹出变化时通过 `resize` 实时同步。
 * - 直接复用 DSH 内置 `ctx.get('subprocess')` PTY 能力，零原生编译依赖，跨 macOS / Windows / Linux。
 * - 集成 Astropath 原生 Shell 补全、智能命名、Harness Agent CLI 识别、实时运行状态追踪，
 *   以及「Agent 自动 resume」能力（持久化记录最后一个 Agent 会话与 resume 命令，支持重启恢复与一键续接）。
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
	createAgentResumeRecord,
	createTerminalResumeStore,
	discoverLocalSessionId,
	extractSessionFromCommand,
	extractSessionFromOutput,
	resolveSafeResumeCommand,
} from './agent-resume.js'
import { PROTOCOL_ENVIRONMENT, TerminalSignals } from './terminal-signals.js'

const SHELL_INTEGRATION_DIR = fileURLToPath(new URL('./shell-integration', import.meta.url))
export const WINDOWS_PSREADLINE_AND_NAMING_BOOTSTRAP = [
	'try {',
	'  Import-Module PSReadLine -ErrorAction Stop',
	'  $m = Get-Module PSReadLine',
	'  if ($m -and $m.Version -ge [Version]"2.2.0") {',
	'    Set-PSReadLineOption -PredictionSource History -PredictionViewStyle InlineView -ErrorAction Stop',
	'    Set-PSReadLineKeyHandler -Key RightArrow,Ctrl+f -Function ForwardChar',
	'    Set-PSReadLineKeyHandler -Key Tab -Function MenuComplete',
	'  }',
	'} catch {}',
	'function global:__NarwalFinishCommand {',
	'  if ($global:__NarwalCommandActive) {',
	'    $global:__NarwalCommandActive = $false',
	'    [Console]::Out.Write("$([char]27)]777;narwal;command_finish$([char]7)")',
	'  }',
	'  $loc = (Get-Location).ProviderPath',
	'  if (-not $loc) { $loc = (Get-Location).Path }',
	'  $cwdB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($loc))',
	'  $homeB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($HOME))',
	'  [Console]::Out.Write("$([char]27)]777;narwal;cwd;$cwdB64;$homeB64$([char]7)")',
	'  try {',
	'    if ($loc -match "^[A-Za-z]:\\\\") {',
	'      $osc7Uri = [Uri]::new($loc).AbsoluteUri',
	'      [Console]::Out.Write("$([char]27)]7;$osc7Uri$([char]7)")',
	'    }',
	'  } catch {}',
	'}',
	'if (-not $global:__NarwalOriginalPrompt) {',
	'  $p = Get-Command prompt -ErrorAction SilentlyContinue',
	'  if ($null -ne $p) {',
	'    $global:__NarwalOriginalPrompt = $p.ScriptBlock',
	'    function global:prompt { try { __NarwalFinishCommand } catch {}; & $global:__NarwalOriginalPrompt }',
	'  }',
	'}',
	'if (-not $global:__NarwalOriginalReadLine) {',
	'  $reader = Get-Command PSConsoleHostReadLine -CommandType Function -ErrorAction SilentlyContinue',
	'  if ($null -ne $reader) {',
	'    $global:__NarwalOriginalReadLine = $reader.ScriptBlock',
	'    function global:PSConsoleHostReadLine {',
	'      $line = & $global:__NarwalOriginalReadLine @args',
	'      try {',
	'        if ($nestedPromptLevel -eq 0 -and $line -is [string] -and -not [string]::IsNullOrWhiteSpace($line)) {',
	'          $trimmed = $line.Trim()',
	'          $work = $trimmed',
	'          if ($work -match "^[&\\.]\\s+(.*)$") { $work = $Matches[1].TrimStart() }',
	'          if ($work -match \'^"([^"]+)"\') { $first = $Matches[1] }',
	'          elseif ($work -match "^\\x27([^\\x27]+)\\x27") { $first = $Matches[1] }',
	'          else { $first = ($work -split "\\s+")[0] }',
	'          $cmdB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($trimmed.Substring(0, [Math]::Min($trimmed.Length, 4096))))',
	'          $exeB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($first))',
	'          [Console]::Out.Write("$([char]27)]777;narwal;command_start;$cmdB64;$exeB64$([char]7)")',
	'          $global:__NarwalCommandActive = $true',
	'        }',
	'      } catch {}',
	'      return $line',
	'    }',
	'  }',
	'}',
	'try { __NarwalFinishCommand } catch {}',
	'$__narwalShell = if ($PSVersionTable.PSEdition -eq "Core") { "pwsh" } else { "powershell" }',
	'$__narwalShellB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($__narwalShell))',
	'[Console]::Out.Write("$([char]27)]777;narwal;boot_ready;$__narwalShellB64$([char]7)")',
].join('\n')

export function prepareShellCompletionLaunch(shell, env, platform = process.platform) {
	const name = shell.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? ''
	if (platform === 'win32') {
		if (name === 'powershell.exe' || name === 'pwsh.exe' || name === 'powershell' || name === 'pwsh') {
			const encoded = Buffer.from(WINDOWS_PSREADLINE_AND_NAMING_BOOTSTRAP, 'utf16le').toString('base64')
			return {
				argv: [shell, '-NoLogo', '-NoExit', '-EncodedCommand', encoded],
				env,
			}
		}
		return { argv: [shell], env }
	}
	if (name === 'zsh') {
		const zdot = join(SHELL_INTEGRATION_DIR, 'zsh')
		if (existsSync(join(zdot, '.zshenv')) && existsSync(join(SHELL_INTEGRATION_DIR, 'completion.zsh'))) {
			const nextEnv = {
				...env,
				NARWAL_SHELL_INTEGRATION: SHELL_INTEGRATION_DIR,
				ZDOTDIR: zdot,
			}
			if (typeof env.ZDOTDIR === 'string' && env.ZDOTDIR.length > 0) {
				nextEnv.NARWAL_ZDOTDIR = env.ZDOTDIR
			}
			return { argv: [shell, '-l', '-i'], env: nextEnv }
		}
		return { argv: [shell, '-l', '-i'], env }
	}
	if (name === 'bash') {
		const rcfile = join(SHELL_INTEGRATION_DIR, 'bash.rc')
		if (existsSync(rcfile)) {
			return {
				argv: [shell, '--rcfile', rcfile, '-i'],
				env: { ...env, NARWAL_SHELL_INTEGRATION: SHELL_INTEGRATION_DIR },
			}
		}
		return { argv: [shell, '-l', '-i'], env }
	}
	return { argv: [shell, '-l'], env }
}

const MAX_SESSIONS = 10
const MAX_INPUT_BYTES = 64 * 1024
const MAX_RING_CHUNKS = 1500
const MAX_RING_BYTES = 2 * 1024 * 1024
const MAX_READ_RESPONSE_BYTES = 512 * 1024
const MAX_CHUNK_JSON_BYTES = 48 * 1024
const HISTORY_FLUSH_MS = 750
const MIN_COLS = 20
const MAX_COLS = 400
const MIN_ROWS = 5
const MAX_ROWS = 200

export const REMOTE_TERMINAL_METHODS = new Set([
	'listRemoteTerminals',
	'openRemoteTerminal',
	'resizeRemoteTerminal',
	'writeRemoteTerminal',
	'readRemoteTerminal',
	'closeRemoteTerminal',
	'markRemoteTerminalRead',
	'setRemoteTerminalAutoResume',
	'runRemoteTerminalResume',
	'renameRemoteTerminal',
	'subscribeRemoteTerminal',
	'unsubscribeRemoteTerminal',
])

function terminalError(code, message) {
	return Object.assign(new Error(message), { code })
}

/** 按严格 JSON 序列化字节上限切分字符串，绝不撕裂代理对、绝不死循环、绝不丢弃尾段。 */
export function splitByMaxJsonBytes(text, maxJsonBytes = MAX_CHUNK_JSON_BYTES) {
	if (typeof text !== 'string' || !text) return []
	if (Buffer.byteLength(JSON.stringify(text), 'utf8') <= maxJsonBytes) return [text]
	const parts = []
	let start = 0
	while (start < text.length) {
		const isHighAt = idx => idx < text.length && text.charCodeAt(idx) >= 0xd800 && text.charCodeAt(idx) <= 0xdbff
		const minStep = (start + 1 < text.length && isHighAt(start)) ? 2 : 1
		let lo = minStep
		let hi = text.length - start
		while (lo < hi) {
			let mid = (lo + hi + 1) >> 1
			if (start + mid < text.length && isHighAt(start + mid - 1)) {
				if (mid - 1 > lo) mid -= 1
				else if (mid + 1 <= hi) mid += 1
				else break
			}
			const size = Buffer.byteLength(JSON.stringify(text.slice(start, start + mid)), 'utf8')
			if (size <= maxJsonBytes) lo = mid
			else hi = mid - 1
		}
		let end = start + lo
		if (end < text.length && isHighAt(end - 1)) {
			end = end - 1 > start ? end - 1 : Math.min(text.length, end + 1)
		}
		parts.push(text.slice(start, end))
		start = end
	}
	return parts
}

function parseDimension(value, min, max, label) {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		throw terminalError('narwal/remote-terminal-invalid-size', `无效的终端尺寸 ${label}（需为 ${min}..${max} 的整数）。`)
	}
	return value
}

async function resolveCwd(rawCwd) {
	if (typeof rawCwd !== 'string' || !rawCwd.trim()) return homedir()
	let candidate = rawCwd.trim()
	if (process.platform === 'win32' && /^[A-Za-z]:$/.test(candidate)) {
		candidate = `${candidate}\\`
	}
	try {
		const info = await stat(candidate)
		if (info.isDirectory()) return candidate
	} catch { /* fall back to home */ }
	return homedir()
}

class HeadlessTerminal {
	constructor(baseInfo, handle, { onOutput, onMeta, onPersist, onFlushHistory, getRemoteViewerCount = null, initialHistory = '', pendingStartupCommand = null, isStartupCancelled = null }) {
		this.baseInfo = baseInfo
		this.handle = handle
		this.onOutput = onOutput
		this.onMeta = onMeta
		this.onPersist = onPersist
		this.onFlushHistory = onFlushHistory
		this.getRemoteViewerCount = getRemoteViewerCount
		this.remoteCols = baseInfo.remoteCols ?? baseInfo.cols
		this.remoteRows = baseInfo.remoteRows ?? baseInfo.rows
		this.sizeSource = baseInfo.sizeSource === 'desktop' ? 'desktop' : 'remote'
		this.seq = 0
		this.ring = []
		this.ringBytes = 0
		this.closed = false
		this.updatedAt = baseInfo.createdAt
		this.autoResume = baseInfo.autoResume === true
		this.customTitle = typeof baseInfo.customTitle === 'string' && baseInfo.customTitle.trim()
			? baseInfo.customTitle.trim()
			: null
		this.lastAgentResume = baseInfo.lastAgentResume ?? null
		this.ops = Promise.resolve()
		this._discoveryTimer = null
		this._historyTimer = null
		this._historyDirty = false
		this._pendingStartupCommand = pendingStartupCommand
		this._isStartupCancelled = isStartupCancelled
		this._startupFallbackTimer = null
		this._discoveryGen = 0

		// Warp 式历史恢复：按严格 JSON 字节上限切片回放进环形缓冲，确保单块绝不超过分页与 Relay 发送上限。
		// 回放尾部强制重置鼠标/焦点/备用屏/括号粘贴模式，避免历史 TUI 状态污染新 Shell 或触发多余协议应答。
		if (typeof initialHistory === 'string' && initialHistory.length > 0) {
			const modeReset = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1049l\x1b[?2004l\x1b[0m'
			const seeded = `${initialHistory}${modeReset}\r\n\x1b[2m─── 已恢复历史记录 ───\x1b[0m\r\n`
			for (const part of splitByMaxJsonBytes(seeded, MAX_CHUNK_JSON_BYTES)) {
				const bytes = Buffer.byteLength(part, 'utf8')
				this.seq += 1
				this.ring.push({ seq: this.seq, data: part, bytes })
				this.ringBytes += bytes
			}
		}

		this.signals = new TerminalSignals({
			initialCwd: baseInfo.cwd,
			homeDirectory: homedir(),
			shellName: baseInfo.shellName || baseInfo.title,
			windowsPaths: process.platform === 'win32',
			onUpdate: () => {
				if (this.closed) return
				this.updatedAt = Date.now()
				this.onMeta?.({ kind: 'updated', terminal: this.info })
			},
			onBootReady: () => {
				this.#flushPendingStartupCommand()
			},
			onAgentEvent: event => {
				this.#handleAgentEvent(event)
			},
			onProtocolReply: reply => {
				void this.writeProtocolReply(reply).catch(() => {})
			},
		})

		if (this._pendingStartupCommand) {
			// 兜底定时器：若宿主 Shell 未加载集成脚本，1.6s 后仍自动执行 resume 命令
			this._startupFallbackTimer = setTimeout(() => {
				this._startupFallbackTimer = null
				this.#flushPendingStartupCommand()
			}, 1600)
		}

		this.drained = this.#pump()
	}

	#flushPendingStartupCommand() {
		if (!this._pendingStartupCommand || this.closed || this.baseInfo.state !== 'running') return
		if (this._isStartupCancelled?.()) {
			this._pendingStartupCommand = null
			return
		}
		const cmd = this._pendingStartupCommand
		this._pendingStartupCommand = null
		if (this._startupFallbackTimer) {
			clearTimeout(this._startupFallbackTimer)
			this._startupFallbackTimer = null
		}
		// 稍微留 180ms 让提示符完全输出后再注入命令
		setTimeout(() => {
			if (this.closed || this.baseInfo.state !== 'running' || this._isStartupCancelled?.()) return
			void this.write(`${cmd}\r`).catch(() => {})
		}, 180)
	}

	#updateLastAgentResume(nextRecord) {
		if (this.closed || !nextRecord) return
		const prev = this.lastAgentResume
		const same = prev &&
			prev.agentTool === nextRecord.agentTool &&
			prev.sessionId === nextRecord.sessionId &&
			prev.resumeCommand === nextRecord.resumeCommand &&
			prev.cwd === nextRecord.cwd
		if (same) return
		this.lastAgentResume = nextRecord
		this.updatedAt = Date.now()
		this.onPersist?.()
		this.onMeta?.({ kind: 'updated', terminal: this.info })
	}

	#scheduleLocalSessionDiscovery(agentTool, executable, cwd, startedAt, delayMs) {
		if (this._discoveryTimer) clearTimeout(this._discoveryTimer)
		const gen = ++this._discoveryGen
		this._discoveryTimer = setTimeout(() => {
			this._discoveryTimer = null
			if (this.closed) return
			void discoverLocalSessionId(agentTool, { cwd, startedAt }).then(sessionId => {
				if (this.closed || gen !== this._discoveryGen || !sessionId) return
				if (this.lastAgentResume?.agentTool !== agentTool) return
				const upgraded = createAgentResumeRecord({
					agentTool,
					executable: executable || this.lastAgentResume.executable,
					sessionId,
					cwd: cwd || this.lastAgentResume.cwd,
					shellName: this.baseInfo.shellName,
				})
				this.#updateLastAgentResume(upgraded)
			}).catch(() => {})
		}, delayMs)
	}

	#handleAgentEvent(event) {
		if (!event?.agentTool) return
		if (event.kind === 'start') {
			const explicitId = extractSessionFromCommand(event.command, event.agentTool)
			const rec = createAgentResumeRecord({
				agentTool: event.agentTool,
				executable: event.executable,
				sessionId: explicitId,
				cwd: event.cwd || this.baseInfo.cwd,
				shellName: this.baseInfo.shellName,
			})
			this.#updateLastAgentResume(rec)
			if (!explicitId) {
				// Agent CLI 通常在启动后 1~4 秒创建本地 session 文件，异步探测精准 sessionId
				this.#scheduleLocalSessionDiscovery(event.agentTool, event.executable, event.cwd || this.baseInfo.cwd, event.startedAt ?? Date.now(), 3200)
			}
			return
		}
		if (event.kind === 'session' && event.sessionId) {
			const rec = createAgentResumeRecord({
				agentTool: event.agentTool,
				executable: event.executable || this.lastAgentResume?.executable,
				sessionId: event.sessionId,
				cwd: event.cwd || this.lastAgentResume?.cwd || this.baseInfo.cwd,
				shellName: this.baseInfo.shellName,
			})
			this.#updateLastAgentResume(rec)
			return
		}
		if (event.kind === 'finish') {
			const fromOutput = extractSessionFromOutput(event.agentTool, event.outputTail)
			const knownId = fromOutput || (this.lastAgentResume?.agentTool === event.agentTool ? this.lastAgentResume.sessionId : null)
			const rec = createAgentResumeRecord({
				agentTool: event.agentTool,
				executable: event.executable || this.lastAgentResume?.executable,
				sessionId: knownId,
				cwd: event.cwd || this.lastAgentResume?.cwd || this.baseInfo.cwd,
				shellName: this.baseInfo.shellName,
			})
			this.#updateLastAgentResume(rec)
			if (!knownId) {
				this.#scheduleLocalSessionDiscovery(event.agentTool, event.executable, event.cwd || this.baseInfo.cwd, event.startedAt ?? Date.now(), 250)
			}
		}
	}

	setAutoResume(enabled) {
		const next = enabled === true
		if (this.autoResume !== next) {
			this.autoResume = next
			this.updatedAt = Date.now()
			this.onPersist?.()
			this.onMeta?.({ kind: 'updated', terminal: this.info })
		}
		return this.info
	}

	rename(title) {
		const next = typeof title === 'string' && title.trim() ? title.trim().slice(0, 80) : null
		if (this.customTitle !== next) {
			this.customTitle = next
			this.updatedAt = Date.now()
			this.onPersist?.()
			this.onMeta?.({ kind: 'updated', terminal: this.info })
		}
		return this.info
	}

	get info() {
		const sig = this.signals.snapshot(this.baseInfo.state)
		const viewerCount = typeof this.getRemoteViewerCount === 'function'
			? Math.max(0, Number(this.getRemoteViewerCount(this.baseInfo.id)) || 0)
			: 0
		return {
			id: this.baseInfo.id,
			workspaceId: this.baseInfo.workspaceId ?? null,
			title: this.customTitle || sig.title || this.baseInfo.title,
			customTitle: this.customTitle,
			cwd: sig.cwd || this.baseInfo.cwd,
			cols: this.baseInfo.cols,
			rows: this.baseInfo.rows,
			remoteCols: this.remoteCols,
			remoteRows: this.remoteRows,
			sizeSource: this.sizeSource,
			remoteViewerCount: viewerCount,
			state: this.baseInfo.state,
			exitCode: this.baseInfo.exitCode ?? null,
			createdAt: this.baseInfo.createdAt,
			updatedAt: this.updatedAt,
			agentTool: sig.agentTool,
			activityState: sig.activityState,
			commandRunning: sig.commandRunning,
			turnRunning: sig.turnRunning,
			runningCommand: sig.runningCommand,
			commandStartedAt: sig.commandStartedAt,
			commandElapsedMs: sig.commandElapsedMs,
			attentionEvent: sig.attentionEvent,
			statusSummary: sig.statusSummary,
			autoResume: this.autoResume,
			lastAgentResume: this.lastAgentResume,
		}
	}

	#enqueue(fn) {
		const next = this.ops.then(fn)
		this.ops = next.catch(() => {})
		return next
	}

	#scheduleHistoryFlush() {
		this._historyDirty = true
		if (this._historyTimer || !this.onFlushHistory) return
		this._historyTimer = setTimeout(() => {
			this._historyTimer = null
			this.flushHistoryNow()
		}, HISTORY_FLUSH_MS)
	}

	flushHistoryNow() {
		if (!this._historyDirty || !this.onFlushHistory) return
		this._historyDirty = false
		if (this._historyTimer) {
			clearTimeout(this._historyTimer)
			this._historyTimer = null
		}
		if (this.ring.length === 0) return
		const joined = this.ring.map(entry => entry.data).join('')
		this.onFlushHistory(this.baseInfo.id, joined)
	}

	#record(data) {
		if (this.closed) return
		const parts = splitByMaxJsonBytes(data, MAX_CHUNK_JSON_BYTES)
		if (parts.length === 0) return
		this.updatedAt = Date.now()
		this.signals.observe(data)
		for (const part of parts) {
			const bytes = Buffer.byteLength(part, 'utf8')
			this.seq += 1
			const entry = { seq: this.seq, data: part, bytes }
			this.ring.push(entry)
			this.ringBytes += bytes
			while (this.ring.length > MAX_RING_CHUNKS || this.ringBytes > MAX_RING_BYTES) {
				const dropped = this.ring.shift()
				if (!dropped) break
				this.ringBytes -= dropped.bytes
			}
			const snapshot = this.info
			this.onOutput({
				terminalId: snapshot.id,
				seq: entry.seq,
				data: part,
				state: snapshot.state,
				exitCode: snapshot.exitCode,
				cols: snapshot.cols,
				rows: snapshot.rows,
				terminal: snapshot,
			})
		}
		this.#scheduleHistoryFlush()
	}

	async #pump() {
		const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
		const outcome = this.handle.done.catch(() => null)
		try {
			for await (const chunk of this.handle.output) {
				const text = decoder.decode(chunk, { stream: true })
				if (text) this.#record(text)
			}
			const tail = decoder.decode()
			if (tail) this.#record(tail)
			const result = await outcome
			this.baseInfo = { ...this.baseInfo, state: result ? 'exited' : 'failed', exitCode: result?.exitCode ?? null }
		} catch {
			this.baseInfo = { ...this.baseInfo, state: 'failed', exitCode: null }
		}
		if (this._discoveryTimer) { clearTimeout(this._discoveryTimer); this._discoveryTimer = null }
		if (this._startupFallbackTimer) { clearTimeout(this._startupFallbackTimer); this._startupFallbackTimer = null }
		if (this.closed) {
			this.signals.dispose()
			return
		}
		this.signals.finishCommand()
		this.signals.dispose()
		this.flushHistoryNow()
		this.updatedAt = Date.now()
		const snapshot = this.info
		this.onOutput({
			terminalId: snapshot.id,
			seq: this.seq,
			data: '',
			state: snapshot.state,
			exitCode: snapshot.exitCode,
			cols: snapshot.cols,
			rows: snapshot.rows,
			terminal: snapshot,
		})
		this.onMeta?.({ kind: 'updated', terminal: snapshot })
	}

	read(sinceSeq = 0, uptoSeq = null) {
		const cursor = typeof sinceSeq === 'number' && Number.isInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0
		const maxSeq = typeof uptoSeq === 'number' && Number.isInteger(uptoSeq) && uptoSeq >= 0 ? uptoSeq : null
		const terminalInfo = this.info
		const envelopeBytes = Buffer.byteLength(JSON.stringify({
			id: 'x'.repeat(256),
			ok: true,
			value: {
				terminal: terminalInfo,
				fromSeq: cursor,
				seq: this.seq,
				latestSeq: this.seq,
				hasMore: true,
				nextSinceSeq: this.seq,
				chunks: [],
			},
		}), 'utf8') + 256
		const chunks = []
		let budget = envelopeBytes
		let lastSeq = cursor
		let hasMore = false
		for (const entry of this.ring) {
			if (entry.seq <= cursor) continue
			if (maxSeq !== null && entry.seq > maxSeq) break
			const item = { seq: entry.seq, data: entry.data }
			const cost = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
			if (budget + cost > MAX_READ_RESPONSE_BYTES) {
				hasMore = true
				break
			}
			chunks.push(item)
			budget += cost
			lastSeq = entry.seq
		}
		const effectiveLatest = maxSeq !== null ? Math.min(this.seq, maxSeq) : this.seq
		if (!hasMore && chunks.length === 0) lastSeq = Math.max(cursor, effectiveLatest)
		return {
			terminal: terminalInfo,
			fromSeq: cursor,
			seq: hasMore ? lastSeq : effectiveLatest,
			latestSeq: this.seq,
			hasMore,
			nextSinceSeq: hasMore ? lastSeq : null,
			chunks,
		}
	}

	markRead() {
		this.signals.markRead()
		return { terminal: this.info }
	}

	write(data, { isCancelled } = {}) {
		if (typeof data !== 'string') throw terminalError('narwal/remote-terminal-bad-input', '终端输入必须为字符串。')
		if (Buffer.byteLength(data, 'utf8') > MAX_INPUT_BYTES) {
			throw terminalError('narwal/remote-terminal-bad-input', '单次终端输入过大。')
		}
		return this.#enqueue(async () => {
			if (isCancelled?.()) throw terminalError('narwal/remote-terminal-cancelled', '终端写入已取消。')
			if (this.closed || this.baseInfo.state !== 'running') {
				throw terminalError('narwal/remote-terminal-stopped', '该远程终端已结束运行。')
			}
			this.signals.noteUserInput()
			await this.handle.write(data)
			return { ok: true }
		})
	}

	writeProtocolReply(data) {
		if (typeof data !== 'string' || !data) return Promise.resolve({ ok: false })
		return this.#enqueue(async () => {
			if (this.closed || this.baseInfo.state !== 'running') return { ok: false }
			await this.handle.write(data)
			return { ok: true }
		})
	}

	resize(cols, rows, { sizeSource = 'remote' } = {}) {
		return this.#enqueue(async () => {
			if (this.closed || this.baseInfo.state !== 'running') return { terminal: this.info, resized: false }
			const prevSource = this.sizeSource
			const prevRemoteCols = this.remoteCols
			const prevRemoteRows = this.remoteRows
			if (sizeSource === 'desktop') {
				this.sizeSource = 'desktop'
			} else {
				this.remoteCols = cols
				this.remoteRows = rows
				this.sizeSource = 'remote'
			}
			const dimsChanged = cols !== this.baseInfo.cols || rows !== this.baseInfo.rows
			if (dimsChanged) {
				this.signals.noteResize()
				await this.handle.resize(cols, rows)
				this.baseInfo = { ...this.baseInfo, cols, rows }
			}
			if (dimsChanged || this.sizeSource !== prevSource || this.remoteCols !== prevRemoteCols || this.remoteRows !== prevRemoteRows) {
				this.updatedAt = Date.now()
				this.onPersist?.()
			}
			return { terminal: this.info, resized: true }
		})
	}

	close() {
		if (this.closeTask) return this.closeTask
		this.closed = true
		this.flushHistoryNow()
		if (this._discoveryTimer) { clearTimeout(this._discoveryTimer); this._discoveryTimer = null }
		if (this._historyTimer) { clearTimeout(this._historyTimer); this._historyTimer = null }
		if (this._startupFallbackTimer) { clearTimeout(this._startupFallbackTimer); this._startupFallbackTimer = null }
		this.signals.dispose()
		this.closeTask = this.#enqueue(async () => {
			try { await this.handle.terminate() } catch { /* already exited */ }
			await this.drained
		})
		return this.closeTask
	}
}

export function createRemoteTerminalManager(ctx, publishEvent, publishMeta, options = {}) {
	const sessions = new Map()
	const dormant = new Map()
	const reviving = new Map()
	const pendingStarts = new Map()
	const cancelledIds = new Set()
	const pendingSpawns = new Set()
	let spawning = 0
	const lifetime = new AbortController()
	const emitMeta = typeof publishMeta === 'function' ? publishMeta : () => {}
	const getRemoteViewerCount = typeof options.getRemoteViewerCount === 'function'
		? id => Math.max(0, Number(options.getRemoteViewerCount(id)) || 0)
		: () => 0
	const store = createTerminalResumeStore(options.stateDir)
	const validDim = (val, min, max) => (typeof val === 'number' && Number.isInteger(val) && val >= min && val <= max ? val : null)
	let lastKnownRemoteSize = { cols: 52, rows: 28 }

	function rememberRemoteSize(cols, rows) {
		const c = validDim(cols, MIN_COLS, MAX_COLS)
		const r = validDim(rows, MIN_ROWS, MAX_ROWS)
		if (c !== null && r !== null) lastKnownRemoteSize = { cols: c, rows: r }
	}

	function dormantInfo(item) {
		return { ...item, remoteViewerCount: getRemoteViewerCount(item.id) }
	}

	// Warp 式持久化：DSH 重启后恢复所有未手动关闭的终端记录（含历史输出与可选 Agent 自动 resume）
	const loadedRecords = store.load()
	let newestSizeAt = -1
	for (const saved of loadedRecords) {
		const rCols = validDim(saved.remoteCols, MIN_COLS, MAX_COLS)
		const rRows = validDim(saved.remoteRows, MIN_ROWS, MAX_ROWS)
		const ts = Number(saved.updatedAt ?? saved.createdAt ?? 0)
		if (rCols !== null && rRows !== null && ts >= newestSizeAt) {
			newestSizeAt = ts
			lastKnownRemoteSize = { cols: rCols, rows: rRows }
		}
	}
	for (const saved of loadedRecords) {
		const customTitle = typeof saved.customTitle === 'string' && saved.customTitle.trim() ? saved.customTitle.trim() : null
		const rCols = validDim(saved.remoteCols, MIN_COLS, MAX_COLS) ?? lastKnownRemoteSize.cols
		const rRows = validDim(saved.remoteRows, MIN_ROWS, MAX_ROWS) ?? lastKnownRemoteSize.rows
		dormant.set(saved.id, {
			id: saved.id,
			workspaceId: saved.workspaceId ?? null,
			title: customTitle || saved.lastAgentResume?.agentName || saved.title || 'Terminal',
			customTitle,
			cwd: saved.lastAgentResume?.cwd || saved.cwd || homedir(),
			cols: rCols,
			rows: rRows,
			remoteCols: rCols,
			remoteRows: rRows,
			sizeSource: 'remote',
			remoteViewerCount: 0,
			state: 'dormant',
			exitCode: null,
			createdAt: saved.createdAt ?? saved.updatedAt ?? Date.now(),
			updatedAt: saved.updatedAt ?? Date.now(),
			agentTool: saved.lastAgentResume?.agentTool ?? null,
			activityState: 'idle',
			commandRunning: false,
			turnRunning: false,
			runningCommand: null,
			commandStartedAt: null,
			commandElapsedMs: null,
			attentionEvent: null,
			statusSummary: null,
			autoResume: saved.autoResume === true,
			lastAgentResume: saved.lastAgentResume ?? null,
		})
	}

	function persistAll() {
		const records = []
		for (const session of sessions.values()) {
			const info = session.info
			records.push({
				id: info.id,
				workspaceId: info.workspaceId,
				title: info.title,
				customTitle: info.customTitle ?? null,
				cwd: info.cwd,
				remoteCols: info.remoteCols,
				remoteRows: info.remoteRows,
				sizeSource: info.sizeSource,
				createdAt: info.createdAt,
				updatedAt: info.updatedAt,
				autoResume: info.autoResume,
				lastAgentResume: info.lastAgentResume,
			})
		}
		for (const item of dormant.values()) {
			records.push({
				id: item.id,
				workspaceId: item.workspaceId,
				title: item.title,
				customTitle: item.customTitle ?? null,
				cwd: item.cwd,
				remoteCols: item.remoteCols ?? lastKnownRemoteSize.cols,
				remoteRows: item.remoteRows ?? lastKnownRemoteSize.rows,
				sizeSource: item.sizeSource ?? 'remote',
				createdAt: item.createdAt,
				updatedAt: item.updatedAt,
				autoResume: item.autoResume,
				lastAgentResume: item.lastAgentResume,
			})
		}
		store.save(records)
	}

	function getSubprocess() {
		const subprocess = ctx?.get?.('subprocess')
		if (!subprocess || typeof subprocess.spawnTerminal !== 'function') {
			throw terminalError('narwal/remote-terminal-unavailable', '桌面端当前不支持 Headless 远程终端。')
		}
		return subprocess
	}

	function getSession(id) {
		if (typeof id !== 'string' || !id.trim()) {
			throw terminalError('narwal/remote-terminal-not-found', '缺少终端 ID。')
		}
		const session = sessions.get(id.trim())
		if (!session) throw terminalError('narwal/remote-terminal-not-found', '该远程终端不存在或已关闭。')
		return session
	}

	async function spawnTerminalInstance({
		id = randomUUID(),
		cols,
		rows,
		cwd,
		workspaceId = null,
		autoResume = false,
		customTitle = null,
		lastAgentResume = null,
		pendingStartupCommand = null,
		isCancelled = null,
	}) {
		const aborted = () => lifetime.signal.aborted || cancelledIds.has(id) || isCancelled?.() === true
		let resolveSpawn
		const spawnGate = new Promise(resolve => { resolveSpawn = resolve })
		pendingSpawns.add(spawnGate)
		let handle
		try {
			if (aborted()) throw terminalError('narwal/remote-terminal-cancelled', '终端启动已取消。')
			const resolvedCwd = await resolveCwd(cwd)
			if (aborted()) throw terminalError('narwal/remote-terminal-cancelled', '终端启动已取消。')
			const subprocess = getSubprocess()
			const envInfo = typeof subprocess.terminalEnvironment === 'function'
				? await subprocess.terminalEnvironment(lifetime.signal)
				: {}
			if (aborted()) throw terminalError('narwal/remote-terminal-cancelled', '终端启动已取消。')
			const defaultShell = envInfo?.defaultShell || (process.platform === 'win32' ? 'powershell.exe' : '/bin/sh')
			const shell = typeof subprocess.resolveExecutable === 'function'
				? await subprocess.resolveExecutable(defaultShell, undefined, lifetime.signal)
				: defaultShell
			if (aborted()) throw terminalError('narwal/remote-terminal-cancelled', '终端启动已取消。')
			const baseEnv = {
				...process.env,
				...(envInfo?.env && typeof envInfo.env === 'object' ? envInfo.env : {}),
			}
			const env = {
				...baseEnv,
				...PROTOCOL_ENVIRONMENT,
				TERM: 'xterm-256color',
				COLORTERM: 'truecolor',
				TERM_PROGRAM: 'Narwal',
				LANG: baseEnv.LANG || baseEnv.LC_ALL || 'en_US.UTF-8',
			}
			const launch = prepareShellCompletionLaunch(shell, env)
			handle = await subprocess.spawnTerminal({
				argv: launch.argv,
				cwd: resolvedCwd,
				cols,
				rows,
				env: launch.env,
				terminalType: 'xterm-256color',
				graceMs: 1000,
				signal: lifetime.signal,
			})
			// 若在 spawn 异步等待期间收到 closeRemoteTerminal 显式关闭，立即终止 PTY 并清理；若仅为传输中断/管理器关闭，只终止晚到的 PTY 并保留休眠记录与历史，供下次重连恢复（R13-04）。
			if (aborted()) {
				try { await handle.terminate() } catch { /* already exited */ }
				if (cancelledIds.has(id)) {
					dormant.delete(id)
					store.deleteHistory(id)
					throw terminalError('narwal/remote-terminal-not-found', '该远程终端已关闭。')
				}
				throw terminalError('narwal/remote-terminal-cancelled', '终端启动已取消。')
			}
			const shellName = basename(shell)
			const safeStartup = pendingStartupCommand && typeof pendingStartupCommand === 'object'
				? resolveSafeResumeCommand(pendingStartupCommand, { shellName })
				: null
			const baseInfo = {
				id,
				workspaceId,
				title: basename(resolvedCwd) || shellName,
				shellName,
				cwd: resolvedCwd,
				cols,
				rows,
				remoteCols: cols,
				remoteRows: rows,
				sizeSource: 'remote',
				state: 'running',
				exitCode: null,
				createdAt: Date.now(),
				autoResume,
				customTitle,
				lastAgentResume,
			}
			const terminal = new HeadlessTerminal(baseInfo, handle, {
				onOutput: payload => publishEvent(payload),
				onMeta: payload => emitMeta(payload),
				onPersist: persistAll,
				onFlushHistory: (termId, text) => store.writeHistory(termId, text),
				getRemoteViewerCount,
				initialHistory: store.readHistory(id),
				pendingStartupCommand: safeStartup,
				isStartupCancelled: isCancelled,
			})
			dormant.delete(id)
			sessions.set(id, terminal)
			persistAll()
			emitMeta({ kind: 'opened', terminal: terminal.info })
			return terminal
		} finally {
			pendingSpawns.delete(spawnGate)
			resolveSpawn?.()
		}
	}

	async function open(args, opts = {}) {
		lifetime.signal.throwIfAborted()
		const cols = parseDimension(args?.cols, MIN_COLS, MAX_COLS, 'cols')
		const rows = parseDimension(args?.rows, MIN_ROWS, MAX_ROWS, 'rows')
		if (opts?.fromDesktop !== true) rememberRemoteSize(cols, rows)
		const workspaceId = typeof args?.workspaceId === 'string' && args.workspaceId.trim()
			? args.workspaceId.trim().slice(0, 256)
			: null
		if (sessions.size + spawning >= MAX_SESSIONS) {
			throw terminalError('narwal/remote-terminal-limit', `最多同时打开 ${MAX_SESSIONS} 个远程终端。`)
		}
		const id = randomUUID()
		spawning += 1
		const task = (async () => {
			try {
				const terminal = await spawnTerminalInstance({
					id,
					cols,
					rows,
					cwd: args?.cwd,
					workspaceId,
					autoResume: args?.autoResume === true,
					isCancelled: opts?.isCancelled ?? null,
				})
				return { terminal: terminal.info }
			} finally {
				spawning -= 1
				if (pendingStarts.get(id) === task) pendingStarts.delete(id)
			}
		})()
		pendingStarts.set(id, task)
		return task
	}

	async function reviveDormant(id, cols, rows, runResume = true, isCancelled = null) {
		if (cancelledIds.has(id)) throw terminalError('narwal/remote-terminal-not-found', '该远程终端不存在或已关闭。')
		if (isCancelled?.() === true) throw terminalError('narwal/remote-terminal-cancelled', '终端启动已取消。')
		if (sessions.has(id)) return sessions.get(id)
		if (reviving.has(id)) return reviving.get(id)
		const saved = dormant.get(id)
		if (!saved) throw terminalError('narwal/remote-terminal-not-found', '该远程终端不存在或已关闭。')
		if (sessions.size + spawning >= MAX_SESSIONS) {
			throw terminalError('narwal/remote-terminal-limit', `最多同时打开 ${MAX_SESSIONS} 个远程终端。`)
		}
		const safeCols = Number.isInteger(cols) && cols >= MIN_COLS && cols <= MAX_COLS ? cols : 80
		const safeRows = Number.isInteger(rows) && rows >= MIN_ROWS && rows <= MAX_ROWS ? rows : 24
		const startupRecord = runResume && saved.lastAgentResume ? saved.lastAgentResume : null
		spawning += 1
		const task = (async () => {
			try {
				return await spawnTerminalInstance({
					id: saved.id,
					cols: safeCols,
					rows: safeRows,
					cwd: saved.lastAgentResume?.cwd || saved.cwd,
					workspaceId: saved.workspaceId,
					autoResume: saved.autoResume,
					customTitle: saved.customTitle ?? null,
					lastAgentResume: saved.lastAgentResume,
					pendingStartupCommand: startupRecord,
					isCancelled,
				})
			} finally {
				spawning -= 1
				if (reviving.get(id) === task) reviving.delete(id)
			}
		})()
		reviving.set(id, task)
		return task
	}

	async function invoke(method, args, opts = {}) {
		switch (method) {
			case 'listRemoteTerminals': {
				const list = [
					...Array.from(sessions.values(), s => s.info),
					...Array.from(dormant.values(), item => dormantInfo(item)),
				]
				return { terminals: list }
			}
			case 'openRemoteTerminal':
				return open(args, opts)
			case 'resizeRemoteTerminal': {
				const id = typeof args?.terminalId === 'string' ? args.terminalId.trim() : ''
				const cols = parseDimension(args?.cols, MIN_COLS, MAX_COLS, 'cols')
				const rows = parseDimension(args?.rows, MIN_ROWS, MAX_ROWS, 'rows')
				rememberRemoteSize(cols, rows)
				if (!sessions.has(id) && dormant.has(id)) {
					const item = dormant.get(id)
					item.cols = cols
					item.rows = rows
					item.remoteCols = cols
					item.remoteRows = rows
					item.sizeSource = 'remote'
					persistAll()
					const snap = dormantInfo(item)
					emitMeta({ kind: 'updated', terminal: snap })
					return { terminal: snap, resized: false }
				}
				const result = await getSession(id).resize(cols, rows, { sizeSource: 'remote' })
				emitMeta({ kind: 'updated', terminal: result.terminal })
				return result
			}
			case 'writeRemoteTerminal':
				return getSession(args?.terminalId).write(args?.data, opts)
			case 'readRemoteTerminal': {
				const id = typeof args?.terminalId === 'string' ? args.terminalId.trim() : ''
				if (!sessions.has(id) && dormant.has(id)) {
					const saved = dormant.get(id)
					const reqCols = validDim(args?.cols, MIN_COLS, MAX_COLS)
					const reqRows = validDim(args?.rows, MIN_ROWS, MAX_ROWS)
					if (reqCols !== null && reqRows !== null) rememberRemoteSize(reqCols, reqRows)
					const revived = await reviveDormant(
						id,
						reqCols ?? saved.remoteCols ?? saved.cols,
						reqRows ?? saved.remoteRows ?? saved.rows,
						saved.autoResume === true,
						opts?.isCancelled ?? null,
					)
					return revived.read(0)
				}
				const session = getSession(id)
				const expected = args?.expectedCreatedAt
				const instanceMismatch = expected !== undefined && expected !== null
					&& String(session.info.createdAt) !== String(expected)
				return session.read(instanceMismatch ? 0 : args?.sinceSeq, instanceMismatch ? null : args?.uptoSeq)
			}
			case 'markRemoteTerminalRead': {
				const id = typeof args?.terminalId === 'string' ? args.terminalId.trim() : ''
				if (!sessions.has(id) && dormant.has(id)) {
					return { terminal: dormant.get(id) }
				}
				return getSession(id).markRead()
			}
			case 'renameRemoteTerminal': {
				const id = typeof args?.terminalId === 'string' ? args.terminalId.trim() : ''
				const next = typeof args?.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 80) : null
				if (!sessions.has(id) && dormant.has(id)) {
					const item = dormant.get(id)
					item.customTitle = next
					item.title = next || item.lastAgentResume?.agentName || basename(item.cwd) || 'Terminal'
					item.updatedAt = Date.now()
					persistAll()
					emitMeta({ kind: 'updated', terminal: item })
					return { terminal: item }
				}
				return { terminal: getSession(id).rename(next) }
			}
			case 'setRemoteTerminalAutoResume': {
				const id = typeof args?.terminalId === 'string' ? args.terminalId.trim() : ''
				const enabled = args?.enabled === true
				if (!sessions.has(id) && dormant.has(id)) {
					const item = dormant.get(id)
					item.autoResume = enabled
					item.updatedAt = Date.now()
					persistAll()
					emitMeta({ kind: 'updated', terminal: item })
					return { terminal: item }
				}
				return { terminal: getSession(id).setAutoResume(enabled) }
			}
			case 'runRemoteTerminalResume': {
				const id = typeof args?.terminalId === 'string' ? args.terminalId.trim() : ''
				if (!sessions.has(id) && dormant.has(id)) {
					const saved = dormant.get(id)
					const safeCmd = resolveSafeResumeCommand(saved.lastAgentResume)
					if (!safeCmd) {
						throw terminalError('narwal/remote-terminal-no-resume', '当前终端还没有可恢复的 Agent 会话记录。')
					}
					const revived = await reviveDormant(id, args?.cols ?? saved.cols, args?.rows ?? saved.rows, true, opts?.isCancelled ?? null)
					return { terminal: revived.info, resumed: true, command: resolveSafeResumeCommand(saved.lastAgentResume, { shellName: revived.baseInfo.shellName }) ?? safeCmd }
				}
				const session = getSession(id)
				const record = session.lastAgentResume
				const safeCmd = resolveSafeResumeCommand(record, { shellName: session.baseInfo.shellName })
				if (!safeCmd) {
					throw terminalError('narwal/remote-terminal-no-resume', '当前终端还没有记录到可恢复的 Agent 会话。')
				}
				if (session.baseInfo.state !== 'running') {
					const cols = args?.cols !== undefined
						? parseDimension(args.cols, MIN_COLS, MAX_COLS, 'cols')
						: parseDimension(session.baseInfo.cols, MIN_COLS, MAX_COLS, 'cols')
					const rows = args?.rows !== undefined
						? parseDimension(args.rows, MIN_ROWS, MAX_ROWS, 'rows')
						: parseDimension(session.baseInfo.rows, MIN_ROWS, MAX_ROWS, 'rows')
					session.flushHistoryNow()
					const info = session.info
					dormant.set(id, {
						id,
						workspaceId: info.workspaceId ?? null,
						title: info.title,
						customTitle: info.customTitle ?? null,
						cwd: record.cwd || info.cwd || homedir(),
						cols,
						rows,
						state: 'dormant',
						exitCode: null,
						createdAt: info.createdAt,
						updatedAt: info.updatedAt,
						agentTool: record.agentTool ?? info.agentTool ?? null,
						activityState: 'idle',
						commandRunning: false,
						turnRunning: false,
						runningCommand: null,
						commandStartedAt: null,
						commandElapsedMs: null,
						attentionEvent: null,
						statusSummary: null,
						autoResume: info.autoResume === true,
						lastAgentResume: record,
					})
					sessions.delete(id)
					await session.close().catch(() => {})
					const revived = await reviveDormant(id, cols, rows, true, opts?.isCancelled ?? null)
					return { terminal: revived.info, resumed: true, command: resolveSafeResumeCommand(record, { shellName: revived.baseInfo.shellName }) ?? safeCmd }
				}
				if (session.signals.commandActive) {
					throw terminalError('narwal/remote-terminal-busy', '当前终端正在运行任务，请先退出当前任务再执行 Resume。')
				}
				await session.write(`${safeCmd}\r`, opts)
				return { terminal: session.info, resumed: true, command: safeCmd }
			}
			case 'closeRemoteTerminal': {
				const id = typeof args?.terminalId === 'string' ? args.terminalId.trim() : ''
				if (!id) throw terminalError('narwal/remote-terminal-not-found', '该远程终端不存在或已关闭。')
				cancelledIds.add(id)
				try {
					const inflight = reviving.get(id) ?? pendingStarts.get(id)
					if (inflight) {
						dormant.delete(id)
						await inflight.catch(() => {})
						const lateSession = sessions.get(id)
						if (lateSession) {
							sessions.delete(id)
							await lateSession.close()
						}
						store.deleteHistory(id)
						persistAll()
						emitMeta({ kind: 'closed', terminalId: id })
						return { closed: true, terminalId: id }
					}
					if (!sessions.has(id) && dormant.has(id)) {
						dormant.delete(id)
						store.deleteHistory(id)
						persistAll()
						emitMeta({ kind: 'closed', terminalId: id })
						return { closed: true, terminalId: id }
					}
					const session = getSession(id)
					sessions.delete(id)
					await session.close()
					store.deleteHistory(id)
					persistAll()
					emitMeta({ kind: 'closed', terminalId: id })
					return { closed: true, terminalId: id }
				} finally {
					cancelledIds.delete(id)
				}
			}
			default:
				throw terminalError('narwal/remote-terminal-unknown', `不支持的远程终端方法：${method}`)
		}
	}

	async function close() {
		for (const session of sessions.values()) session.flushHistoryNow()
		persistAll()
		lifetime.abort()
		await Promise.allSettled([...pendingStarts.values(), ...pendingSpawns, ...reviving.values()])
		const list = Array.from(sessions.values())
		sessions.clear()
		await Promise.allSettled(list.map(session => session.close()))
	}

	function getCwd(id) {
		if (typeof id !== 'string' || !id.trim()) return null
		const key = id.trim()
		const active = sessions.get(key)
		if (active) return active.info.cwd || active.baseInfo.cwd || null
		const saved = dormant.get(key)
		return saved?.cwd ?? null
	}

	function getPlainOutput(id) {
		if (typeof id !== 'string' || !id.trim()) return ''
		const key = id.trim()
		const active = sessions.get(key)
		// 仅允许活跃或仍登记在 dormant 索引内的终端作为 LocalWeb 证据来源，绝不读取已驱逐的孤立历史文件。
		if (!active && !dormant.has(key)) return ''
		const raw = active
			? active.ring.map(entry => entry.data).join('')
			: store.readHistory(key)
		if (!raw) return ''
		return raw.replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g, '')
	}

	function currentSeq(id) {
		if (typeof id !== 'string' || !id.trim()) return 0
		return sessions.get(id.trim())?.seq ?? 0
	}

	function subscriptionState(id) {
		if (typeof id !== 'string' || !id.trim()) return { seq: 0, createdAt: null, dormant: false }
		const key = id.trim()
		const active = sessions.get(key)
		if (active) return { seq: active.seq, createdAt: active.info.createdAt ?? null, dormant: false }
		const saved = dormant.get(key)
		if (saved) return { seq: 0, createdAt: saved.createdAt ?? null, dormant: true }
		return { seq: 0, createdAt: null, dormant: false }
	}

	function list() {
		return [
			...Array.from(sessions.values(), s => s.info),
			...Array.from(dormant.values(), item => dormantInfo(item)),
		]
	}

	function readForDesktop(id, sinceSeq = 0) {
		if (typeof id !== 'string' || !id.trim()) return null
		const key = id.trim()
		const active = sessions.get(key)
		if (active) {
			const page = active.read(sinceSeq)
			return { terminal: page.terminal, chunks: page.chunks, latestSeq: page.latestSeq, dormant: false }
		}
		const saved = dormant.get(key)
		if (!saved) return null
		const history = store.readHistory(key)
		return {
			terminal: dormantInfo(saved),
			chunks: history ? [{ seq: 0, data: history }] : [],
			latestSeq: 0,
			dormant: true,
		}
	}

	function openForDesktop({ workspaceId = null, cwd } = {}) {
		return open(
			{
				workspaceId,
				cwd,
				cols: lastKnownRemoteSize.cols,
				rows: lastKnownRemoteSize.rows,
			},
			{ fromDesktop: true },
		)
	}

	async function reviveForDesktop(id) {
		if (typeof id !== 'string' || !id.trim()) {
			throw terminalError('narwal/remote-terminal-not-found', '缺少终端 ID。')
		}
		const key = id.trim()
		const active = sessions.get(key)
		if (active) return { terminal: active.info }
		const saved = dormant.get(key)
		if (!saved) throw terminalError('narwal/remote-terminal-not-found', '该远程终端不存在或已关闭。')
		const revived = await reviveDormant(
			key,
			saved.remoteCols ?? lastKnownRemoteSize.cols,
			saved.remoteRows ?? lastKnownRemoteSize.rows,
			saved.autoResume === true,
			null,
		)
		return { terminal: revived.info }
	}

	async function resizeFromDesktop(id, { mode = 'remote', cols, rows } = {}) {
		if (typeof id !== 'string' || !id.trim()) {
			throw terminalError('narwal/remote-terminal-not-found', '缺少终端 ID。')
		}
		const key = id.trim()
		const active = sessions.get(key)
		const saved = !active ? dormant.get(key) : null
		if (!active && !saved) throw terminalError('narwal/remote-terminal-not-found', '该远程终端不存在或已关闭。')
		const viewers = getRemoteViewerCount(key)
		if (mode === 'desktop') {
			if (viewers > 0) {
				return {
					resized: false,
					lockedByRemote: true,
					terminal: active ? active.info : dormantInfo(saved),
				}
			}
			const c = parseDimension(cols, MIN_COLS, MAX_COLS, 'cols')
			const r = parseDimension(rows, MIN_ROWS, MAX_ROWS, 'rows')
			if (active) {
				const result = await active.resize(c, r, { sizeSource: 'desktop' })
				emitMeta({ kind: 'updated', terminal: result.terminal })
				return { resized: result.resized, lockedByRemote: false, terminal: result.terminal }
			}
			saved.cols = c
			saved.rows = r
			saved.sizeSource = 'desktop'
			persistAll()
			const snap = dormantInfo(saved)
			emitMeta({ kind: 'updated', terminal: snap })
			return { resized: false, lockedByRemote: false, terminal: snap }
		}
		if (active) {
			const result = await active.resize(active.remoteCols, active.remoteRows, { sizeSource: 'remote' })
			emitMeta({ kind: 'updated', terminal: result.terminal, reason: 'restored-remote' })
			return { resized: result.resized, lockedByRemote: false, terminal: result.terminal }
		}
		saved.cols = saved.remoteCols ?? lastKnownRemoteSize.cols
		saved.rows = saved.remoteRows ?? lastKnownRemoteSize.rows
		saved.sizeSource = 'remote'
		persistAll()
		const snap = dormantInfo(saved)
		emitMeta({ kind: 'updated', terminal: snap, reason: 'restored-remote' })
		return { resized: false, lockedByRemote: false, terminal: snap }
	}

	async function notifyRemoteViewersChanged(id) {
		if (typeof id !== 'string' || !id.trim()) return
		const key = id.trim()
		const viewers = getRemoteViewerCount(key)
		const active = sessions.get(key)
		if (active) {
			if (viewers > 0 && active.sizeSource === 'desktop') {
				const result = await active.resize(active.remoteCols, active.remoteRows, { sizeSource: 'remote' })
				emitMeta({ kind: 'updated', terminal: result.terminal, reason: 'remote-reclaimed' })
				return
			}
			emitMeta({ kind: 'updated', terminal: active.info })
			return
		}
		const saved = dormant.get(key)
		if (saved) {
			if (viewers > 0 && saved.sizeSource === 'desktop') {
				saved.cols = saved.remoteCols ?? lastKnownRemoteSize.cols
				saved.rows = saved.remoteRows ?? lastKnownRemoteSize.rows
				saved.sizeSource = 'remote'
				persistAll()
				emitMeta({ kind: 'updated', terminal: dormantInfo(saved), reason: 'remote-reclaimed' })
				return
			}
			emitMeta({ kind: 'updated', terminal: dormantInfo(saved) })
		}
	}

	return {
		invoke,
		close,
		getCwd,
		getPlainOutput,
		currentSeq,
		subscriptionState,
		list,
		readForDesktop,
		openForDesktop,
		reviveForDesktop,
		resizeFromDesktop,
		notifyRemoteViewersChanged,
	}
}
