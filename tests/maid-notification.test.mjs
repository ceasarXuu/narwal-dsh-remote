import assert from 'node:assert/strict'
import test from 'node:test'
import { notificationPreview, notificationTitles, taskTurnNotices } from '../notification-content.js'

test('notificationTitles returns Maid persona name and omits workspaceTitle for Maid session', () => {
	const ctx = {
		get(name) {
			if (name === 'maidConversation') {
				return {
					sessionId: 'maid-main-1',
					readProfile: () => ({ name: '超级可爱的蜜璃' }),
				}
			}
			if (name === 'workspaceRegistry') {
				return { list: () => [{ title: 'Should Not Appear', sessionIds: ['maid-main-1'] }] }
			}
			if (name === 'sessions') {
				return { get: () => ({ id: 'maid-main-1' }) }
			}
			if (name === 'sessionProjections') {
				return { snapshot: () => ({ values: { title: 'Raw Conversation Title' } }) }
			}
			return undefined
		},
	}

	assert.deepEqual(notificationTitles(ctx, 'maid-main-1'), {
		workspaceTitle: undefined,
		sessionTitle: '超级可爱的蜜璃',
		isMaid: true,
		senderName: '超级可爱的蜜璃',
	})
})

test('notificationTitles falls back to Maid when profile read throws', () => {
	const ctx = {
		get(name) {
			if (name === 'maidConversation') {
				return {
					sessionId: 'maid-main-1',
					readProfile: () => { throw new Error('boom') },
				}
			}
			return undefined
		},
	}

	assert.deepEqual(notificationTitles(ctx, 'maid-main-1'), {
		workspaceTitle: undefined,
		sessionTitle: 'Maid',
		isMaid: true,
		senderName: 'Maid',
	})
})

test('notificationPreview preserves isMaid, senderName, kind and drops workspaceTitle', () => {
	const result = notificationPreview({
		workspaceTitle: 'Ignored Workspace',
		sessionTitle: 'Ignored Session',
		summary: '晚上好，记得办备案。',
		isMaid: true,
		senderName: '超级可爱的蜜璃',
		kind: 'task-complete',
	})
	assert.deepEqual(result, {
		workspaceTitle: undefined,
		sessionTitle: '超级可爱的蜜璃',
		summary: '晚上好，记得办备案。',
		isMaid: true,
		senderName: '超级可爱的蜜璃',
		kind: 'task-complete',
	})

	const normal = notificationPreview({
		workspaceTitle: 'Narwal',
		sessionTitle: 'Fix Glass',
		summary: 'Done.',
		kind: 'agent-question',
	})
	assert.deepEqual(normal, {
		workspaceTitle: 'Narwal',
		sessionTitle: 'Fix Glass',
		summary: 'Done.',
		kind: 'agent-question',
	})
})

test('taskTurnNotices emits Maid fields for Maid turns and normal fields for regular turns', () => {
	const emitted = []
	const ctx = {
		get(name) {
			if (name === 'maidConversation') {
				return {
					sessionId: 'maid-main-1',
					readProfile: () => ({ name: '蜜璃' }),
				}
			}
			if (name === 'workspaceRegistry') {
				return { list: () => [{ title: 'Narwal', sessionIds: ['regular-1'] }] }
			}
			if (name === 'sessions') {
				return { get: id => ({ id }) }
			}
			if (name === 'sessionProjections') {
				return { snapshot: () => ({ values: { title: 'Regular Task' } }) }
			}
			return undefined
		},
	}

	const maidSession = { id: 'maid-main-1' }
	const regularSession = { id: 'regular-1' }
	const onEvent = taskTurnNotices(ctx, payload => emitted.push(payload))
	onEvent(maidSession, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '提醒你哦' }] } } })
	onEvent(maidSession, { type: 'turn/end', seq: 10, data: { turn: 1, reason: { kind: 'completed' } } })

	onEvent(regularSession, { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'All good' }] } } })
	onEvent(regularSession, { type: 'turn/end', seq: 20, data: { turn: 2, reason: { kind: 'completed' } } })

	assert.equal(emitted.length, 2)
	assert.deepEqual(emitted[0], {
		kind: 'task-complete',
		sessionId: 'maid-main-1',
		eventId: '10',
		workspaceTitle: undefined,
		sessionTitle: '蜜璃',
		isMaid: true,
		senderName: '蜜璃',
		preview: '提醒你哦',
	})
	assert.deepEqual(emitted[1], {
		kind: 'task-complete',
		sessionId: 'regular-1',
		eventId: '20',
		workspaceTitle: 'Narwal',
		sessionTitle: 'Regular Task',
		preview: 'All good',
	})
})
