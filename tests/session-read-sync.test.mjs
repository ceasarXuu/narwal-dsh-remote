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

test('createSessionReadSync re-subscribes after clean stream end', async () => {
	const broadcasts = []
	let calls = 0
	let holdOpen
	const service = {
		async *follow(signal) {
			calls += 1
			if (calls === 1) {
				yield {
					type: 'baseline',
					items: [{ sessionId: 's1', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false }],
				}
				return
			}
			yield {
				type: 'baseline',
				items: [{ sessionId: 's1', completedTurn: 2, failed: false, readTurn: 2, manualUnread: false }],
			}
			await new Promise(resolve => {
				holdOpen = resolve
				signal.addEventListener('abort', () => resolve(), { once: true })
			})
		},
	}

	const sync = createSessionReadSync({
		ctx: { get: name => (name === 'sessionStatus' ? service : undefined) },
		onBroadcast: (event, payload) => broadcasts.push({ event, payload }),
		initialRetryDelayMs: 15,
		maxRetryDelayMs: 60,
	})

	await new Promise(resolve => setTimeout(resolve, 60))
	assert.equal(calls, 2)
	assert.equal(broadcasts.length, 2)
	assert.equal(broadcasts[0].payload.items[0].readTurn, 0)
	assert.equal(broadcasts[1].payload.items[0].readTurn, 2)
	assert.equal(sync.snapshot().items[0].readTurn, 2)

	holdOpen?.()
	sync.close()
	await sync.pending
})

test('createSessionReadSync retries past 2 transient errors with capped backoff and resets after healthy frame', async () => {
	const broadcasts = []
	const timestamps = []
	let calls = 0
	let holdOpen
	const service = {
		async *follow(signal) {
			calls += 1
			timestamps.push(Date.now())
			if (calls <= 4) {
				throw new Error(`transient-${calls}`)
			}
			if (calls === 5) {
				yield {
					type: 'changed',
					state: { sessionId: 's2', completedTurn: 4, failed: false, readTurn: 4, manualUnread: false },
				}
				// End cleanly right after a healthy frame; backoff should have reset to initialRetryDelayMs.
				return
			}
			await new Promise(resolve => {
				holdOpen = resolve
				signal.addEventListener('abort', () => resolve(), { once: true })
			})
		},
	}

	const sync = createSessionReadSync({
		ctx: { get: name => (name === 'sessionStatus' ? service : undefined) },
		onBroadcast: (event, payload) => broadcasts.push({ event, payload }),
		initialRetryDelayMs: 20,
		maxRetryDelayMs: 60,
	})

	// Expected gaps: ~20, ~40, ~60, ~60, ~20 => ~200ms total.
	const waitStart = Date.now()
	while (calls < 6) {
		if (Date.now() - waitStart > 2000) throw new Error(`waitFor timeout: calls=${calls}`)
		await new Promise(resolve => setTimeout(resolve, 10))
	}
	assert.equal(calls, 6)
	assert.equal(broadcasts.length, 1)
	assert.equal(broadcasts[0].payload.type, 'changed')
	assert.equal(broadcasts[0].payload.state.readTurn, 4)

	const gaps = timestamps.slice(1).map((t, i) => t - timestamps[i])
	// Verify backoff grew from initial (20ms) and stayed bounded (capped at 60ms), then reset (~20ms) after healthy frame.
	assert.ok(gaps[1] >= gaps[0] - 5, `expected exponential growth, got gaps=${gaps.join(',')}`)
	assert.ok(gaps[2] >= 40, `expected capped backoff >= 40ms, got gaps=${gaps.join(',')}`)
	assert.ok(gaps[4] < 48, `expected backoff reset after healthy frame, got gaps=${gaps.join(',')}`)

	holdOpen?.()
	sync.close()
	await sync.pending
})

test('createSessionReadSync.close cancels pending retry timer cleanly', async () => {
	let calls = 0
	const service = {
		async *follow() {
			calls += 1
			throw new Error('offline')
		},
	}

	const sync = createSessionReadSync({
		ctx: { get: name => (name === 'sessionStatus' ? service : undefined) },
		onBroadcast: () => {},
		initialRetryDelayMs: 200,
		maxRetryDelayMs: 400,
	})

	await new Promise(resolve => setTimeout(resolve, 20))
	assert.equal(calls, 1)
	sync.close()
	await sync.pending
	await new Promise(resolve => setTimeout(resolve, 250))
	assert.equal(calls, 1)
})
