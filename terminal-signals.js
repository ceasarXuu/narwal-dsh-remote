/**
 * 复用并增强自 Astropath 的终端智能命名、Harness Agent 识别与实时运行状态追踪。
 *
 * 相比原版 Astropath 做了三项关键增强：
 * 1. 支持 npx/pnpm dlx/bunx/gh/env/sudo 等包装命令下的 Agent CLI 识别（如 `npx @anthropic-ai/claude-code`、`gh copilot`）；
 * 2. 对未实现 OSC 7501 / Warp 协议的 Agent TUI（如 pi/omp/opencode/agy/gemini 等），
 *    补充 OSC 0/2 标题旋转符（braille spinner）检测 + 输出流活跃窗口检测 + 静默自动收敛；
 * 3. 输出标准化实时状态 `activityState`（running / waiting / idle / error / exited / failed）与智能标题。
 */

import { basename } from 'node:path'

export const PROTOCOL_ENVIRONMENT = Object.freeze({
	WARP_CLI_AGENT_PROTOCOL_VERSION: '1',
	WARP_CLIENT_VERSION: 'local',
})

const SUPPORTED_AGENTS = new Set([
	'claude',
	'opencode',
	'codex',
	'gemini',
	'auggie',
	'droid',
	'pi',
	'omp',
	'grok',
	'amp',
	'copilot',
	'goose',
	'agy',
	'antigravity',
	'kiro',
	'kiro-cli',
	'devin',
	'cursor',
	'cursor-agent',
	'command-code',
])

const TOOL_ALIASES = Object.freeze({
	agy: 'antigravity',
	'kiro-cli': 'kiro',
	'cursor-agent': 'cursor',
})

export const TOOL_DISPLAY_NAMES = Object.freeze({
	claude: 'Claude Code',
	codex: 'Codex CLI',
	gemini: 'Gemini',
	opencode: 'OpenCode',
	pi: 'Pi',
	omp: 'oh-my-pi',
	amp: 'Amp',
	droid: 'Droid',
	copilot: 'GitHub Copilot',
	auggie: 'Auggie',
	cursor: 'Cursor',
	goose: 'Goose',
	antigravity: 'Antigravity',
	grok: 'Grok Build',
	kiro: 'Kiro CLI',
	devin: 'Devin',
	'command-code': 'Command Code',
})

const SPINNER_CHARS_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷⠁⠂⠄⡀⢀⠠⠐⠈]/
const LEADING_SPINNER_RE = /^[\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷⠁⠂⠄⡀⢀⠠⠐⠈✳•·▶▷▸►✦✧]+/
const REQUEST_RE = /(permission|approval|approve|authorize|needs? input|waiting for|confirm|question|blocked)/i
const ERROR_RE = /(error|failed|failure)/i
const OSC99_ID_RE = /^[a-zA-Z0-9_+.-]+$/
const OSC99_UNSAFE_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g
const ANSI_STRIP_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g

const LONG_RUNNING_THRESHOLD_MS = 50
const AGENT_OUTPUT_QUIET_MS = 2400
const AGENT_STARTUP_GRACE_MS = 750
const INPUT_ECHO_GRACE_MS = 220
const RESIZE_GRACE_MS = 450
const TITLE_SPINNER_COMPLETE_MIN_MS = 500
const FALLBACK_BURST_WINDOW_MS = 1500
const FALLBACK_BURST_SINGLE_CHARS = 80
const FALLBACK_BURST_MULTI_MIN_CHARS = 16
const FALLBACK_BURST_MULTI_TOTAL_CHARS = 40
const MAX_PROGRAM_STATES = 32
const OSC_7501_CAPABILITIES = '?:states=idle,working,done,blocked,error:kinds=permission,question,auth'
const VALID_PROGRAM_STATES = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear'])

function decodeB64Utf8(raw) {
	if (typeof raw !== 'string') return ''
	const normalized = raw.replace(/\s+/g, '')
	if (!normalized) return ''
	return Buffer.from(normalized, 'base64').toString('utf8')
}

function canonicalToolFromName(rawName, usesPosixAliases) {
	if (typeof rawName !== 'string' || !rawName.trim()) return null
	let name = rawName.trim().replaceAll('\\', '/').split('/').pop() ?? ''
	name = name.toLowerCase()
	for (const suffix of ['.exe', '.cmd', '.bat', '.ps1']) {
		if (name !== 'cmd.exe' && name.endsWith(suffix)) {
			name = name.slice(0, -suffix.length)
			break
		}
	}
	if (name === 'command-code' || (usesPosixAliases ? name === 'cmd' : name === 'cmdc')) {
		return 'command-code'
	}
	if (SUPPORTED_AGENTS.has(name)) return TOOL_ALIASES[name] ?? name
	for (const supported of SUPPORTED_AGENTS) {
		if (name.startsWith(`${supported}-`) || name.startsWith(`${supported}_`) || name.startsWith(`${supported}.`)) {
			return TOOL_ALIASES[supported] ?? supported
		}
	}
	return null
}

function splitCommandTokens(commandLine) {
	const tokens = []
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g
	let match
	while ((match = re.exec(commandLine)) !== null) {
		tokens.push(match[1] ?? match[2] ?? match[3] ?? '')
	}
	return tokens
}

function stripWindowsExeSuffix(name) {
	if (name === 'cmd.exe') return name
	return name.replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
}

function inferToolFromCommandLine(commandLine, usesPosixAliases) {
	if (typeof commandLine !== 'string' || !commandLine.trim()) return null
	const tokens = splitCommandTokens(commandLine.trim())
	if (tokens.length === 0) return null
	let idx = 0
	// Skip leading PowerShell call operators (&, .), env vars & common wrappers (sudo, env, npx, pnpx, bunx, gh)
	while (idx < tokens.length) {
		const tok = tokens[idx].replace(/^['"]|['"]$/g, '')
		if (tok === '&' || tok === '.') { idx += 1; continue }
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue }
		const rawBase = tok.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? ''
		const base = stripWindowsExeSuffix(rawBase)
		if (base === 'sudo' || base === 'env' || base === 'nohup' || base === 'time') {
			idx += 1
			while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1
			continue
		}
		if (base === 'npx' || base === 'pnpx' || base === 'bunx') {
			idx += 1
			while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1
			const pkg = (tokens[idx] ?? '').replace(/^['"]|['"]$/g, '').toLowerCase()
			if (pkg.includes('claude')) return 'claude'
			if (pkg.includes('codex')) return 'codex'
			if (pkg.includes('opencode')) return 'opencode'
			if (pkg.includes('gemini')) return 'gemini'
			if (pkg.includes('oh-my-pi') || pkg === 'omp') return 'omp'
			if (pkg.includes('copilot')) return 'copilot'
			if (pkg.includes('antigravity') || pkg === 'agy') return 'antigravity'
			if (pkg.includes('auggie') || pkg.includes('augment')) return 'auggie'
			if (pkg.includes('kiro')) return 'kiro'
			if (pkg.includes('amp')) return 'amp'
			if (pkg.includes('goose')) return 'goose'
			return canonicalToolFromName(pkg, usesPosixAliases)
		}
		if (base === 'gh' && tokens[idx + 1]?.toLowerCase() === 'copilot') {
			return 'copilot'
		}
		return canonicalToolFromName(tok, usesPosixAliases)
	}
	return null
}

function inferToolFromTitle(title) {
	if (typeof title !== 'string' || !title.trim()) return null
	const clean = title.replace(LEADING_SPINNER_RE, '').trim().toLowerCase()
	if (!clean) return null
	if (clean.startsWith('claude') || clean.includes('claude code')) return 'claude'
	if (clean.startsWith('codex') || clean.includes('codex cli')) return 'codex'
	if (clean.startsWith('opencode')) return 'opencode'
	if (clean.startsWith('oh-my-pi') || clean === 'omp' || clean.startsWith('omp ')) return 'omp'
	if (clean === 'pi' || clean.startsWith('pi ') || clean.startsWith('pi ·') || clean.startsWith('pi -')) return 'pi'
	if (clean.startsWith('antigravity') || clean.startsWith('agy ') || clean === 'agy') return 'antigravity'
	if (clean.includes('github copilot') || clean.startsWith('copilot')) return 'copilot'
	if (clean.startsWith('gemini')) return 'gemini'
	if (clean.startsWith('cursor')) return 'cursor'
	if (clean.startsWith('goose')) return 'goose'
	if (clean.startsWith('grok')) return 'grok'
	if (clean.startsWith('kiro')) return 'kiro'
	if (clean.startsWith('devin')) return 'devin'
	if (clean.startsWith('droid')) return 'droid'
	if (clean.startsWith('auggie')) return 'auggie'
	if (clean.startsWith('amp ') || clean === 'amp') return 'amp'
	return null
}

function truncateText(text, max = 64) {
	if (typeof text !== 'string') return ''
	const single = text.replace(/\s+/g, ' ').trim()
	if (single.length <= max) return single
	return `${single.slice(0, max - 1)}…`
}

function folderLabel(dir) {
	if (typeof dir !== 'string' || !dir.trim()) return ''
	const normalized = dir.replaceAll('\\', '/').replace(/\/+$/, '')
	if (!normalized || normalized === '/') return '/'
	return basename(normalized) || normalized
}

export class TerminalSignals {
	constructor({
		initialCwd = '',
		homeDirectory = '',
		shellName = '',
		windowsPaths = false,
		onUpdate,
		onBootReady,
		onAgentEvent,
		onProtocolReply,
	} = {}) {
		this.windowsPaths = windowsPaths
		this.workingDirectory = initialCwd
		this.homeDirectory = homeDirectory
		this.shellName = shellName
		this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null
		this.onBootReady = typeof onBootReady === 'function' ? onBootReady : null
		this.onAgentEvent = typeof onAgentEvent === 'function' ? onAgentEvent : null
		this.onProtocolReply = typeof onProtocolReply === 'function' ? onProtocolReply : null

		this.terminalTitle = ''
		this.lastCompletedCommand = null
		this.cliSummary = null
		this.cliQuery = null

		this._command = null
		this._rawExecutable = null
		this._agent = null
		this._agentOutputTail = ''
		this._activeAgentStartedAt = null
		this._bootReadyEmitted = false
		this._sessionAgent = null
		this._listenerAgent = null
		this._programAgent = null
		this._programState = null
		this._osc7501Active = false
		this._programStates = new Map()
		this._programStateSeq = 0
		this._progressState = null
		this._titleInferredTool = null
		this._titleSpinnerActive = false
		this._titleSpinnerStartedAt = null
		this._outputBurstActive = false
		this._lastInputAt = 0
		this._lastResizeAt = 0
		this._lastFallbackVisible = ''
		this._fallbackBurstHits = 0
		this._fallbackBurstChars = 0
		this._fallbackBurstWindowStart = 0
		this._rich = false
		this._blocked = false
		this._notificationState = null
		this._attentionEvent = null
		this._statusSummary = null
		this._lastNotificationKey = null

		this._commandStartedAt = null
		this._finishedCommandElapsedMs = null
		this._turnStartedAt = null
		this._finishedTurnElapsedMs = null
		this.commandRevision = 0
		this.commandStartRevision = null
		this._activatedRevision = -1

		// Bounded OSC state machine
		this._state = 0
		this._length = 0
		this._discard = false
		this._body = ''
		this._osc99Pending = new Map()

		this._longRunningTimer = null
		this._quietTimer = null
		this._lastSignature = ''
	}

	dispose() {
		if (this._longRunningTimer) clearTimeout(this._longRunningTimer)
		if (this._quietTimer) clearTimeout(this._quietTimer)
		this._longRunningTimer = null
		this._quietTimer = null
	}

	get _usesPosixAliases() {
		if (!this.windowsPaths) return true
		const shell = (this.shellName || '').toLowerCase().replace(/^-/, '').replace(/\.exe$/, '')
		return ['bash', 'zsh', 'sh'].includes(shell)
	}

	get commandActive() {
		return this._commandStartedAt !== null
	}

	get longRunning() {
		return this.commandActive && (Date.now() - this._commandStartedAt >= LONG_RUNNING_THRESHOLD_MS)
	}

	get turnRunning() {
		if (this._rich || this._osc7501Active || this._progressState !== null) {
			return this.activityState === 'running'
		}
		if (this._blocked || this._notificationState === 'request') return false
		return this._turnStartedAt !== null || this._titleSpinnerActive || this._outputBurstActive
	}

	get commandElapsedMs() {
		if (this._commandStartedAt !== null) return Math.max(0, Date.now() - this._commandStartedAt)
		return this._finishedCommandElapsedMs
	}

	get currentTool() {
		if (!this.commandActive) return null
		if (this._programAgent) return this._programAgent
		if (this._agent) return this._agent
		if (this._listenerAgent) return this._listenerAgent
		if (this._titleInferredTool) return this._titleInferredTool
		return null
	}

	get displayWorkingDirectory() {
		if (!this.homeDirectory) return this.workingDirectory
		if (this.windowsPaths) {
			const wdNorm = this.workingDirectory.replaceAll('/', '\\').replace(/\\+$/, '')
			const homeNorm = this.homeDirectory.replaceAll('/', '\\').replace(/\\+$/, '')
			if (wdNorm.toLowerCase() === homeNorm.toLowerCase()) return '~'
			if (homeNorm && wdNorm.toLowerCase().startsWith(homeNorm.toLowerCase())) {
				const suffix = wdNorm.slice(homeNorm.length)
				if (suffix.startsWith('\\')) return `~${suffix}`
			}
			return this.workingDirectory
		}
		if (this.workingDirectory === this.homeDirectory) return '~'
		if (this.workingDirectory.startsWith(this.homeDirectory)) {
			const suffix = this.workingDirectory.slice(this.homeDirectory.length)
			if (suffix.startsWith('/')) {
				return `~${suffix}`
			}
		}
		return this.workingDirectory
	}

	get activityState() {
		if (
			this._blocked ||
			this._programState === 'blocked' ||
			this._progressState === 'blocked' ||
			this._notificationState === 'request'
		) {
			return 'waiting'
		}
		if (this._programState === 'error' || this._progressState === 'error' || this._notificationState === 'error') {
			return 'error'
		}
		if (this._rich || this._osc7501Active) {
			return (this._programState === 'working' || (this._rich && this._turnStartedAt !== null))
				? 'running'
				: 'idle'
		}
		if (this._progressState !== null) {
			return this._progressState === 'working' ? 'running' : 'idle'
		}
		if (this.currentTool) {
			// Fallback for Agent CLIs without OSC 7501 / Warp / OSC 9;4 protocol
			if (this._titleSpinnerActive || this._outputBurstActive) return 'running'
			return 'idle'
		}
		// Standard foreground shell command (e.g. pnpm build, git pull, sleep 10)
		if (this.commandActive) return 'running'
		return 'idle'
	}

	get smartTitle() {
		const tool = this.currentTool
		const toolLabel = tool ? (TOOL_DISPLAY_NAMES[tool] ?? tool) : null
		const cleanOscTitle = this.terminalTitle.replace(LEADING_SPINNER_RE, '').trim()
		const dirDisplay = this.displayWorkingDirectory.trim()
		const dirBase = folderLabel(this.workingDirectory)
		const shellBase = (this.shellName || '').replace(/^-/, '').trim()

		const isRedundantShellTitle = (candidate) => {
			if (!candidate) return true
			if (candidate === dirDisplay || candidate === this.workingDirectory || candidate === dirBase) return true
			if (shellBase && candidate.toLowerCase() === shellBase.toLowerCase()) return true
			return false
		}

		// 1. Rich CLI summary or query (from Warp / OSC 7501 / hooks)
		const richSummary = truncateText(this.cliSummary || this.cliQuery || '', 64)
		if (richSummary) return richSummary

		// 2. Active Agent CLI
		if (tool && toolLabel) {
			if (cleanOscTitle && !isRedundantShellTitle(cleanOscTitle)) {
				const lower = cleanOscTitle.toLowerCase()
				if (lower !== tool && lower !== toolLabel.toLowerCase()) {
					return truncateText(cleanOscTitle, 64)
				}
			}
			return toolLabel
		}

		// 3. Running normal shell command
		if (this.commandActive) {
			if (cleanOscTitle && !isRedundantShellTitle(cleanOscTitle)) {
				return truncateText(cleanOscTitle, 64)
			}
			if (this._command && this._command.trim()) {
				return truncateText(this._command, 60)
			}
		}

		// 4. Idle terminal: meaningful OSC title -> last completed command -> folder/shell fallback
		if (cleanOscTitle && !isRedundantShellTitle(cleanOscTitle)) {
			return truncateText(cleanOscTitle, 64)
		}
		if (this.lastCompletedCommand && this.lastCompletedCommand.trim()) {
			return truncateText(this.lastCompletedCommand, 56)
		}
		return dirBase || shellBase || 'Terminal'
	}

	noteResize() {
		this._lastResizeAt = Date.now()
	}

	noteUserInput() {
		this._lastInputAt = Date.now()
		let changed = false
		if (this._attentionEvent) {
			this._attentionEvent = null
			changed = true
		}
		if (
			this._blocked &&
			!this._rich &&
			!this._osc7501Active &&
			this._programState !== 'blocked' &&
			this._progressState !== 'blocked'
		) {
			this._blocked = false
			if (this._notificationState === 'request') this._notificationState = null
			changed = true
		}
		if (changed) this.#emitIfChanged()
	}

	markRead() {
		if (!this._attentionEvent) return false
		this._attentionEvent = null
		this.#emitIfChanged()
		return true
	}

	finishCommand() {
		const finishedTool = this.currentTool
		const finishedCommand = this._command
		const finishedExecutable = this._rawExecutable
		const finishedStartedAt = this._activeAgentStartedAt ?? this._commandStartedAt
		const finishedTail = this._agentOutputTail
		this.#clearNotification()
		this._programAgent = null
		this._programState = null
		this._osc7501Active = false
		this._programStates.clear()
		this._programStateSeq = 0
		this._progressState = null
		this._titleInferredTool = null
		this._titleSpinnerActive = false
		this._titleSpinnerStartedAt = null
		this._outputBurstActive = false
		this._lastResizeAt = 0
		this._lastFallbackVisible = ''
		this._fallbackBurstHits = 0
		this._fallbackBurstChars = 0
		this._fallbackBurstWindowStart = 0
		if (this._quietTimer) {
			clearTimeout(this._quietTimer)
			this._quietTimer = null
		}
		this.#endTurn()
		const wasActive = this.commandActive
		if (wasActive) {
			this._finishedCommandElapsedMs = this.commandElapsedMs
			this._commandStartedAt = null
		}
		this._command = null
		this._rawExecutable = null
		this._agent = null
		this._agentOutputTail = ''
		this._activeAgentStartedAt = null
		this._sessionAgent = null
		this._listenerAgent = null
		this.cliSummary = null
		this.cliQuery = null
		this._blocked = false
		this._rich = false
		if (wasActive) this.commandRevision += 1
		if (finishedTool) {
			this.onAgentEvent?.({
				kind: 'finish',
				agentTool: finishedTool,
				command: finishedCommand,
				executable: finishedExecutable,
				cwd: this.workingDirectory,
				startedAt: finishedStartedAt,
				outputTail: finishedTail,
			})
		}
		this.#emitIfChanged()
	}

	observe(chunk) {
		if (typeof chunk !== 'string' || !chunk) return false
		this.#activateLongRunning()

		for (let i = 0; i < chunk.length; i += 1) {
			const unit = chunk.charCodeAt(i)
			if (unit === 24 || unit === 26) {
				this.#resetOsc()
				continue
			}
			if (this._state === 0) {
				if (unit === 27) this._state = 1
				continue
			}
			if (this._state === 1) {
				this._state = unit === 93 ? 2 : (unit === 27 ? 1 : 0)
				continue
			}
			if (this._state === 3) {
				if (unit === 92) {
					this.#finishOsc('\x1b\\')
					continue
				}
				if (unit === 93) {
					this.#resetOsc()
					this._state = 2
					continue
				}
				this.#appendOsc(27)
				this._state = 2
			}
			if (unit === 7) {
				this.#finishOsc('\x07')
			} else if (unit === 27) {
				this._state = 3
			} else {
				this.#appendOsc(unit)
			}
		}

		// 记录活跃 Agent 期间的纯文本输出尾部（有界 8KB），用于提取 CLI 退出或启动打印的 resume 命令
		if (this.currentTool) {
			const cleanChunk = chunk.replace(ANSI_STRIP_RE, '')
			if (cleanChunk) {
				const combined = this._agentOutputTail + cleanChunk
				this._agentOutputTail = combined.length > 8192 ? combined.slice(-8192) : combined
			}
		}

		// Tier 4 fallback: burst-filtered activity detection for Agent CLIs without OSC 7501 / hooks / OSC 9;4 / title spinners
		if (this.currentTool && !this._rich && !this._osc7501Active && this._progressState === null && !this._titleSpinnerActive) {
			const now = Date.now()
			const startedLongEnough = this._commandStartedAt !== null && (now - this._commandStartedAt > AGENT_STARTUP_GRACE_MS)
			const pastEcho = (now - this._lastInputAt) > INPUT_ECHO_GRACE_MS
			const pastResize = (now - this._lastResizeAt) > RESIZE_GRACE_MS
			if (startedLongEnough && pastEcho && pastResize) {
				const visible = chunk.replace(ANSI_STRIP_RE, '').trim()
				if (visible && visible !== this._lastFallbackVisible) {
					this._lastFallbackVisible = visible
					let triggered = false
					if (this._outputBurstActive) {
						if (visible.length >= 12) triggered = true
					} else if (visible.length >= FALLBACK_BURST_SINGLE_CHARS) {
						triggered = true
					} else if (visible.length >= FALLBACK_BURST_MULTI_MIN_CHARS) {
						if (this._fallbackBurstWindowStart === 0 || (now - this._fallbackBurstWindowStart) > FALLBACK_BURST_WINDOW_MS) {
							this._fallbackBurstWindowStart = now
							this._fallbackBurstHits = 1
							this._fallbackBurstChars = visible.length
						} else {
							this._fallbackBurstHits += 1
							this._fallbackBurstChars += visible.length
						}
						if (this._fallbackBurstHits >= 2 && this._fallbackBurstChars >= FALLBACK_BURST_MULTI_TOTAL_CHARS) {
							triggered = true
						}
					}
					if (triggered) {
						this._outputBurstActive = true
						if (this._quietTimer) clearTimeout(this._quietTimer)
						this._quietTimer = setTimeout(() => {
							this._quietTimer = null
							this._fallbackBurstHits = 0
							this._fallbackBurstChars = 0
							this._fallbackBurstWindowStart = 0
							if (this._outputBurstActive) {
								this._outputBurstActive = false
								this.#emitIfChanged()
							}
						}, AGENT_OUTPUT_QUIET_MS)
					}
				}
			}
		}

		return this.#emitIfChanged()
	}

	snapshot(processState = 'running') {
		const active = processState === 'running'
		const activityState = active ? this.activityState : processState
		return {
			title: this.smartTitle,
			cwd: this.workingDirectory,
			agentTool: active ? this.currentTool : null,
			activityState,
			commandRunning: active ? this.commandActive : false,
			turnRunning: active ? this.turnRunning : false,
			runningCommand: active && this.commandActive ? truncateText(this._command || '', 80) : null,
			commandStartedAt: active ? (this._turnStartedAt ?? this._commandStartedAt) : null,
			commandElapsedMs: this.commandElapsedMs,
			attentionEvent: active ? this._attentionEvent : null,
			statusSummary: active ? truncateText(this._statusSummary || '', 120) || null : null,
		}
	}

	#signature() {
		const s = this.snapshot('running')
		return [
			s.title,
			s.cwd,
			s.agentTool ?? '',
			s.activityState,
			s.commandRunning ? '1' : '0',
			s.turnRunning ? '1' : '0',
			s.runningCommand ?? '',
			s.attentionEvent ?? '',
			s.statusSummary ?? '',
		].join('\u0000')
	}

	#emitIfChanged() {
		const sig = this.#signature()
		if (sig === this._lastSignature) return false
		this._lastSignature = sig
		this.onUpdate?.(this.snapshot('running'))
		return true
	}

	#beginTurn() {
		if (this._notificationState !== 'working') {
			this.#clearNotification()
			this._notificationState = 'working'
		}
		this._blocked = false
		if (this._turnStartedAt === null) {
			this._turnStartedAt = Date.now()
			this._finishedTurnElapsedMs = null
		}
	}

	#endTurn() {
		if (this._turnStartedAt === null) return
		this._finishedTurnElapsedMs = Math.max(0, Date.now() - this._turnStartedAt)
		this._turnStartedAt = null
	}

	#resetTurn() {
		this._turnStartedAt = null
		this._finishedTurnElapsedMs = null
	}

	#clearNotification() {
		this._osc99Pending.clear()
		this._notificationState = null
		this._lastNotificationKey = null
		this._attentionEvent = null
		this._statusSummary = null
	}

	#notify(event, summary = null, forceNew = false) {
		const key = `${event}\u0000${summary ?? ''}`
		if (!forceNew && this._lastNotificationKey === key) return
		this._lastNotificationKey = key
		this._notificationState = event
		this._attentionEvent = event
		this._statusSummary = summary
	}

	#activateLongRunning() {
		if (!this.longRunning || this._activatedRevision === this.commandRevision) return
		this._activatedRevision = this.commandRevision
		if (!this._agent) return
		if (this._sessionAgent !== this._agent) {
			this._sessionAgent = this._agent
			this._listenerAgent = null
			this.cliSummary = null
			this.cliQuery = null
			this._blocked = false
			this._rich = false
		}
		if (this._agent === 'codex' || this._agent === 'grok') {
			this._listenerAgent ??= this._agent
		}
	}

	#scheduleLongRunningWakeup() {
		if (this._longRunningTimer) clearTimeout(this._longRunningTimer)
		const rev = this.commandRevision
		this._longRunningTimer = setTimeout(() => {
			this._longRunningTimer = null
			if (this.commandRevision !== rev || !this.commandActive) return
			this.#activateLongRunning()
			this.#emitIfChanged()
		}, LONG_RUNNING_THRESHOLD_MS + 10)
	}

	#appendOsc(unit) {
		if (this._discard) return
		if (this._length >= 65536) {
			this._body = ''
			this._length = 0
			this._discard = true
			return
		}
		this._body += String.fromCharCode(unit)
		this._length += 1
	}

	#resetOsc() {
		this._state = 0
		this._length = 0
		this._discard = false
		this._body = ''
	}

	#finishOsc(terminator = '\x07') {
		const body = this._discard ? '' : this._body
		this.#resetOsc()
		if (!body) return

		if (body === '7501;?') {
			this.onProtocolReply?.(`\x1b]7501;${OSC_7501_CAPABILITIES}${terminator}`)
			return
		}
		if (body.startsWith('7501;')) {
			this.#handleProgramStatus(body.slice(5))
			return
		}
		if (body.startsWith('777;narwal;') || body.startsWith('777;astropath;')) {
			this.#handleShellLifecycle(body)
			return
		}
		if (body.startsWith('9;4;')) {
			this.#handleOsc94Progress(body.slice(4))
			return
		}
		if (body.startsWith('9;')) {
			this.#notifyTerminalMessage(body.slice(2))
			if ((this._listenerAgent === 'codex' || this._listenerAgent === 'grok') && !this._rich) {
				const query = body.slice(2).trim()
				if (query) {
					this.cliQuery = query
					this.cliSummary = null
					this._blocked = false
				}
			}
			return
		}
		if (body.startsWith('99;')) {
			this.#handleOsc99(body)
			return
		}
		if (body.startsWith('0;') || body.startsWith('2;')) {
			const nextTitle = body.slice(2)
			const prevSpinner = this._titleSpinnerActive
			this.terminalTitle = nextTitle
			const nextSpinner = SPINNER_CHARS_RE.test(nextTitle)
			this._titleSpinnerActive = nextSpinner
			if (this.commandActive && !this._agent && !this._programAgent) {
				const inferred = inferToolFromTitle(nextTitle)
				if (inferred) this._titleInferredTool = inferred
			}
			if (!this._rich && !this._osc7501Active && this._progressState === null && this.currentTool) {
				if (!prevSpinner && nextSpinner) {
					this._titleSpinnerStartedAt = Date.now()
					this.#beginTurn()
				} else if (prevSpinner && !nextSpinner) {
					const ranMs = this._titleSpinnerStartedAt !== null ? Math.max(0, Date.now() - this._titleSpinnerStartedAt) : 0
					this._titleSpinnerStartedAt = null
					this._outputBurstActive = false
					if (this._quietTimer) {
						clearTimeout(this._quietTimer)
						this._quietTimer = null
					}
					this.#endTurn()
					if (ranMs >= TITLE_SPINNER_COMPLETE_MIN_MS) {
						this.#notify('complete', null)
					}
				}
			}
			return
		}
		if (body.startsWith('7;')) {
			try {
				const parsed = new URL(body.slice(2))
				if (parsed.protocol === 'file:') {
					let nextPath = decodeURIComponent(parsed.pathname)
					if (this.windowsPaths) {
						if (parsed.hostname && parsed.hostname !== 'localhost') {
							nextPath = `//${parsed.hostname}${nextPath}`
						} else if (/^\/[A-Za-z]:\//.test(nextPath)) {
							nextPath = nextPath.slice(1)
						}
						nextPath = nextPath.replaceAll('/', '\\')
					}
					if (nextPath) this.workingDirectory = nextPath
				}
			} catch { /* ignore malformed OSC 7 */ }
			return
		}
		const warpPrefix = '777;notify;warp://cli-agent;'
		if (body.startsWith(warpPrefix)) {
			this.#handleWarpAgentEvent(body.slice(warpPrefix.length))
			return
		}
		if (body.startsWith('777;notify;')) {
			const rest = body.slice('777;notify;'.length)
			const sep = rest.indexOf(';')
			this.#notifyTerminalMessage(sep >= 0 ? rest.slice(sep + 1) : rest)
		}
	}

	#handleShellLifecycle(body) {
		const fields = body.split(';')
		const kind = fields[2]
		try {
			if (kind === 'command_start' && fields.length >= 5) {
				const command = decodeB64Utf8(fields[3])
				const rawAgent = decodeB64Utf8(fields[4])
				const direct = canonicalToolFromName(rawAgent, this._usesPosixAliases)
				const inferred = direct ?? inferToolFromCommandLine(command, this._usesPosixAliases)
				this.#clearNotification()
				this._programAgent = null
				this._programState = null
				this._osc7501Active = false
				this._programStates.clear()
				this._programStateSeq = 0
				this._progressState = null
				this._titleInferredTool = null
				this._titleSpinnerActive = false
				this._titleSpinnerStartedAt = null
				this._outputBurstActive = false
				this._lastResizeAt = 0
				this._lastFallbackVisible = ''
				this._fallbackBurstHits = 0
				this._fallbackBurstChars = 0
				this._fallbackBurstWindowStart = 0
				if (this._quietTimer) { clearTimeout(this._quietTimer); this._quietTimer = null }
				this._command = command
				this._rawExecutable = rawAgent
				this._agent = inferred
				this._agentOutputTail = ''
				this._commandStartedAt = Date.now()
				this._activeAgentStartedAt = inferred ? this._commandStartedAt : null
				this.commandRevision += 1
				this.commandStartRevision = this.commandRevision
				this._finishedCommandElapsedMs = null
				this.#resetTurn()
				this.cliSummary = null
				this.cliQuery = null
				this._blocked = false
				this._rich = false
				this._sessionAgent = null
				this._listenerAgent = null
				this.#scheduleLongRunningWakeup()
				if (inferred) {
					this.onAgentEvent?.({
						kind: 'start',
						agentTool: inferred,
						command,
						executable: rawAgent,
						cwd: this.workingDirectory,
						startedAt: this._commandStartedAt,
					})
				}
			} else if (kind === 'cwd' && fields.length >= 4) {
				const dir = decodeB64Utf8(fields[3])
				if (dir) this.workingDirectory = dir
				if (fields.length >= 5) {
					const home = decodeB64Utf8(fields[4])
					if (home) this.homeDirectory = home
				}
			} else if (kind === 'boot_ready') {
				const name = fields.length >= 4 ? decodeB64Utf8(fields[3]) : ''
				if (name) this.shellName = name
				if (!this._bootReadyEmitted) {
					this._bootReadyEmitted = true
					this.onBootReady?.()
				}
			} else if (kind === 'command_finish') {
				if (this._command?.trim()) this.lastCompletedCommand = this._command.trim()
				this.finishCommand()
			} else if (kind === 'agent' && fields.length >= 4) {
				const value = JSON.parse(decodeB64Utf8(fields[3]))
				if (value && typeof value === 'object') {
					const event = typeof value.event === 'string' ? value.event : ''
					const summary = typeof value.summary === 'string' ? value.summary : null
					if (event === 'working' || event === 'start') {
						this._rich = true
						this._programState = null
						this._programStates.clear()
						this.#beginTurn()
					} else if (event === 'complete' || event === 'request' || event === 'error') {
						this._rich = true
						this._programState = null
						this._programStates.clear()
						if (event !== 'request') this.#endTurn()
						else this._blocked = true
						this.#notify(event, summary)
					}
				}
			}
		} catch { /* ignore malformed base64/json */ }
	}

	#handleOsc94Progress(payload) {
		if (this._rich || this._osc7501Active) return
		const stateCode = typeof payload === 'string' ? payload.split(';')[0]?.trim() : ''
		switch (stateCode) {
			case '1':
			case '3':
				this._progressState = 'working'
				this.#beginTurn()
				break
			case '4':
				this._progressState = 'blocked'
				this._blocked = true
				this.#notify('request', null)
				break
			case '2':
				this._progressState = 'error'
				this._blocked = false
				this.#endTurn()
				this.#notify('error', null)
				break
			case '0': {
				const wasWorking = this._progressState === 'working'
				this._progressState = null
				this._blocked = false
				if (wasWorking) {
					this.#endTurn()
					this.#notify('complete', null)
				} else {
					this.#clearNotification()
				}
				break
			}
			default:
				break
		}
	}

	#handleProgramStatus(body) {
		const pairs = {}
		for (const part of body.split(':')) {
			const sep = part.indexOf('=')
			if (sep <= 0) continue
			pairs[part.slice(0, sep)] = part.slice(sep + 1)
		}
		const state = pairs.state
		if (!state || !VALID_PROGRAM_STATES.has(state)) return
		if (pairs.app) {
			const mapped = canonicalToolFromName(pairs.app, this._usesPosixAliases)
			if (mapped) this._programAgent = mapped
		}
		if (this._rich) return

		this._osc7501Active = true
		this._outputBurstActive = false
		this._titleSpinnerActive = false
		this._titleSpinnerStartedAt = null
		if (this._quietTimer) {
			clearTimeout(this._quietTimer)
			this._quietTimer = null
		}

		const id = typeof pairs.id === 'string' ? pairs.id.trim().slice(0, 128) : ''
		let msg = null
		if (pairs.msg) {
			try { msg = decodeB64Utf8(pairs.msg) || null } catch { msg = null }
		}
		const previous = this._programState

		if (state === 'clear') {
			if (id) {
				const prefix = `${id}/`
				for (const key of Array.from(this._programStates.keys())) {
					if (key === id || key.startsWith(prefix)) this._programStates.delete(key)
				}
			} else {
				this._programStates.clear()
			}
		} else {
			if (this._programStates.has(id)) this._programStates.delete(id)
			if (this._programStates.size >= MAX_PROGRAM_STATES) {
				const oldestKey = this._programStates.keys().next().value
				if (oldestKey !== undefined) this._programStates.delete(oldestKey)
			}
			this._programStates.set(id, {
				state,
				kind: typeof pairs.kind === 'string' ? pairs.kind : null,
				msg,
				order: ++this._programStateSeq,
			})
		}

		let nextState = 'idle'
		let nextMsg = msg
		if (this._programStates.size > 0) {
			let bestBlocked = null
			let bestError = null
			let hasWorking = false
			let bestDone = null
			for (const entry of this._programStates.values()) {
				if (entry.state === 'blocked' && (!bestBlocked || entry.order > bestBlocked.order)) {
					bestBlocked = entry
				} else if (entry.state === 'error' && (!bestError || entry.order > bestError.order)) {
					bestError = entry
				} else if (entry.state === 'working') {
					hasWorking = true
				} else if (entry.state === 'done' && (!bestDone || entry.order > bestDone.order)) {
					bestDone = entry
				}
			}
			if (bestBlocked) {
				nextState = 'blocked'
				nextMsg = bestBlocked.msg
			} else if (bestError) {
				nextState = 'error'
				nextMsg = bestError.msg
			} else if (hasWorking) {
				nextState = 'working'
			} else if (bestDone) {
				nextState = 'done'
				nextMsg = bestDone.msg
			}
		}

		this._programState = nextState
		switch (nextState) {
			case 'working':
				this.#beginTurn()
				break
			case 'blocked':
				this._blocked = true
				this.#notify('request', nextMsg)
				break
			case 'error':
				this._blocked = false
				this.#endTurn()
				this.#notify('error', nextMsg)
				break
			case 'done':
				this._blocked = false
				this.#endTurn()
				this.#notify('complete', nextMsg)
				break
			case 'idle':
				this._blocked = false
				if (state === 'clear') {
					if (previous === 'blocked' || previous === 'error') {
						this.#clearNotification()
						this.#resetTurn()
					} else if (previous === 'working') {
						this.#endTurn()
						this.#clearNotification()
					}
				} else if (previous === 'working' || previous === 'blocked') {
					this.#endTurn()
					this.#notify('complete', msg)
				}
				break
			default:
				break
		}
	}

	#handleWarpAgentEvent(rawJson) {
		let value
		try { value = JSON.parse(rawJson) } catch { return }
		if (!value || typeof value !== 'object') return
		if ((value.v ?? 1) !== 1 || typeof value.event !== 'string') return
		const event = value.event
		const knownEvents = new Set([
			'session_start', 'prompt_submit', 'tool_complete', 'stop', 'stop_failure',
			'permission_request', 'permission_replied', 'question_asked', 'agent_needs_input', 'idle_prompt',
		])
		if (!knownEvents.has(event)) return
		const mappedAgent = typeof value.agent === 'string'
			? canonicalToolFromName(value.agent, this._usesPosixAliases)
			: null
		if (!this._listenerAgent) {
			if (!mappedAgent) return
			this._sessionAgent = mappedAgent
			this._listenerAgent = mappedAgent
		}
		if (typeof value.session_id === 'string') {
			const candidate = value.session_id.trim()
			if (candidate.length >= 4 && candidate.length <= 128 && /^[A-Za-z0-9._:@/-]+$/.test(candidate) && !candidate.startsWith('-') && !candidate.includes('..')) {
				this.onAgentEvent?.({
					kind: 'session',
					agentTool: this._listenerAgent ?? mappedAgent,
					sessionId: candidate,
					executable: this._rawExecutable,
					cwd: this.workingDirectory,
				})
			}
		}
		if (event === 'session_start') {
			this._rich = true
			return
		}
		this._rich = true
		if (event === 'idle_prompt') return
		if (event === 'permission_replied' || event === 'tool_complete') {
			if (!this._blocked && this._notificationState !== 'request') return
			this.cliSummary = null
			this._blocked = false
			this.#beginTurn()
		} else if (event === 'prompt_submit' || event === 'stop' || event === 'stop_failure') {
			if (typeof value.query === 'string' && value.query.trim()) this.cliQuery = value.query.trim()
			this.cliSummary = null
			this._blocked = false
			if (event === 'prompt_submit') {
				this.#beginTurn()
			} else if (event === 'stop') {
				this.#endTurn()
				this.#notify('complete', value.summary || value.response || null)
			} else {
				this.#endTurn()
				this.#notify('error', value.summary || value.response || null)
			}
		} else if (event === 'permission_request' || event === 'question_asked' || event === 'agent_needs_input') {
			if (typeof value.summary === 'string' && value.summary.trim()) this.cliSummary = value.summary.trim()
			this._blocked = true
			this.#notify('request', value.summary || null)
		}
	}

	#notifyTerminalMessage(message) {
		if (this._rich) return
		if (!this.currentTool) return
		const text = typeof message === 'string' ? message.trim() : ''
		if (!text) return
		const clipped = text.slice(0, 200)
		if (REQUEST_RE.test(clipped)) {
			this._blocked = true
			this.#notify('request', clipped, true)
			return
		}
		this.#endTurn()
		if (ERROR_RE.test(clipped)) {
			this.#notify('error', clipped, true)
			return
		}
		this.#notify('complete', clipped, true)
	}

	#handleOsc99(body) {
		if (this._rich) return
		const sep = body.indexOf(';', 3)
		if (sep < 0) return
		let id = ''
		let payloadType = 'title'
		let done = true
		let encoded = false
		for (const field of body.slice(3, sep).split(':')) {
			if (!field) continue
			if (field.length < 2 || field[1] !== '=') return
			const val = field.slice(2)
			if (field[0] === 'i') {
				if (!OSC99_ID_RE.test(val)) return
				id = val
			} else if (field[0] === 'p') {
				payloadType = val
			} else if (field[0] === 'd') {
				if (val !== '0' && val !== '1') return
				done = val === '1'
			} else if (field[0] === 'e') {
				if (val !== '0' && val !== '1') return
				encoded = val === '1'
			}
		}
		if (payloadType !== 'title' && payloadType !== 'body') return
		const pending = this._osc99Pending.get(id) ?? { title: '', body: '', length: 0, invalid: false }
		this._osc99Pending.delete(id)
		const rawPayload = body.slice(sep + 1)
		pending.length += rawPayload.length
		if (pending.length > 65536) {
			pending.invalid = true
		} else if (!pending.invalid) {
			try {
				const piece = encoded ? decodeB64Utf8(rawPayload) : rawPayload
				if (payloadType === 'title') pending.title += piece
				else pending.body += piece
			} catch {
				pending.invalid = true
			}
		}
		if (!done) {
			if (this._osc99Pending.size >= 32) {
				const firstKey = this._osc99Pending.keys().next().value
				if (firstKey !== undefined) this._osc99Pending.delete(firstKey)
			}
			this._osc99Pending.set(id, pending)
			return
		}
		if (pending.invalid) return
		const title = pending.title.replace(OSC99_UNSAFE_RE, '').trim()
		const msgBody = pending.body.replace(OSC99_UNSAFE_RE, '').trim()
		this.#notifyTerminalMessage(title && msgBody ? `${title}\n${msgBody}` : (title || msgBody))
	}
}
