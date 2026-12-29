import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRuntime } from '../maid/host/runtime.js'
import { openMemory } from '../maid/host/memory.js'
import { openPersona, openStore } from '../maid/host/store.js'
import { attachTools } from '../maid/host/tools.js'

async function waitFor(predicate, timeoutMs = 1500) {
	const start = Date.now()
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

function createFakeHost({ withModelController = true, withWorkspaceController = true } = {}) {
	const workspaces = new Map([
		['ws-1', { id: 'ws-1', title: 'Narwal', path: '/tmp/narwal', sessionIds: [], setTitle: async function (t) { this.title = t } }],
	])
	const archivedSessionIds = []
	const sessions = new Map()
	const calls = []
	const registeredTools = new Map()
	let seq = 0

	const makeSession = (id) => ({
		id,
		header: { cwd: '/tmp' },
		snapshotEvents: () => [],
	})

	const ctx = {
		logger: Object.assign(() => ({ warn: () => {}, info: () => {} }), { warn: () => {}, info: () => {} }),
		workspaceRegistry: {
			archivedSessionIds,
			list: () => [...workspaces.values()],
			get: id => workspaces.get(id),
			resolveByPath: async p => [...workspaces.values()].find(w => w.path === p),
			create: async p => {
				const id = `ws-${workspaces.size + 1}`
				const ws = { id, title: p.split('/').pop(), path: p, sessionIds: [], setTitle: async function (t) { this.title = t } }
				workspaces.set(id, ws)
				calls.push({ op: 'registry.create', path: p, id })
				return ws
			},
			unarchiveSession: async () => {},
		},
		sessions: {
			get: id => sessions.get(id),
			flush: async () => true,
		},
		sessionPersistence: {
			stat: async id => (sessions.has(id) ? { id } : undefined),
		},
		agents: {
			get: () => undefined,
		},
		sessionController: {
			list: async () => ({ items: [] }),
			create: async args => {
				const id = args.sessionId ?? `sess-${++seq}`
				sessions.set(id, makeSession(id))
				calls.push({ op: 'session.create', args, id })
				return { sessionId: id }
			},
			rename: async args => {
				calls.push({ op: 'session.rename', args })
				return { title: args.title, seq: 1 }
			},
			selectModel: async args => {
				calls.push({ op: 'session.selectModel', args })
				return {
					selected: {
						provider: args.provider,
						model: args.model,
						...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
					},
				}
			},
			prompt: async args => {
				calls.push({ op: 'session.prompt', args })
				return { accepted: true }
			},
			cancel: () => {},
			resolveAgent: async id => ({ agent: { id, session: sessions.get(id) } }),
		},
		get(name) {
			if (name === 'modelController' && withModelController) {
				return {
					catalog: async () => ({
						default: { provider: 'deepseek', model: 'deepseek-chat' },
						groups: [{
							id: 'deepseek',
							name: 'DeepSeek',
							models: [{
								id: 'deepseek-reasoner',
								name: 'DeepSeek R1',
								reasoning: {
									defaultEffort: 'high',
									efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
								},
							}],
						}],
					}),
				}
			}
			if (name === 'workspaceController' && withWorkspaceController) {
				return {
					create: async ({ path }) => {
						const existing = [...workspaces.values()].find(w => w.path === path)
						if (existing) return { workspace: { workspaceId: existing.id, title: existing.title }, created: false }
						const id = `ws-${workspaces.size + 1}`
						const ws = { id, title: path.split('/').pop(), path, sessionIds: [], setTitle: async function (t) { this.title = t } }
						workspaces.set(id, ws)
						calls.push({ op: 'wc.create', path, id })
						return { workspace: { workspaceId: id, title: ws.title }, created: true }
					},
					rename: async ({ workspaceId, title }) => {
						const ws = workspaces.get(workspaceId)
						ws.title = title
						calls.push({ op: 'wc.rename', workspaceId, title })
						return { workspace: { workspaceId, title } }
					},
				}
			}
			return undefined
		},
	}

	return { ctx, calls, archivedSessionIds, registeredTools, workspaces, sessions }
}

test('desktop maid runtime and tools support models, workspace create, session create, set model, and task model selection', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-maid-tools-'))

	const host = createFakeHost()
	const store = await openStore(dir)
	const persona = await openPersona(dir)
	const memory = await openMemory(dir)
	const profile = { read: () => ({ name: 'Narwal', avatarVersion: null }), saveName: async n => ({ name: n }), saveAvatarFile: async () => ({}) }
	const runtime = createRuntime(host.ctx, { store, persona, memory, profile })
	runtime.setSchedules({ available: () => false, list: async () => [], create: async () => ({}) })
	t.after(async () => {
		await runtime.close()
		await Promise.allSettled([store.settle(), persona.settle(), memory.settle?.()])
		await rm(dir, { recursive: true, force: true })
	})

	const agent = {
		id: runtime.main,
		session: { id: runtime.main, header: { cwd: dir }, snapshotEvents: () => [] },
		ctx: {
			tools: {
				register: tool => {
					host.registeredTools.set(tool.name, tool)
					return () => host.registeredTools.delete(tool.name)
				},
			},
			systemPrompt: {
				getSectionOrder: () => 10,
				section: () => () => {},
				context: () => () => {},
			},
			get: () => undefined,
		},
	}

	const disposeTools = attachTools(agent, runtime, { defineTool: def => def })
	t.after(() => disposeTools())

	const execTool = async (name, args = {}) => {
		const tool = host.registeredTools.get(name)
		assert.ok(tool, `tool ${name} should be registered`)
		return tool.execute(args, { agent, signal: new AbortController().signal })
	}

	const catalog = await execTool('maid_models')
	assert.deepEqual(catalog.default, { provider: 'deepseek', model: 'deepseek-chat' })
	assert.deepEqual(catalog.groups[0].models[0].reasoningEfforts, ['low', 'high'])
	assert.equal(catalog.groups[0].models[0].defaultEffort, 'high')

	const ws = await execTool('maid_workspace_create', { path: '/tmp/my-proj', title: 'My Proj' })
	assert.equal(ws.created, true)
	assert.equal(ws.title, 'My Proj')

	const created = await execTool('maid_session_create', {
		workspaceId: ws.id,
		title: 'Fix Bug',
		provider: 'deepseek',
		model: 'deepseek-reasoner',
		reasoningEffort: 'high',
		prompt: 'Investigate test failure',
	})
	assert.equal(created.workspaceId, ws.id)
	assert.equal(created.title, 'Fix Bug')
	assert.deepEqual(created.modelSelection, {
		provider: 'deepseek',
		model: 'deepseek-reasoner',
		reasoningEffort: 'high',
	})
	assert.equal(created.prompted, true)

	const switched = await execTool('maid_session_set_model', {
		sessionId: created.sessionId,
		provider: 'deepseek',
		model: 'deepseek-chat',
	})
	assert.deepEqual(switched.selected, { provider: 'deepseek', model: 'deepseek-chat' })

	host.archivedSessionIds.push('sess-archived')
	await assert.rejects(
		() => execTool('maid_session_set_model', { sessionId: 'sess-archived', provider: 'deepseek', model: 'deepseek-chat' }),
		/归档/,
	)
	await assert.rejects(
		() => execTool('maid_session_create', { provider: 'deepseek' }),
		/同时提供 provider 和 model/,
	)

	const task = await execTool('maid_task_create', {
		title: 'Run Refactor',
		goal: 'Refactor module',
		workspaceId: ws.id,
		provider: 'deepseek',
		model: 'deepseek-reasoner',
		reasoningEffort: 'low',
	})
	assert.deepEqual(task.modelSelection, {
		provider: 'deepseek',
		model: 'deepseek-reasoner',
		reasoningEffort: 'low',
	})
	const savedTask = runtime.readTask(task.id)
	await runtime.ensureSession(savedTask.sessionId)
	const taskModelCall = host.calls.find(c => c.op === 'session.selectModel' && c.args.sessionId === savedTask.sessionId)
	assert.ok(taskModelCall)
	assert.deepEqual(taskModelCall.args, {
		sessionId: savedTask.sessionId,
		provider: 'deepseek',
		model: 'deepseek-reasoner',
		reasoningEffort: 'low',
	})

	// maid_project_progress must NOT be registered
	assert.equal(host.registeredTools.has('maid_project_progress'), false)
	// maid_read_session MUST be registered
	assert.equal(host.registeredTools.has('maid_read_session'), true)
})

test('desktop maid supports listing all sessions and reading project session conversations', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-maid-read-'))

	const host = createFakeHost()
	const store = await openStore(dir)
	const persona = await openPersona(dir)
	const memory = await openMemory(dir)
	const profile = { read: () => ({ name: 'Narwal', avatarVersion: null }), saveName: async n => ({ name: n }), saveAvatarFile: async () => ({}) }
	const runtime = createRuntime(host.ctx, { store, persona, memory, profile })
	runtime.setSchedules({ available: () => false, list: async () => [], create: async () => ({}) })
	t.after(async () => {
		await runtime.close()
		await Promise.allSettled([store.settle(), persona.settle(), memory.settle?.()])
		await rm(dir, { recursive: true, force: true })
	})

	const ws1 = host.workspaces.get('ws-1')
	ws1.sessionIds.push('sess-a')

	const richEvents = [
		{ seq: 0, type: 'session/title', time: 1000, data: { title: 'Initial Title' } },
		{ seq: 1, type: 'session/title', time: 1050, data: { title: 'Fix Auth Flow' } },
		{
			seq: 2,
			type: 'user/message',
			time: 1100,
			data: {
				id: 'u-1',
				source: { kind: 'user', rpcId: 'rpc-1' },
				content: [{ type: 'text', text: 'Check this screenshot' }, { type: 'image', data: '...' }],
			},
		},
		// Duplicate rpcId should be deduplicated
		{
			seq: 3,
			type: 'user/message',
			time: 1105,
			data: {
				id: 'u-1-dup',
				source: { kind: 'user', rpcId: 'rpc-1' },
				content: [{ type: 'text', text: 'Check this screenshot' }],
			},
		},
		{
			seq: 4,
			type: 'assistant/message',
			time: 1200,
			surfaceOp: 'append',
			data: {
				message: {
					id: 'a-1',
					content: [{ type: 'tool-call', name: 'read_file' }, { type: 'tool-call', name: 'grep' }],
				},
			},
		},
		// Same assistant message id replaces previous entry
		{
			seq: 5,
			type: 'assistant/message',
			time: 1300,
			surfaceOp: 'append',
			data: {
				message: {
					id: 'a-2',
					content: [{ type: 'text', text: 'Draft reply' }],
				},
			},
		},
		{
			seq: 6,
			type: 'assistant/message',
			time: 1350,
			surfaceOp: 'delta',
			data: {
				message: {
					id: 'a-2',
					content: [{ type: 'text', text: 'Should be skipped' }],
				},
			},
		},
		{
			seq: 7,
			type: 'assistant/message',
			time: 1400,
			surfaceOp: 'append',
			data: {
				message: {
					id: 'a-2',
					content: [{ type: 'text', text: 'Fixed the token check.' }],
				},
			},
		},
		{
			seq: 8,
			type: 'user/message',
			time: 1500,
			data: { id: 'u-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'Ship it' }] },
		},
	]
	host.sessions.set('sess-a', {
		id: 'sess-a',
		header: { cwd: '/tmp' },
		snapshotEvents: () => richEvents,
	})
	host.ctx.sessionController.list = async () => ({
		items: [
			{ sessionId: runtime.main, blank: false, running: false, agentAvailable: true, projections: { values: { title: 'Narwal' } } },
			{ sessionId: 'sess-a', blank: false, running: true, agentAvailable: true, projections: { values: { title: 'Fix Auth Flow' } } },
			{ sessionId: 'sess-ungrouped', blank: false, running: false, agentAvailable: true, projections: { values: { title: 'Quick Note' } } },
			{ sessionId: 'sess-blank', blank: true, running: false, agentAvailable: true, projections: { values: { title: '' } } },
		],
	})

	const agent = {
		id: runtime.main,
		session: { id: runtime.main, header: { cwd: dir }, snapshotEvents: () => [] },
		ctx: {
			tools: {
				register: tool => {
					host.registeredTools.set(tool.name, tool)
					return () => host.registeredTools.delete(tool.name)
				},
			},
			systemPrompt: {
				getSectionOrder: () => 10,
				section: () => () => {},
				context: () => () => {},
			},
			get: () => undefined,
		},
	}
	const disposeTools = attachTools(agent, runtime, { defineTool: def => def })
	t.after(() => disposeTools())

	const execTool = async (name, args = {}) => {
		const tool = host.registeredTools.get(name)
		assert.ok(tool, `tool ${name} should be registered`)
		return tool.execute(args, { agent, signal: new AbortController().signal })
	}

	const scoped = await execTool('maid_project_sessions', { workspaceId: 'ws-1' })
	assert.deepEqual(scoped, [
		{ id: 'sess-a', title: 'Fix Auth Flow', workspaceId: 'ws-1', status: 'running' },
	])

	const all = await execTool('maid_project_sessions', {})
	assert.deepEqual(all, [
		{ id: 'sess-a', title: 'Fix Auth Flow', workspaceId: 'ws-1', status: 'running' },
		{ id: 'sess-ungrouped', title: 'Quick Note', workspaceId: null, status: 'idle' },
	])

	const full = await execTool('maid_read_session', { sessionId: 'sess-a' })
	assert.equal(full.sessionId, 'sess-a')
	assert.equal(full.title, 'Fix Auth Flow')
	assert.equal(full.workspaceId, 'ws-1')
	assert.equal(full.totalMessages, 4)
	assert.equal(full.returnedMessages, 4)
	assert.equal(full.truncated, false)
	assert.deepEqual(
		full.messages.map(m => ({ role: m.role, text: m.text })),
		[
			{ role: 'user', text: 'Check this screenshot [图片]' },
			{ role: 'assistant', text: '[调用工具: read_file, grep]' },
			{ role: 'assistant', text: 'Fixed the token check.' },
			{ role: 'user', text: 'Ship it' },
		],
	)

	const limited = await execTool('maid_read_session', { sessionId: 'sess-a', limit: 2 })
	assert.equal(limited.totalMessages, 4)
	assert.equal(limited.returnedMessages, 2)
	assert.equal(limited.truncated, true)
	assert.deepEqual(
		limited.messages.map(m => m.text),
		['Fixed the token check.', 'Ship it'],
	)

	await assert.rejects(
		() => execTool('maid_read_session', { sessionId: runtime.main }),
		/无需重复读取/,
	)
	await assert.rejects(
		() => execTool('maid_read_session', { sessionId: 'sess-missing' }),
		/找不到这个会话/,
	)
})

test('desktop maid notifies bot main session when dispatched messages or created sessions finish', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'narwal-maid-dispatch-'))

	const host = createFakeHost()
	const store = await openStore(dir)
	const persona = await openPersona(dir)
	const memory = await openMemory(dir)
	const profile = { read: () => ({ name: 'Narwal', avatarVersion: null }), saveName: async n => ({ name: n }), saveAvatarFile: async () => ({}) }
	const runtime = createRuntime(host.ctx, { store, persona, memory, profile })
	runtime.setSchedules({ available: () => false, list: async () => [], create: async () => ({}) })
	t.after(async () => {
		await runtime.close()
		await Promise.allSettled([store.settle(), persona.settle(), memory.settle?.()])
		await rm(dir, { recursive: true, force: true })
	})

	const sessionLogs = new Map()
	const makeDynamicSession = id => ({
		id,
		header: { cwd: '/tmp' },
		snapshotEvents: () => sessionLogs.get(id) ?? [],
	})
	const targetLog = [
		{ seq: 0, type: 'session/title', time: 100, data: { title: 'Backend Refactor' } },
		{ seq: 1, type: 'user/message', time: 110, data: { id: 'u-old', source: { kind: 'user', rpcId: 'rpc-old' }, content: [{ type: 'text', text: 'old task' }] } },
	]
	sessionLogs.set('sess-target', targetLog)
	host.sessions.set('sess-target', makeDynamicSession('sess-target'))

	const origPrompt = host.ctx.sessionController.prompt
	const sentRequestIds = new Map()
	host.ctx.sessionController.prompt = async (args, signal) => {
		sentRequestIds.set(args.sessionId, args.requestId)
		if (args.sessionId && !host.sessions.has(args.sessionId)) {
			sessionLogs.set(args.sessionId, [])
			host.sessions.set(args.sessionId, makeDynamicSession(args.sessionId))
		}
		return origPrompt(args, signal)
	}

	const agent = {
		id: runtime.main,
		session: { id: runtime.main, header: { cwd: dir }, snapshotEvents: () => [] },
		ctx: {
			tools: {
				register: tool => {
					host.registeredTools.set(tool.name, tool)
					return () => host.registeredTools.delete(tool.name)
				},
			},
			systemPrompt: {
				getSectionOrder: () => 10,
				section: () => () => {},
				context: () => () => {},
			},
			get: () => undefined,
		},
	}
	const disposeTools = attachTools(agent, runtime, { defineTool: def => def })
	t.after(() => disposeTools())

	const execTool = async (name, args = {}) => {
		const tool = host.registeredTools.get(name)
		assert.ok(tool, `tool ${name} should be registered`)
		return tool.execute(args, { agent, signal: new AbortController().signal })
	}

	// 1. Dispatch message to existing busy session
	const sent = await execTool('maid_message_session', {
		sessionId: 'sess-target',
		message: 'Please run migration check',
	})
	assert.equal(sent.accepted, true)
	const botReqId = sentRequestIds.get('sess-target')
	assert.ok(botReqId)

	// Earlier unrelated user turn finishes first — must NOT trigger bot completion notice
	targetLog.push(
		{ seq: 2, type: 'user/message', time: 120, data: { id: 'u-prior', source: { kind: 'user', rpcId: 'rpc-prior' }, content: [{ type: 'text', text: 'queued before bot' }] } },
		{ seq: 3, type: 'assistant/message', time: 130, surfaceOp: 'append', data: { message: { id: 'a-prior', content: [{ type: 'text', text: 'Unrelated reply' }] } } },
		{ seq: 4, type: 'turn/end', time: 140, data: { reason: { kind: 'completed' } } },
	)
	runtime.runEvent(host.sessions.get('sess-target'), targetLog.at(-1))
	await new Promise(resolve => setTimeout(resolve, 40))
	assert.equal(store.read().inputs.filter(i => i.target === runtime.main).length, 0)

	// Now the Bot's dispatched turn finishes — MUST notify main session once
	targetLog.push(
		{ seq: 5, type: 'user/message', time: 150, data: { id: 'u-bot', source: { kind: 'user', rpcId: botReqId }, content: [{ type: 'text', text: 'Please run migration check' }] } },
		{ seq: 6, type: 'assistant/message', time: 160, surfaceOp: 'append', data: { message: { id: 'a-bot', content: [{ type: 'text', text: 'Migration check passed with zero issues.' }] } } },
		{ seq: 7, type: 'turn/end', time: 170, data: { reason: { kind: 'completed' } } },
	)
	runtime.runEvent(host.sessions.get('sess-target'), targetLog.at(-1))
	await waitFor(() => store.read().inputs.filter(i => i.target === runtime.main).length >= 1, 1500)

	const notices1 = store.read().inputs.filter(i => i.target === runtime.main)
	assert.equal(notices1.length, 1)
	assert.match(notices1[0].text, /\[会话完成通知\]/)
	assert.match(notices1[0].text, /Backend Refactor/)
	assert.match(notices1[0].text, /已完成（completed）/)
	assert.match(notices1[0].text, /Migration check passed with zero issues\./)

	// A subsequent turn/end must NOT duplicate the notification
	targetLog.push(
		{ seq: 8, type: 'user/message', time: 180, data: { id: 'u-later', source: { kind: 'user', rpcId: 'rpc-later' }, content: [{ type: 'text', text: 'later' }] } },
		{ seq: 9, type: 'turn/end', time: 190, data: { reason: { kind: 'completed' } } },
	)
	runtime.runEvent(host.sessions.get('sess-target'), targetLog.at(-1))
	await new Promise(resolve => setTimeout(resolve, 40))
	assert.equal(store.read().inputs.filter(i => i.target === runtime.main).length, 1)

	// 2. Create session with initial prompt that fails with error
	const created = await execTool('maid_session_create', {
		title: 'Failing Job',
		prompt: 'Run broken script',
	})
	const failReqId = sentRequestIds.get(created.sessionId)
	const failLog = [
		{ seq: 0, type: 'user/message', time: 200, data: { id: 'uf', source: { kind: 'user', rpcId: failReqId }, content: [{ type: 'text', text: 'Run broken script' }] } },
		{ seq: 1, type: 'turn/end', time: 210, data: { reason: { kind: 'error', error: { message: 'Model quota exceeded' } } } },
	]
	sessionLogs.set(created.sessionId, failLog)
	host.sessions.set(created.sessionId, makeDynamicSession(created.sessionId))
	runtime.runEvent(host.sessions.get(created.sessionId), failLog.at(-1))
	await waitFor(() => store.read().inputs.filter(i => i.target === runtime.main).length >= 2, 1500)

	const notices2 = store.read().inputs.filter(i => i.target === runtime.main)
	assert.equal(notices2.length, 2)
	assert.match(notices2[1].text, /Failing Job/)
	assert.match(notices2[1].text, /执行失败（error）/)
	assert.match(notices2[1].text, /Model quota exceeded/)
})
