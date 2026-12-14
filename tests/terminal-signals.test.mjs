import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createTerminalResumeStore } from '../agent-resume.js'
import { createRemoteTerminalManager } from '../remote-terminal.js'
import { TerminalSignals } from '../terminal-signals.js'

function b64(text) {
	return Buffer.from(text, 'utf8').toString('base64')
}

function commandStart(cmd, exe = cmd.split(' ')[0]) {
	return `\x1b]777;narwal;command_start;${b64(cmd)};${b64(exe)}\x07`
}

test('Claude Code real log reproduction: static ✳ title stays idle, 7501;? replies with BEL, working/blocked/done transition cleanly', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
	const replies = []
	const signals = new TerminalSignals({
		initialCwd: '/work',
		shellName: 'zsh',
		onProtocolReply: r => replies.push(r),
	})
	t.after(() => signals.dispose())

	signals.observe(commandStart('claude'))
	t.mock.timers.tick(60)
	signals.observe('\x1b]0;claude\x07\x1b]0;✳ Claude Code\x07\x1b]7501;?\x07')

	assert.equal(signals.currentTool, 'claude')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.smartTitle, 'Claude Code')
	assert.deepEqual(replies, [
		'\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x07',
	])

	signals.observe('\x1b]7501;state=working:app=claude\x07')
	assert.equal(signals.activityState, 'running')
	assert.equal(signals.turnRunning, true)

	signals.observe('\x1b]7501;state=blocked:kind=permission:app=claude\x07')
	assert.equal(signals.activityState, 'waiting')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'request')

	signals.observe('\x1b]7501;state=done:app=claude\x07')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'complete')

	signals.observe('\x1b]0;✳ Claude Code\x07')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
})

test('Codex real log reproduction: startup blocked clears without fake complete and locks into OSC 7501 mode', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
	const signals = new TerminalSignals({ initialCwd: '/work', shellName: 'zsh' })
	t.after(() => signals.dispose())

	signals.observe(commandStart('codex'))
	t.mock.timers.tick(60)
	signals.observe('\x1b]7501;state=blocked:app=codex:kind=question:id=startup/update\x1b\\')
	assert.equal(signals.activityState, 'waiting')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'request')

	signals.observe('\x1b]7501;state=clear:id=startup/update\x1b\\')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, null)

	// Remaining output must not fall back to Layer 4 heuristics once OSC 7501 has been spoken
	t.mock.timers.tick(900)
	signals.observe('x'.repeat(120))
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
})

test('OSC 7501 mirrors ST terminator and enforces multi-ID precedence with hierarchical clear', () => {
	const replies = []
	const signals = new TerminalSignals({
		initialCwd: '/work',
		shellName: 'zsh',
		onProtocolReply: r => replies.push(r),
	})

	signals.observe(commandStart('claude'))
	signals.observe('\x1b]7501;?\x1b\\')
	assert.deepEqual(replies, [
		'\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\',
	])

	signals.observe('\x1b]7501;state=working:id=turn\x1b\\')
	assert.equal(signals.activityState, 'running')

	signals.observe(`\x1b]7501;state=blocked:kind=permission:id=turn/tool:msg=${b64('Allow Bash?')}\x1b\\`)
	assert.equal(signals.activityState, 'waiting')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().statusSummary, 'Allow Bash?')

	signals.observe('\x1b]7501;state=clear:id=turn/tool\x1b\\')
	assert.equal(signals.activityState, 'running')
	assert.equal(signals.turnRunning, true)
	assert.equal(signals.snapshot().attentionEvent, null)

	// Re-add child blocked and child error under turn/*, then hierarchical clear on id=turn clears all descendants
	signals.observe('\x1b]7501;state=blocked:kind=question:id=turn/sub/ask\x1b\\')
	assert.equal(signals.activityState, 'waiting')
	signals.observe('\x1b]7501;state=clear:id=turn\x1b\\')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, null)

	signals.dispose()
})

test('Unknown CLI outside whitelist speaking OSC 7501 tracks idle, working, and done accurately', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
	const signals = new TerminalSignals({ initialCwd: '/work', shellName: 'zsh' })
	t.after(() => signals.dispose())

	signals.observe(commandStart('my-custom-agent'))
	t.mock.timers.tick(60)
	// Before any OSC 7501 state, unknown CLI is treated as standard foreground command
	assert.equal(signals.activityState, 'running')

	signals.observe('\x1b]7501;state=idle\x1b\\')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)

	signals.observe('\x1b]7501;state=working\x1b\\')
	assert.equal(signals.activityState, 'running')
	assert.equal(signals.turnRunning, true)

	signals.observe(`\x1b]7501;state=done:msg=${b64('Finished')}\x1b\\`)
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'complete')
	assert.equal(signals.snapshot().statusSummary, 'Finished')
})

test('OSC 9;4 progress protocol transitions working, waiting, complete, and error accurately', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
	const signals = new TerminalSignals({ initialCwd: '/work', shellName: 'zsh' })
	t.after(() => signals.dispose())

	signals.observe(commandStart('opencode'))
	t.mock.timers.tick(60)
	assert.equal(signals.activityState, 'idle')

	signals.observe('\x1b]9;4;3\x07')
	assert.equal(signals.activityState, 'running')
	assert.equal(signals.turnRunning, true)

	signals.observe('\x1b]9;4;4;50\x07')
	assert.equal(signals.activityState, 'waiting')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'request')

	signals.observe('\x1b]9;4;1;75\x07')
	assert.equal(signals.activityState, 'running')

	signals.observe('\x1b]9;4;0\x07')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'complete')

	signals.observe('\x1b]9;4;2\x07')
	assert.equal(signals.activityState, 'error')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'error')
})

test('Non-7501 title spinner ignores static ✳ and transitions braille spinner to idle + complete', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
	const signals = new TerminalSignals({ initialCwd: '/work', shellName: 'zsh' })
	t.after(() => signals.dispose())

	signals.observe(commandStart('claude'))
	t.mock.timers.tick(60)
	signals.observe('\x1b]0;✳ Claude Code\x07')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)

	signals.observe('\x1b]0;⠂ Claude Code\x07')
	assert.equal(signals.activityState, 'running')
	assert.equal(signals.turnRunning, true)

	t.mock.timers.tick(600)
	signals.observe('\x1b]0;✳ Claude Code\x07')
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
	assert.equal(signals.snapshot().attentionEvent, 'complete')
})

test('Layer 4 output-burst fallback ignores resize redraws and identical/short status refreshes, triggers on real burst, and converges', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
	const signals = new TerminalSignals({ initialCwd: '/work', shellName: 'zsh' })
	t.after(() => signals.dispose())

	signals.observe(commandStart('agy'))
	t.mock.timers.tick(900)

	// 1. SIGWINCH resize redraw within RESIZE_GRACE_MS (450ms) must not trigger running
	signals.noteResize()
	signals.observe('A'.repeat(120))
	assert.equal(signals.activityState, 'idle')

	// 2. Identical status bar refresh or single short <80-char status line after resize grace does not trigger
	t.mock.timers.tick(500)
	signals.observe('Status: ready 0123456789abc')
	assert.equal(signals.activityState, 'idle')
	signals.observe('Status: ready 0123456789abc')
	assert.equal(signals.activityState, 'idle')

	// 3. Genuine multi-chunk streaming burst (>=16 + >=16 totaling >=40 within 1.5s) triggers running, then settles after 2.4s quiet
	signals.observe('Streaming chunk alpha 12345')
	assert.equal(signals.activityState, 'running')
	assert.equal(signals.turnRunning, true)

	t.mock.timers.tick(2500)
	assert.equal(signals.activityState, 'idle')
	assert.equal(signals.turnRunning, false)
})

test('HeadlessTerminal sends live OSC 7501 capability reply without noteUserInput and never replies to persisted history', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-7501-headless-'))
	t.after(() => rm(dir, { recursive: true, force: true }))

	const historyId = '11111111-1111-4111-8111-111111111111'
	const store = createTerminalResumeStore(dir)
	store.save([{ id: historyId, cwd: dir, title: 'T', createdAt: 1, updatedAt: Date.now(), autoResume: false, lastAgentResume: null }])
	store.writeHistory(historyId, 'old prompt\r\n\x1b]7501;?\x07')

	const writes = []
	let pushOutput
	let finish
	let callIndex = 0
	const makeHandle = () => ({
		done: new Promise(resolve => { finish = resolve }),
		output: {
			[Symbol.asyncIterator]() {
				return {
					next() {
						return new Promise(resolve => {
							pushOutput = value => {
								if (value === null) resolve({ done: true, value: undefined })
								else resolve({ done: false, value: Buffer.from(value, 'utf8') })
							}
						})
					},
				}
			},
		},
		write: async data => { writes.push({ idx: callIndex, data }) },
		resize: async () => {},
		terminate: async () => {
			pushOutput?.(null)
			finish?.({ exitCode: 0 })
		},
	})

	const ctx = {
		get: key => (key === 'subprocess' ? {
			async terminalEnvironment() { return { defaultShell: '/bin/zsh', env: {} } },
			async resolveExecutable(exe) { return exe },
			async spawnTerminal() {
				callIndex += 1
				return makeHandle()
			},
		} : undefined),
	}

	const manager = createRemoteTerminalManager(ctx, () => {}, () => {}, { stateDir: dir })
	t.after(() => manager.close())

	// 1. Revive dormant terminal with persisted history containing \x1b]7501;?\x07 -> must NOT auto-reply
	await manager.invoke('readRemoteTerminal', { terminalId: historyId, sinceSeq: 0, cols: 80, rows: 24 })
	await new Promise(r => setTimeout(r, 30))
	assert.deepEqual(writes, [])

	// 2. Live blocked notification + live OSC 7501;? probe -> replies cleanly AND keeps attentionEvent intact
	pushOutput('\x1b]7501;state=blocked:app=claude:kind=permission\x07')
	await new Promise(r => setTimeout(r, 20))
	pushOutput('\x1b]7501;?\x07')
	await new Promise(r => setTimeout(r, 30))

	assert.equal(writes.length, 1)
	assert.equal(writes[0].data, '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x07')

	const list = await manager.invoke('listRemoteTerminals', {})
	const revived = list.terminals.find(item => item.id === historyId)
	assert.equal(revived.activityState, 'waiting')
	assert.equal(revived.attentionEvent, 'request')
})

test('closeRemoteTerminal suppresses trailing TUI output and meta updated events before emitting closed', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-close-race-'))
	t.after(() => rm(dir, { recursive: true, force: true }))

	let pushOutput
	let finish
	const makeHandle = () => ({
		done: new Promise(resolve => { finish = resolve }),
		output: {
			[Symbol.asyncIterator]() {
				return {
					next() {
						return new Promise(resolve => {
							pushOutput = value => {
								if (value === null) resolve({ done: true, value: undefined })
								else resolve({ done: false, value: Buffer.from(value, 'utf8') })
							}
						})
					},
				}
			},
		},
		write: async () => {},
		resize: async () => {},
		terminate: async () => {
			// Simulate a running Claude TUI emitting cleanup sequences during shutdown before stream EOF.
			pushOutput?.('\x1b[?1049l\x1b]7501;state=idle:app=claude\x07bye\r\n')
			setTimeout(() => {
				pushOutput?.(null)
				finish?.({ exitCode: 130 })
			}, 10)
		},
	})

	const ctx = {
		get: key => (key === 'subprocess' ? {
			async terminalEnvironment() { return { defaultShell: '/bin/zsh', env: {} } },
			async resolveExecutable(exe) { return exe },
			async spawnTerminal() { return makeHandle() },
		} : undefined),
	}

	const outputs = []
	const metas = []
	const manager = createRemoteTerminalManager(
		ctx,
		payload => outputs.push(payload),
		payload => metas.push(payload),
		{ stateDir: dir },
	)
	t.after(() => manager.close())

	const opened = await manager.invoke('openRemoteTerminal', { cols: 80, rows: 24, cwd: dir })
	const id = opened.terminal.id
	pushOutput('\x1b]7501;state=working:app=claude\x07')
	await new Promise(r => setTimeout(r, 20))

	const outputsBeforeClose = outputs.length
	const metasBeforeClose = metas.length

	const closeRes = await manager.invoke('closeRemoteTerminal', { terminalId: id })
	assert.deepEqual(closeRes, { closed: true, terminalId: id })

	assert.equal(outputs.length, outputsBeforeClose, 'must emit zero narwal/remoteTerminalOutput events after close begins')
	const postCloseMetas = metas.slice(metasBeforeClose)
	assert.deepEqual(postCloseMetas, [{ kind: 'closed', terminalId: id }])

	const list = await manager.invoke('listRemoteTerminals', {})
	assert.deepEqual(list.terminals, [])
})
