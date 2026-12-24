import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionReadSync } from '../session-read-sync.js'

test('createSessionReadSync streams baseline and changed events and forwards markRead', async () => {
	const broadcasts = []
	const marks = []
	let pushFrame
	let endStream
	const service = {
		async *follow(signal) {
			yield {
				type: 'baseline',
				items: [
					{ sessionId: 's1', completedTurn: 3, failed: false, readTurn: 1, manualUnread: false },
				],
			}
			while (!signal.aborted) {
				const frame = await new Promise(resolve => {
					pushFrame = resolve
					endStream = () => resolve(null)
					signal.addEventListener('abort', () => resolve(null), { once: true })
				})
				if (!frame) return
				yield frame
			}
		},
		async mark(sessionId, action) {
			marks.push({ sessionId, action })
		},
	}

	const sync = createSessionReadSync({
		ctx: { get: name => (name === 'sessionStatus' ? service : undefined) },
		onBroadcast: (event, payload) => broadcasts.push({ event, payload }),
	})

	await new Promise(resolve => setTimeout(resolve, 15))
	assert.deepEqual(sync.snapshot(), {
		available: true,
		items: [{ sessionId: 's1', completedTurn: 3, failed: false, readTurn: 1, manualUnread: false }],
	})
	assert.equal(broadcasts[0]?.event, 'narwal/session-read')
	assert.equal(broadcasts[0]?.payload.type, 'baseline')

	pushFrame({
		type: 'changed',
		state: { sessionId: 's1', completedTurn: 3, failed: false, readTurn: 3, manualUnread: false },
	})
	await new Promise(resolve => setTimeout(resolve, 15))
	assert.equal(sync.snapshot().items[0].readTurn, 3)
	assert.equal(broadcasts[1]?.payload.type, 'changed')

	const res = await sync.markRead('s1')
	assert.deepEqual(res, { ok: true, available: true, sessionId: 's1', throughTurn: 3 })
	assert.deepEqual(marks, [{ sessionId: 's1', action: { type: 'read', throughTurn: 3 } }])

	endStream?.()
	sync.close()
	await sync.pending
})

test('createSessionReadSync degrades gracefully when sessionStatus is unavailable', async () => {
	const sync = createSessionReadSync({
		ctx: { get: () => undefined },
		onBroadcast: () => { throw new Error('should not broadcast') },
	})
	assert.deepEqual(sync.snapshot(), { available: false, items: [] })
	assert.deepEqual(await sync.markRead('s1', 2), { ok: true, available: false })
	sync.close()
})
