import assert from 'node:assert/strict'
import test from 'node:test'

import {
	answerToolApproval,
	answerUserQuestion,
	openQuestionEvents,
	watchPendingQuestions,
} from '../user-questions.js?event-result-args'
import {
	TIMELINE_METHODS,
	handleTimelineRpc,
	hasTimelineCapability,
} from '../timeline.js'
import {
	CODE_REVIEW_METHODS,
	handleCodeReviewRpc,
} from '../code-review.js'
import {
	buildCompatSnapshot,
	probeDshCapabilities,
} from '../dsh-compat.js'
import { handleDeviceFrame } from '../bridge-rpc.js'

function createMockGateway(frames, outcomes) {
	return {
		wireStream: {
			async open(name) {
				assert.equal(name, '$events')
				return {
					async *[Symbol.asyncIterator]() {
						for (const frame of frames) yield frame
					},
				}
			},
		},
		connection: {
			async fetch(request) {
				const body = await request.json()
				outcomes.push(body.payload.args)
				return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 })
			},
		},
	}
}

test('#1 user-questions: approval/request yields approval and answerToolApproval validates decision', async () => {
	const outcomes = []
	const frames = [
		{ type: 'ready', clientId: 'c1' },
		{
			type: 'waterfall',
			event: 'approval/request',
			eventId: 'ev-bad',
			agentId: 'sess-1',
			request: { toolName: '   ', callId: 'call-0' },
		},
		{
			type: 'waterfall',
			event: 'approval/request',
			eventId: 'ev-1',
			agentId: 'sess-1',
			request: { toolName: 'bash', callId: 'call-1', reason: 'rm tmp', displayReason: 'Delete temp file' },
		},
		{
			type: 'waterfall',
			event: 'approval/request',
			eventId: 'ev-2',
			agentId: 'sess-1',
			request: { toolName: 'write_file', callId: 'call-2', reason: 'overwrite', displayReason: 'Overwrite config' },
		},
		{
			type: 'waterfall',
			event: 'other/event',
			eventId: 'ev-other',
			agentId: 'sess-1',
			request: {},
		},
	]
	const mock = createMockGateway(frames, outcomes)
	const device = { peer: { id: 'p1' }, tokenId: 'direct' }
	const sub = openQuestionEvents(mock, mock.connection, device)
	const yielded = []

	for await (const item of sub) {
		yielded.push(item)
		if (item.type === 'approval' && item.eventId === 'ev-1') {
			await assert.rejects(
				() => Promise.resolve(answerToolApproval(device, { eventId: 'ev-1', decision: 'always-allow' })),
				{ code: 'narwal/approval-invalid' },
			)
			// Ordinary answerUserQuestion must NOT answer an approval item
			const wrongPath = await answerUserQuestion(device, { eventId: 'ev-1', answer: { answers: [] } })
			assert.equal(wrongPath, false)
			const ok = await answerToolApproval(device, { eventId: 'ev-1', decision: 'allowed-once' })
			assert.equal(ok, true)
			// Second attempt returns false because it was deleted from pending
			const dup = await answerToolApproval(device, { eventId: 'ev-1', decision: 'rejected' })
			assert.equal(dup, false)
		}
		if (item.type === 'approval' && item.eventId === 'ev-2') {
			const ok = await answerToolApproval(device, { eventId: 'ev-2', decision: 'rejected' })
			assert.equal(ok, true)
		}
	}

	assert.deepEqual(yielded, [
		{ type: 'ready' },
		{
			type: 'approval',
			eventId: 'ev-1',
			sessionId: 'sess-1',
			callId: 'call-1',
			toolName: 'bash',
			reason: 'rm tmp',
			displayReason: 'Delete temp file',
		},
		{
			type: 'approval',
			eventId: 'ev-2',
			sessionId: 'sess-1',
			callId: 'call-2',
			toolName: 'write_file',
			reason: 'overwrite',
			displayReason: 'Overwrite config',
		},
	])
	assert.deepEqual(outcomes, [
		{ clientId: 'c1', eventId: 'ev-bad', outcome: { kind: 'next' } },
		{ clientId: 'c1', eventId: 'ev-1', outcome: { kind: 'result', value: 'allowed-once' } },
		{ clientId: 'c1', eventId: 'ev-2', outcome: { kind: 'result', value: 'rejected' } },
		{ clientId: 'c1', eventId: 'ev-other', outcome: { kind: 'next' } },
	])
})

test('#1 user-questions: approval-question supports intent.remember, rejects custom & invalid label & multi-select overflow', async () => {
	const outcomes = []
	const approvalQuestions = [
		{
			id: 'q1',
			multiSelect: false,
			intent: {
				kind: 'approval',
				approve: 'Allow once',
				reject: 'Deny',
				remember: { approve: 'Always allow', reject: 'Always deny' },
			},
			options: [{ label: 'Allow once' }, { label: 'Deny' }],
		},
	]
	const frames = [
		{ type: 'ready', clientId: 'c2' },
		{
			type: 'waterfall',
			event: 'user-questions/request',
			eventId: 'ev-qa',
			agentId: 'sess-qa',
			request: { wait: { callId: 'call-qa' }, questions: approvalQuestions },
		},
	]
	const mock = createMockGateway(frames, outcomes)
	const device = { peer: { id: 'p2' }, tokenId: 'direct' }
	const sub = openQuestionEvents(mock, mock.connection, device)
	const yielded = []

	for await (const item of sub) {
		yielded.push(item)
		if (item.type === 'approval-question') {
			// Reject custom text
			await assert.rejects(
				() => Promise.resolve(answerToolApproval(device, {
					eventId: 'ev-qa',
					answer: { answers: [{ id: 'q1', selected: ['Allow once'], custom: 'override' }] },
				})),
				{ code: 'narwal/approval-invalid' },
			)
			// Reject invalid label
			await assert.rejects(
				() => Promise.resolve(answerToolApproval(device, {
					eventId: 'ev-qa',
					answer: { answers: [{ id: 'q1', selected: ['Unknown option'] }] },
				})),
				{ code: 'narwal/approval-invalid' },
			)
			// Reject >1 selection for single-select
			await assert.rejects(
				() => Promise.resolve(answerToolApproval(device, {
					eventId: 'ev-qa',
					answer: { answers: [{ id: 'q1', selected: ['Allow once', 'Always allow'] }] },
				})),
				{ code: 'narwal/approval-invalid' },
			)
			// Accept intent.remember.approve
			const ok = await answerToolApproval(device, {
				eventId: 'ev-qa',
				answer: { answers: [{ id: 'q1', selected: ['Always allow'] }] },
			})
			assert.equal(ok, true)
		}
	}

	assert.equal(yielded[1].type, 'approval-question')
	assert.equal(yielded[1].callId, 'call-qa')
	assert.deepEqual(outcomes, [
		{
			clientId: 'c2',
			eventId: 'ev-qa',
			outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: ['Always allow'] }] } },
		},
	])
})

test('#1 user-questions: watchPendingQuestions includes approval/request', async () => {
	let rows = []
	const notified = []
	const gateway = { getPendingRemoteEvents: () => rows }
	const watch = watchPendingQuestions(gateway, sessionId => notified.push(sessionId))
	watch(true)
	await new Promise(resolve => setTimeout(resolve, 50))
	rows = [
		{ event: 'approval/request', agentId: 'sess-approval' },
		{ event: 'user-questions/request', agentId: 'sess-question' },
		{ event: 'other/event', agentId: 'sess-other' },
	]
	await new Promise(resolve => setTimeout(resolve, 1150))
	watch(false)
	assert.ok(notified.includes('sess-approval'))
	assert.ok(notified.includes('sess-question'))
	assert.ok(!notified.includes('sess-other'))
})

test('#2 timeline: capability check, unavailable fallback, all 6 edit actions, key stripping, invalid rejection', async () => {
	assert.deepEqual(TIMELINE_METHODS, ['timelineStatus', 'timelineEdit'])
	assert.equal(hasTimelineCapability({ get: () => undefined }), false)
	assert.equal(hasTimelineCapability({ get: k => k === 'timeline' ? {} : undefined }), false)
	assert.equal(hasTimelineCapability({ get: k => k === 'timeline' ? { edit: async () => ({}) } : undefined }), true)

	// No peer -> not-supported
	assert.deepEqual(
		await handleTimelineRpc({ ctx: {}, device: {}, method: 'timelineStatus' }),
		{ kind: 'unavailable', reason: 'not-supported' },
	)
	// No timeline service -> status false, edit unavailable
	assert.deepEqual(
		await handleTimelineRpc({ ctx: {}, device: { peer: { id: 'p1' } }, method: 'timelineStatus' }),
		{ kind: 'ok', available: false },
	)
	assert.deepEqual(
		await handleTimelineRpc({ ctx: {}, device: { peer: { id: 'p1' } }, method: 'timelineEdit', args: { action: 'remove' } }),
		{ kind: 'unavailable', reason: 'not-enabled' },
	)

	const calls = []
	const ctx = {
		get: k => k === 'timeline' ? {
			async edit(payload) {
				calls.push(payload)
				return { applied: payload.action }
			},
		} : undefined,
	}
	// Works over relay too when device.peer exists
	const relayDevice = { peer: { id: 'relay-p' }, tokenId: 'relay' }
	assert.deepEqual(
		await handleTimelineRpc({ ctx, device: relayDevice, method: 'timelineStatus' }),
		{ kind: 'ok', available: true },
	)

	const validCases = [
		{
			input: { action: 'import', sessionId: 's1', id: 'i1', content: '# plan', copy: true, continue: false, extra: 'drop' },
			expected: { action: 'import', sessionId: 's1', id: 'i1', content: '# plan', copy: true, continue: false },
		},
		{
			input: { action: 'remove', sessionId: 's1', tree: 't1', draft: true, bogus: 123 },
			expected: { action: 'remove', sessionId: 's1', tree: 't1', draft: true },
		},
		{
			input: { action: 'control', sessionId: 's1', target: { kind: 'tree', tree: 't1', extra: 1 }, id: 'c1', intent: 'pause', text: 'hold' },
			expected: { action: 'control', sessionId: 's1', target: { kind: 'tree', tree: 't1' }, id: 'c1', intent: 'pause', text: 'hold' },
		},
		{
			input: { action: 'control', sessionId: 's1', target: { kind: 'task', tree: 't1', task: 'k1', extra: 1 }, id: 'c2', intent: 'resume', text: '' },
			expected: { action: 'control', sessionId: 's1', target: { kind: 'task', tree: 't1', task: 'k1' }, id: 'c2', intent: 'resume', text: '' },
		},
		{
			input: { action: 'delivery', sessionId: 's1', id: 'd1', delivery: 'accepted', extra: true },
			expected: { action: 'delivery', sessionId: 's1', id: 'd1', delivery: 'accepted' },
		},
		{
			input: { action: 'annotate', sessionId: 's1', target: { kind: 'report', report: 'r1', extra: 2 }, id: 'a1', text: 'note', foo: 'bar' },
			expected: { action: 'annotate', sessionId: 's1', target: { kind: 'report', report: 'r1' }, id: 'a1', text: 'note' },
		},
		{
			input: { action: 'priority', sessionId: 's1', tree: 't1', task: 'k1', priority: 'P1', extra: 9 },
			expected: { action: 'priority', sessionId: 's1', tree: 't1', task: 'k1', priority: 'P1' },
		},
		{
			input: { action: 'priority', sessionId: 's1', tree: 't1', task: 'k1', priority: null },
			expected: { action: 'priority', sessionId: 's1', tree: 't1', task: 'k1', priority: null },
		},
	]
	for (const tc of validCases) {
		const res = await handleTimelineRpc({ ctx, device: relayDevice, method: 'timelineEdit', args: tc.input })
		assert.deepEqual(res, { kind: 'ok', result: { applied: tc.input.action } })
	}
	assert.deepEqual(calls, validCases.map(tc => tc.expected))

	const invalidCases = [
		{ action: 'unknown', sessionId: 's1' },
		{ action: 'import', sessionId: '', id: 'i1', content: 'x' },
		{ action: 'control', sessionId: 's1', target: { kind: 'report', report: 'r1' }, id: 'c1', intent: 'pause', text: '' },
		{ action: 'control', sessionId: 's1', target: { kind: 'tree', tree: 't1' }, id: 'c1', intent: 'stop', text: '' },
		{ action: 'delivery', sessionId: 's1', id: 'd1', delivery: 'rejected' },
		{ action: 'priority', sessionId: 's1', tree: 't1', task: 'k1', priority: 'P9' },
		{ action: 'priority', sessionId: 's1', tree: 't1', task: 'k1' },
	]
	for (const bad of invalidCases) {
		await assert.rejects(
			() => handleTimelineRpc({ ctx, device: relayDevice, method: 'timelineEdit', args: bad }),
			{ code: 'narwal/bad-request' },
		)
	}
})

test('#4 dsh-compat: detects timeline and sessionAutoResume without degrading core', () => {
	const emptyCaps = probeDshCapabilities({ get: () => undefined })
	assert.equal(emptyCaps.timeline, false)
	assert.equal(emptyCaps.sessionAutoResume, false)

	const services = new Map([
		['connection', { createPeer: () => ({}) }],
		['typertGateway', { invoke: async () => ({}), hasMethod: m => m === 'sessionAutoResume/watch' }],
		['timeline', { edit: async () => ({}) }],
	])
	const ctx = { get: k => services.get(k) }
	const caps = probeDshCapabilities(ctx)
	assert.equal(caps.timeline, true)
	assert.equal(caps.sessionAutoResume, true)

	const snap = buildCompatSnapshot({ ctx: { get: () => undefined }, dshVersion: '0.3.0-rc.4', hostIncompatible: false })
	assert.ok(!snap.degradedFeatures.includes('timeline'))
	assert.ok(!snap.degradedFeatures.includes('sessionAutoResume'))
})

test('#5 code-review: trackCodeReview uses sessionId, all 8 new write/worktree actions, capDiffFiles, and new forge errors', async () => {
	for (const name of [
		'submitCodeReview', 'mergeCodeReview', 'markCodeReviewReady', 'rerunCodeReviewChecks',
		'setCodeReviewAutoMerge', 'getLocalDiff', 'getWorktreeBases', 'requestWorktree',
	]) {
		assert.ok(CODE_REVIEW_METHODS.includes(name), `missing ${name}`)
	}

	const calls = []
	const prUrl = 'https://github.com/acme/web/pull/42'
	const deps = {
		invoke: async ({ namespace, method, args }) => {
			if (method === 'worktreeBases' || method === 'requestWorktree') {
				assert.equal(namespace, 'worktreeUi')
			} else {
				assert.equal(namespace, 'forgePanel')
			}
			calls.push({ method, args })
			if (method === 'localDiff') {
				return {
					headSha: 'abc',
					files: [{
						path: 'a.ts',
						status: 'modified',
						hunks: [{ header: '@@ -1 +1 @@', lines: Array.from({ length: 260 }, (_, i) => `+l${i}`) }],
					}],
				}
			}
			return { ok: true }
		},
	}
	const peer = { id: 'p1' }

	// trackCodeReview bugfix: MUST send sessionId, NOT session
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'trackCodeReview', args: { session: 's1', url: prUrl } })
	// submitCodeReview: comment (session-scoped) & review (URL-scoped)
	await handleCodeReviewRpc({
		ctx: null, deps, peer, method: 'submitCodeReview',
		args: { sessionId: 's1', url: prUrl, request: { headSha: 'h1', kind: 'comment', path: 'a.ts', side: 'R', startLine: 1, endLine: 2, body: 'nit' } },
	})
	await handleCodeReviewRpc({
		ctx: null, deps, peer, method: 'submitCodeReview',
		args: { url: prUrl, request: { headSha: 'h1', kind: 'review', event: 'approve', body: '', comments: [] } },
	})
	// mergeCodeReview (session & URL)
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'mergeCodeReview', args: { sessionId: 's1', url: prUrl, method: 'squash', headSha: 'h1' } })
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'mergeCodeReview', args: { url: prUrl, method: 'rebase', headSha: 'h1' } })
	// markCodeReviewReady (session & URL)
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'markCodeReviewReady', args: { sessionId: 's1', url: prUrl } })
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'markCodeReviewReady', args: { url: prUrl } })
	// rerunCodeReviewChecks (session & URL)
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'rerunCodeReviewChecks', args: { sessionId: 's1', url: prUrl, headSha: 'h1' } })
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'rerunCodeReviewChecks', args: { url: prUrl, headSha: 'h2' } })
	// setCodeReviewAutoMerge (session enabled & URL disabled)
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'setCodeReviewAutoMerge', args: { sessionId: 's1', url: prUrl, request: { enabled: true, method: 'merge', headSha: 'h1' } } })
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'setCodeReviewAutoMerge', args: { url: prUrl, request: { enabled: false } } })
	// getLocalDiff (capped)
	const localDiff = await handleCodeReviewRpc({
		ctx: null, deps, peer, method: 'getLocalDiff',
		args: { sessionId: 's1', scope: { kind: 'branch', base: 'main', commits: null } },
	})
	assert.equal(localDiff.kind, 'diff')
	assert.equal(localDiff.truncated, true)
	assert.equal(localDiff.files[0].hunks[0].lines.length, 240)
	// getWorktreeBases & requestWorktree
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'getWorktreeBases', args: { sessionId: 's1' } })
	await handleCodeReviewRpc({ ctx: null, deps, peer, method: 'requestWorktree', args: { sessionId: 's1', from: 'main', name: 'feat/x' } })

	assert.deepEqual(calls, [
		{ method: 'track', args: { sessionId: 's1', url: prUrl } },
		{ method: 'submitReview', args: { sessionId: 's1', url: prUrl, request: { kind: 'comment', headSha: 'h1', path: 'a.ts', side: 'R', startLine: 1, endLine: 2, body: 'nit' } } },
		{ method: 'reviewSubmit', args: { url: prUrl, request: { kind: 'review', headSha: 'h1', event: 'approve', body: '', comments: [] } } },
		{ method: 'merge', args: { sessionId: 's1', url: prUrl, method: 'squash', headSha: 'h1' } },
		{ method: 'reviewMerge', args: { url: prUrl, method: 'rebase', headSha: 'h1' } },
		{ method: 'markReady', args: { sessionId: 's1', url: prUrl } },
		{ method: 'reviewMarkReady', args: { url: prUrl } },
		{ method: 'rerunChecks', args: { sessionId: 's1', url: prUrl, request: { headSha: 'h1' } } },
		{ method: 'reviewRerunChecks', args: { url: prUrl, request: { headSha: 'h2' } } },
		{ method: 'setAutoMerge', args: { sessionId: 's1', url: prUrl, request: { enabled: true, method: 'merge', headSha: 'h1' } } },
		{ method: 'reviewSetAutoMerge', args: { url: prUrl, request: { enabled: false } } },
		{ method: 'localDiff', args: { sessionId: 's1', scope: { kind: 'branch', base: 'main', commits: null } } },
		{ method: 'worktreeBases', args: { sessionId: 's1', query: '' } },
		{ method: 'requestWorktree', args: { sessionId: 's1', from: 'main', name: 'feat/x' } },
	])

	// Verify new KNOWN_FORGE_ERRORS pass through unmodified
	const newErrors = [
		'forgePanel/invalid-branch',
		'forgePanel/invalid-name',
		'forgePanel/branch-exists',
		'forgePanel/session-started',
		'forgePanel/no-worktree',
		'forgePanel/not-a-checkout',
		'forgePanel/base-missing',
		'forgePanel/head-missing',
		'forgePanel/commits-missing',
		'forgePanel/commits-not-linear',
		'forgePanel/filter-config-failed',
		'forgePanel/no-fork-point',
	]
	for (const code of newErrors) {
		await assert.rejects(
			() => handleCodeReviewRpc({
				ctx: null,
				deps: { invoke: async () => { throw Object.assign(new Error(code), { code }) } },
				peer,
				method: 'requestWorktree',
				args: { sessionId: 's1', from: null, name: null },
			}),
			{ code },
		)
	}
})

test('bridge-rpc wires answerToolApproval, timelineEdit, and followForgePanel stream', async () => {
	const sent = []
	const streamCalls = []
	let approvalCalledWith = null
	const device = {
		sessionId: 'd1',
		tokenId: 'direct',
		transport: 'direct',
		peer: { id: 'p1' },
		active: true,
		disposed: false,
		activityRevision: 1,
		streams: new Map(),
		pendingUnsub: new Set(),
		userQuestions: {
			async answerApproval(eventId, args) {
				approvalCalledWith = { eventId, args }
				return true
			},
		},
	}
	const bridge = {
		stopping: false,
		hostIncompatible: false,
		ctx: {
			get: k => k === 'timeline' ? { edit: async payload => ({ ok: true, payload }) } : undefined,
		},
		devices: new Map([['d1', device]]),
		deps: {
			invoke: async () => ({}),
			stream: async req => {
				streamCalls.push(req)
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: 'snapshot', sessionId: req.args.sessionId }
					},
					dispose() {},
				}
			},
		},
		send: (_d, frame) => sent.push(frame),
		disposeStream: () => {},
	}

	handleDeviceFrame(bridge, device, { id: 'r1', ns: 'narwal', method: 'answerToolApproval', args: { eventId: 'e1', decision: 'allowed-once' } })
	handleDeviceFrame(bridge, device, { id: 'r2', ns: 'narwal', method: 'timelineEdit', args: { action: 'remove', sessionId: 's1', tree: 't1' } })
	handleDeviceFrame(bridge, device, { id: 's1', ns: 'narwal', method: 'followForgePanel', stream: true, args: { sessionId: 'sess-fp', extra: 'ignored' } })
	await new Promise(resolve => setTimeout(resolve, 20))

	assert.equal(approvalCalledWith.eventId, 'e1')
	assert.equal(approvalCalledWith.args.decision, 'allowed-once')
	assert.deepEqual(sent.find(f => f.id === 'r1'), { id: 'r1', ok: true, value: true })
	assert.deepEqual(sent.find(f => f.id === 'r2'), { id: 'r2', ok: true, value: { kind: 'ok', result: { ok: true, payload: { action: 'remove', sessionId: 's1', tree: 't1' } } } })
	assert.deepEqual(streamCalls, [{ namespace: 'forgePanel', method: 'follow', args: { sessionId: 'sess-fp' }, peer: { id: 'p1' } }])
	assert.deepEqual(sent.find(f => f.id === 's1' && f.item), { id: 's1', item: { type: 'snapshot', sessionId: 'sess-fp' } })
	assert.deepEqual(sent.find(f => f.id === 's1' && f.done), { id: 's1', done: true })
})
