// Issue #11 阶段一复核补强：游标边界、epoch 资格、正文证明、生命周期与定时器。
// 夹具与 fake clock 在 `tests/helpers/bridge-rpc-follow-fixtures.mjs`。
import assert from 'node:assert/strict'
import test from 'node:test'

import { followEpoch } from '../session-transcript.js'
import {
	HEADER, LONG, assertFullBody, conversation, durableMessage, event, feeder, fresh,
	live, openLive, openLiveOn, openSnapshotOn, replayAttempt, send, settle, snapshotOf,
} from './helpers/bridge-rpc-follow-fixtures.mjs'

const isMessage = item => item.item?.event?.type === 'assistant/message'
const isDelta = item => item.item?.frame?.chunk?.type === 'text-delta'

/** 收集 compactor 创建/清理的定时器 id，用来直接断言 `dispose()` 同步取消。 */
function trackTimers(t) {
	const created = []
	const cleared = []
	const setTimer = globalThis.setTimeout
	const clearTimer = globalThis.clearTimeout
	globalThis.setTimeout = function (...args) {
		const id = setTimer.apply(this, args)
		created.push(id)
		return id
	}
	globalThis.clearTimeout = function (id) {
		cleared.push(id)
		return clearTimer.call(this, id)
	}
	t.after(() => {
		globalThis.setTimeout = setTimer
		globalThis.clearTimeout = clearTimer
	})
	return { created, cleared }
}

test('a mixed invalid raw sequence forces the whole snapshot instead of a partial suffix', async t => {
	/* 旧实现会跳过字符串序号后仍把 [1,2,3] 当成连续后缀；这里必须直接 reset。 */
	const bad = (seq, type, data) => ({ type: 'event', event: { type, seq, time: 1, data } })
	const records = [
		bad(1, 'turn/start', { turn: 0 }),
		bad(2, 'assistant/message', { turn: 0, step: 0, message: { id: 'm1', content: [{ type: 'text', text: 'x' }] } }),
		bad('2', 'turn/end', { turn: 0 }),
		bad(3, 'assistant/message', { turn: 0, step: 0, message: { id: 'm2', content: [{ type: 'text', text: 'y' }] } }),
	]
	const opened = await openSnapshotOn(t, fresh(t), bridge => ({
		narwalTranscript: { mode: 'summary', followVersion: 1, sinceSeq: 1, sinceEpoch: followEpoch(bridge, HEADER) },
	}), { snapshot: snapshotOf(records, { cursor: 3 }) })
	assert.equal(opened.snapshot.reset, true)
	assert.equal(Object.hasOwn(opened.snapshot, 'resumedFrom'), false)
	assert.deepEqual(opened.snapshot.records.map(entry => entry.event.seq), [1, 2, '2', 3])
})

test('raw event seq -1/-0 and out-of-order prefixes force a full reset', async t => {
	const message = (id) => event(3, 'assistant/message', { turn: 0, step: 0, message: { id, content: [{ type: 'text', text: 'z' }] } })
	for (const [label, records] of [
		['seq -1', [event(-1, 'turn/start', { turn: 0 }), event(1, 'turn/start', { turn: 0 }), event(2, 'turn/end', { turn: 0 }), message('m1')]],
		['seq -0', [event(-0, 'turn/start', { turn: 0 }), event(1, 'turn/start', { turn: 0 }), event(2, 'turn/end', { turn: 0 }), message('m2')]],
		['an out-of-order prefix', [event(2, 'turn/start', { turn: 0 }), event(1, 'turn/end', { turn: 0 }), message('m3')]],
	]) {
		const opened = await openSnapshotOn(t, fresh(t), bridge => ({
			narwalTranscript: { mode: 'summary', followVersion: 1, sinceSeq: 2, sinceEpoch: followEpoch(bridge, HEADER) },
		}), { snapshot: snapshotOf(records, { cursor: 3 }) })
		assert.equal(opened.snapshot.reset, true, label)
		assert.equal(Object.hasOwn(opened.snapshot, 'resumedFrom'), false, label)
		assert.deepEqual(opened.snapshot.records.map(entry => entry.event.seq), records.map(entry => entry.event.seq), label)
	}
})

test('a stale epoch cancels resumeTurn even when the turn number matches', async t => {
	/* 旧 epoch 撞上同回合号时，绝不能按 resumeTurn 带出旧 assistantStream 基线。 */
	const records = conversation().filter(entry => entry.event.type !== 'turn/end')
	const assistantStream = {
		revision: 3,
		activeAttempt: { attemptId: 'a1', turn: 0, step: 0, nextIndex: 1, stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['he'] }] },
	}
	const opened = await openSnapshotOn(t, fresh(t), {
		narwalTranscript: { mode: 'live', followVersion: 1, sinceSeq: 2, sinceEpoch: 'stale', resumeTurn: 0 },
	}, { snapshot: { ...snapshotOf(records), assistantStream } })
	assert.equal(opened.snapshot.reset, true)
	assert.equal(opened.snapshot.assistantStream, undefined, 'no old attempt baseline may survive')
	assert.equal(opened.snapshot.records.some(entry => entry.processLive === true), false, 'no turn is projected as live')
})

test('a mid-turn snapshot resumes with its baseline and keeps following the same subscription', async t => {
	const records = conversation().filter(entry => entry.event.type !== 'turn/end')
	const assistantStream = {
		revision: 3,
		activeAttempt: { attemptId: 'a1', turn: 0, step: 0, nextIndex: 1, stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['he'] }] },
	}
	const opened = await openSnapshotOn(t, fresh(t), bridge => ({
		narwalTranscript: { mode: 'live', followVersion: 1, sinceSeq: 1, sinceEpoch: followEpoch(bridge, HEADER), resumeTurn: 0 },
	}), { snapshot: { ...snapshotOf(records), assistantStream } })
	assert.equal(opened.snapshot.resumedFrom, 1)
	assert.deepEqual(opened.snapshot.records.map(entry => entry.event.seq), [2])
	assert.equal(opened.snapshot.assistantStream.activeAttempt.attemptId, 'a1')
	t.after(() => opened.feed.finish())
	const at = feeder(opened.feed)
	at.start()
	at.delta(0, 'tail')
	await settle()
	assert.ok(opened.sent.some(item => item.id === 's1' && item.item?.frame?.chunk?.type === 'text-delta'))
})

test('a question call in the prefix still makes a suffix-only result a question reply', async t => {
	const records = [
		event(0, 'turn/start', { turn: 0 }),
		event(1, 'tool/call', {
			turn: 0, step: 0, callId: 'c1', name: 'ask_user_question',
			arguments: JSON.stringify({ questions: [{ id: 'q1', question: 'Q?' }] }),
		}),
		event(2, 'tool/result', {
			turn: 0, step: 0, callId: 'c1',
			message: { source: { callId: 'c1' }, content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q1', selected: ['a'] }] }) }] },
		}),
		event(3, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'ok' }] }),
	]
	const opened = await openSnapshotOn(t, fresh(t), bridge => ({
		narwalTranscript: { mode: 'summary', followVersion: 1, sinceSeq: 1, sinceEpoch: followEpoch(bridge, HEADER) },
	}), { snapshot: snapshotOf(records) })
	assert.deepEqual(opened.snapshot.records.map(entry => entry.event.seq), [2, 3])
	const result = opened.snapshot.records.find(entry => entry.event.type === 'tool/result')
	assert.ok(result, 'the suffix keeps the question result')
	assert.match(result.event.data.message.content[0].text, /"answers"/, 'the prefix call proves this is a question result')
})

test('compaction only starts after the first frame declares narwalFollow.compact', async t => {
	/* 旧客户端可能带 streamCompact 却不带 followVersion：没有首帧声明就不得合帧。 */
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const { bridge, device, sent, feed } = fresh(t)
	send(bridge, device, { narwalTranscript: { mode: 'live', resumeTurn: 0, streamCompact: true } })
	await settle()
	const at = feeder(feed)
	at.start()
	at.blockStart(0)
	at.delta(0, 'a')
	at.delta(0, 'b')
	await settle()
	assert.deepEqual(sent.filter(isDelta).map(item => item.item.frame.chunk.text), ['a', 'b'],
		'without a declaration every delta is sent untouched')
})

test('a compact declaration after the first frame never enables compaction', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const fixture = fresh(t)
	/* 首帧缺 createdAt，无法确定 epoch，因此不声明 narwalFollow。 */
	const first = { ...snapshotOf(conversation()), header: { id: HEADER.id } }
	const opened = await openSnapshotOn(t, fixture, bridge => live(bridge, { streamCompact: true }), { snapshot: first })
	t.after(() => opened.feed.finish())
	assert.equal(Object.hasOwn(opened.snapshot, 'narwalFollow'), false, 'the first snapshot does not declare compact')
	/* 后续帧才声明 compact:true；只能看首帧，绝不能因此创建 compactor。 */
	opened.feed.push(snapshotOf(conversation()))
	await settle()
	const later = opened.sent.filter(frame => frame.id === 's1' && frame.item?.type === 'snapshot').at(-1).item
	assert.equal(later.narwalFollow?.compact, true, 'a later frame declares it')
	const at = feeder(opened.feed)
	at.start()
	at.blockStart(0)
	at.delta(0, 'a')
	at.delta(0, 'b')
	await settle()
	const texts = opened.sent.filter(frame => frame.id === 's1' && isDelta(frame)).map(frame => frame.item.frame.chunk.text)
	assert.deepEqual(texts, ['a', 'b'], 'the subscription never created a compactor')
})

test('a rewritten closed-block authority forces the message back to the full body', async t => {
	const original = LONG
	const rewritten = 'a rewritten body that is definitely long enough to save bytes too'
	for (const [label, body] of [['the delta body', original], ['the rewritten body', rewritten]]) {
		const { at, sent, feed } = await openLive(t)
		at.start()
		at.blockStart(0)
		at.delta(0, original)
		at.blockEnd(0, rewritten)
		feed.push(durableMessage([{ type: 'text', text: body }]))
		at.end()
		await settle()
		const record = sent.find(isMessage)
		assert.ok(record, label)
		assertFullBody(record, label)
		assert.equal(record.item.event.data.message.content[0].text, body)
	}
})

test('a close type conflicting with the open block forces the message to keep its full body', async t => {
	const { at, sent, feed } = await openLive(t)
	at.start()
	at.blockStart(0, 'text')
	at.delta(0, LONG)
	at.blockEnd(0, LONG, 'reasoning')
	feed.push(durableMessage([{ type: 'text', text: LONG }]))
	at.end()
	await settle()
	const record = sent.find(isMessage)
	assert.ok(record)
	assertFullBody(record, 'a type-conflicting close')
	assert.equal(record.item.event.data.message.content[0].text, LONG)
})

test('a durable candidate falls back immediately before the next raw item, even a filtered one', async t => {
	for (const [label, next] of [
		['a delta', at => at.delta(0, 'tail')],
		['a filtered host frame', at => at.blockStart(5, 'tool-call')],
	]) {
		const { at, sent, feed } = await openLive(t)
		replayAttempt(at)
		feed.push(durableMessage())
		await settle()
		assert.equal(sent.some(isMessage), false, `${label}: still held`)
		const mark = sent.length
		next(at)
		await settle()
		const message = sent.slice(mark).find(isMessage)
		assert.ok(message, `${label}: the candidate must be emitted before the next item`)
		assertFullBody(message, label)
		if (label === 'a delta') {
			t.mock.timers.tick(40)
			await settle()
			const order = sent.slice(mark).filter(item => isMessage(item) || isDelta(item))
			assert.deepEqual(order.map(item => (isMessage(item) ? 'message' : 'delta')), ['message', 'delta'],
				'the durable message precedes the buffered next delta')
		}
	}
})

test('dispose() synchronously clears the flush timer', async t => {
	const fixture = await openLive(t)
	const task = fixture.device.streams.get('s1')
	const { created, cleared } = trackTimers(t)
	fixture.at.start()
	fixture.at.blockStart(0)
	fixture.at.delta(0, 'a')
	await settle()
	fixture.at.delta(0, 'b')
	await settle()
	assert.equal(created.length, 1, 'the buffered tail owns exactly one timer')
	task.handle.dispose()
	assert.deepEqual(cleared, created, 'the flush timer is cleared synchronously, before the iterator settles')
	t.mock.timers.tick(1000)
	await settle()
	assert.deepEqual(fixture.texts(), ['a'], 'the dropped tail is never flushed')
})

test('dispose() synchronously clears the terminal-wait timer', async t => {
	const fixture = await openLive(t)
	const task = fixture.device.streams.get('s1')
	replayAttempt(fixture.at)
	await settle()
	const { created, cleared } = trackTimers(t)
	fixture.feed.push(durableMessage())
	await settle()
	assert.equal(created.length, 1, 'the staged candidate owns exactly one timer')
	task.handle.dispose()
	assert.deepEqual(cleared, created, 'the terminal-wait timer is cleared synchronously')
	t.mock.timers.tick(1000)
	await settle()
	assert.equal(fixture.sent.some(isMessage), false, 'the discarded candidate is never emitted')
})

test('a host handle without dispose() still clears both timers synchronously', async t => {
	/* 两个订阅都先开好：mock clock 由第一次开流安装，之后再挂定时器探针。 */
	const fixtures = {
		flush: await openLiveOn(t, fresh(t, { hostDispose: false })),
		terminal: await openLiveOn(t, fresh(t, { hostDispose: false })),
	}
	const tracker = trackTimers(t)
	for (const [label, fixture, setup] of [
		['flush timer', fixtures.flush, async fixture => {
			fixture.at.start()
			fixture.at.blockStart(0)
			fixture.at.delta(0, 'a')
			await settle()
			fixture.at.delta(0, 'b')
			await settle()
		}],
		['terminal-wait timer', fixtures.terminal, async fixture => {
			replayAttempt(fixture.at)
			await settle()
			fixture.feed.push(durableMessage())
			await settle()
		}],
	]) {
		tracker.created.length = 0
		tracker.cleared.length = 0
		await setup(fixture)
		const task = fixture.device.streams.get('s1')
		assert.equal(typeof task.handle.dispose, 'function', `${label}: the bridge always provides dispose`)
		assert.ok(fixture.feed.pending() > 0, `${label}: next() is still pending`)
		assert.equal(tracker.created.length, 1, `${label}: exactly one timer is pending`)
		task.handle.dispose()
		assert.deepEqual(tracker.cleared, tracker.created, `${label}: the timer is cleared synchronously`)
		t.mock.timers.tick(1000)
		await settle()
		if (label === 'flush timer') assert.deepEqual(fixture.texts(), ['a'], `${label}: the tail is dropped`)
		else assert.equal(fixture.sent.some(isMessage), false, `${label}: the candidate is dropped`)
	}
})

test('compaction stays isolated between two subscriptions on one bridge instance', async t => {
	const fixture = fresh(t)
	const a = await openLiveOn(t, fixture, { id: 's1' })
	const b = await openLiveOn(t, fixture, { id: 's2' })
	for (const [subscription, text] of [[a, 'aa'], [b, 'cc']]) {
		subscription.at.start()
		subscription.at.blockStart(0)
		subscription.at.delta(0, text)
		await settle()
	}
	a.at.delta(0, 'bb')
	await settle()
	assert.deepEqual(a.texts(), ['aa'], 'each subscription keeps its own buffer')
	assert.deepEqual(b.texts(), ['cc'])
	t.mock.timers.tick(40)
	await settle()
	assert.deepEqual(a.texts(), ['aa', 'bb'])
	assert.deepEqual(b.texts(), ['cc'], 'the sibling subscription must not receive the flushed tail')
})

test('a delayed flush is dropped when ownership, revision, or task changes', async t => {
	for (const [label, mutate] of [
		['device ownership', fixture => fixture.bridge.devices.delete(fixture.device.sessionId)],
		['activity revision', fixture => { fixture.device.activityRevision += 1 }],
		['stream task', fixture => fixture.device.streams.delete('s1')],
	]) {
		const fixture = await openLive(t, true)
		mutate(fixture)
		t.mock.timers.tick(40)
		await settle()
		assert.deepEqual(fixture.texts(), ['a'], `${label}: the buffered tail must not be sent`)
	}
})
