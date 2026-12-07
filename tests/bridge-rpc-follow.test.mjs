// Issue #11 阶段一：#1 游标续传与 #2 40 ms 合帧的桥接端契约。
// 全部用例走真实入口 `handleDeviceFrame`，只替换 DSH 的 `deps.stream` 并注入 fake clock。
// 游标的逐条边界在 `tests/session-transcript.test.mjs`；这里验证它们如何落到线上。
import assert from 'node:assert/strict'
import test from 'node:test'

import { handleDeviceFrame } from '../bridge-rpc.js'
import { followEpoch } from '../session-transcript.js'
import {
	HEADER, LONG, REQUEST, assertFullBody, durableMessage, event, feeder, fresh, live,
	openLive, openSnapshot, replayAttempt, send, settle,
} from './helpers/bridge-rpc-follow-fixtures.mjs'

const isMessage = item => item.item?.event?.type === 'assistant/message'
const isDelta = item => item.item?.frame?.chunk?.type === 'text-delta'

test('the private transcript envelope never reaches the DSH host request', async t => {
	const { bridge, device, calls } = fresh(t)
	send(bridge, device, live(bridge, { sinceSeq: 2, streamCompact: true }))
	await settle()
	assert.equal(calls.length, 1)
	assert.deepEqual(calls[0].args, { request: REQUEST })
	const wire = JSON.stringify(calls[0].args)
	for (const field of ['narwalTranscript', 'sinceSeq', 'sinceEpoch', 'streamCompact', 'followVersion']) {
		assert.equal(wire.includes(field), false, `${field} must stay out of the host request`)
	}
})

test('an unsupported transcript mode still gets the private envelope stripped', async t => {
	const { bridge, device, calls } = fresh(t)
	send(bridge, device, { narwalTranscript: { mode: 'bogus', sinceSeq: 1, streamCompact: true } })
	await settle()
	assert.equal(calls.length, 1)
	assert.deepEqual(calls[0].args, { request: REQUEST })
	assert.equal(JSON.stringify(calls[0].args).includes('narwalTranscript'), false)
})

test('a fresh follow keeps the whole snapshot, a proven suffix is trimmed, an unprovable one resets', async t => {
	const whole = await openSnapshot(t, { narwalTranscript: { mode: 'summary', followVersion: 1 } })
	assert.deepEqual(whole.snapshot.narwalFollow, { version: 1, epoch: followEpoch(whole.bridge, HEADER), compact: false })
	assert.equal(whole.snapshot.records.length, 3)
	assert.equal(Object.hasOwn(whole.snapshot, 'resumedFrom'), false)

	/* epoch 必须来自**当前**桥实例：同一个实例的直连与中继才会算出同一个值。 */
	const resumed = await openSnapshot(t, bridge => ({
		narwalTranscript: { mode: 'summary', followVersion: 1, sinceSeq: 1, sinceEpoch: followEpoch(bridge, HEADER) },
	}))
	assert.equal(resumed.snapshot.resumedFrom, 1)
	assert.deepEqual(resumed.snapshot.records.map(entry => entry.event.seq), [2])
	assert.equal(resumed.snapshot.cursor, 2)

	const reset = await openSnapshot(t, {
		narwalTranscript: { mode: 'summary', followVersion: 1, sinceSeq: 1, sinceEpoch: 'stale' },
	})
	assert.equal(reset.snapshot.reset, true)
	assert.equal(Object.hasOwn(reset.snapshot, 'resumedFrom'), false)
	assert.deepEqual(reset.snapshot.records.map(entry => entry.event.seq), [0, 1, 2])
	assert.equal(reset.snapshot.narwalFollow.version, 1)
	assert.equal(reset.device.streams.size, 1, 'the same subscription keeps following, no second request')
	assert.equal(reset.calls.length, 1)
})

test('an old phone without followVersion keeps the exact legacy frames', async t => {
	const { bridge, device, sent, feed } = fresh(t)
	send(bridge, device, { narwalTranscript: { mode: 'live', resumeTurn: 0 } })
	await settle()
	const at = feeder(feed)
	at.start()
	at.delta(0, 'a')
	at.delta(0, 'b')
	feed.finish()
	await settle()
	const snapshot = sent.find(item => item.item?.type === 'snapshot').item
	assert.equal(Object.hasOwn(snapshot, 'narwalFollow'), false)
	/* 没有 compact 就没有合帧：逐帧下发，正文一字不改。 */
	assert.deepEqual(sent.filter(isDelta).map(item => item.item.frame.chunk.text), ['a', 'b'])
	assert.ok(sent.some(item => item.done === true))
})

test('the first delta goes out at once, then a fixed non-sliding 40 ms window', async t => {
	const first = await openLive(t)
	first.at.start()
	first.at.blockStart(0)
	await settle()
	first.at.delta(0, 'a')
	await settle()
	assert.deepEqual(first.texts(), ['a'], 'the first non-empty delta goes out at once')
	/* 后续从第一片起算固定 40 ms：39 ms 不发，第 40 ms 一次发完。 */
	first.at.delta(0, 'b')
	const lastOrdinal = first.at.delta(0, 'c')
	await settle()
	assert.deepEqual(first.texts(), ['a'], 'nothing is flushed before 40 ms')
	t.mock.timers.tick(39)
	assert.deepEqual(first.texts(), ['a'])
	t.mock.timers.tick(1)
	assert.deepEqual(first.texts(), ['a', 'bc'])
	/* 外层索引/版本取最后一个原帧，客户端不得把结果当稠密索引。 */
	assert.equal(first.deltas()[1].item.frame.index, lastOrdinal)
	assert.equal(first.deltas()[1].item.frame.chunk.index, 0)

	/* 新帧不断到来也不会把窗口往后推。 */
	const sliding = await openLive(t)
	sliding.at.start()
	sliding.at.blockStart(0)
	sliding.at.delta(0, 'a')
	await settle()
	for (const [elapsed, text] of [[10, 'b'], [10, 'c'], [10, 'd']]) {
		sliding.at.delta(0, text)
		await settle()
		t.mock.timers.tick(elapsed)
		assert.deepEqual(sliding.texts(), ['a'], `still buffering after ${elapsed} ms`)
	}
	t.mock.timers.tick(10)
	assert.deepEqual(sliding.texts(), ['a', 'bcd'], 'a fixed window from the first buffered fragment, not 40 ms after the last one')
})

test('an empty delta never overtakes the buffered frame of the same key', async t => {
	const { at, deltas, sent } = await openLive(t)
	at.start()
	at.blockStart(0)
	at.delta(0, 'a')
	await settle()
	at.delta(0, 'b')
	at.delta(0, '')
	await settle()
	/* 空 delta 必须排在已缓冲的 'b' 之后，外层 index 只能单调向前。 */
	assert.deepEqual(deltas().map(item => item.item.frame.chunk.text), ['a', 'b', ''])
	const ordinals = deltas().map(item => item.item.frame.index)
	assert.deepEqual(ordinals, [...ordinals].sort((left, right) => left - right), 'outer indexes never go backwards')
	assert.equal(sent.filter(isDelta).length, 3)
})

test('a key change, a non-delta frame, a durable event, and the 8 KiB ceiling each flush first', async t => {
	/* 换键先 flush 旧缓冲；新块的首个 delta 随后仍按「立即发」单独下发。 */
	for (const [label, interleave, expected] of [
		['a new block index', at => at.delta(1, 'z'), ['a', 'b', 'z']],
		['a switched delta type', at => at.reasoning(0, 'z'), ['a', 'b']],
		['a non-delta chunk', at => at.raw({ type: 'usage', usage: { in: 3 } }), ['a', 'b']],
		['a filtered host frame', at => at.blockStart(5, 'tool-call'), ['a', 'b']],
		['a durable event', (at, feed) => feed.push(event(3, 'turn/end', { turn: 0, reason: { kind: 'completed' } })), ['a', 'b']],
	]) {
		const fixture = await openLive(t, true)
		assert.deepEqual(fixture.texts(), ['a'], `${label}: buffered, not sent yet`)
		interleave(fixture.at, fixture.feed)
		await settle()
		assert.deepEqual(fixture.texts(), expected, `${label}: must flush the buffered tail before the next item`)
	}

	const ceiling = await openLive(t, true)
	for (let index = 0; index < 5; index += 1) ceiling.at.delta(0, 'x'.repeat(2000))
	await settle()
	/* 8 KiB 之前必须已经刷出至少一次：不会无界缓冲，单帧也不越顶。 */
	assert.ok(ceiling.deltas().length >= 2, 'the ceiling flushes mid-run instead of buffering without bound')
	assert.ok(ceiling.deltas().every(item => Buffer.byteLength(item.item.frame.chunk.text) <= 8 * 1024))
	/* 最后一帧可能还在 40 ms 窗口里：tick 过窗口后再看总长。 */
	t.mock.timers.tick(40)
	await settle()
	assert.equal(ceiling.texts().join('').length, 2 + 5 * 2000, 'no text is lost or duplicated')
})

test('block-end omits text only when the sent deltas provably equal the block body', async t => {
	const { at, blocks } = await openLive(t)
	at.start()
	at.blockStart(0)
	at.delta(0, LONG)
	at.blockEnd(0, LONG)
	/* 更正文本、短到加标记反而更大的块：都必须发完整正文。 */
	at.blockStart(1)
	at.delta(1, 'a corrected body')
	at.blockEnd(1, 'a corrected body that is definitely long enough to matter')
	at.blockStart(2)
	at.delta(2, 'a')
	at.blockEnd(2, 'a')
	await settle()

	const [provable, corrected, tiny] = blocks()
	assert.equal(Object.hasOwn(provable.block, 'text'), false, 'the duplicate body is dropped')
	assert.equal(provable.textFromDeltas, true)
	assert.equal(provable.textLength, LONG.length)
	assert.equal(provable.block.type, 'text', 'the boundary and every other field are still there')
	assert.equal(corrected.block.text, 'a corrected body that is definitely long enough to matter')
	assert.equal(corrected.textFromDeltas, undefined)
	assert.equal(tiny.block.text, 'a')
	assert.equal(tiny.textFromDeltas, undefined)
})

test('block-end keeps the full text when the attempt cannot prove the body', async t => {
	for (const [label, script, skipFirst] of [
		['a raw chunk gap', at => {
			at.start()
			at.blockStart(0)
			at.delta(0, LONG)
			at.skip()
			at.blockEnd(0, LONG)
		}],
		['a block-start type conflict', at => {
			at.start()
			at.blockStart(0, 'text')
			at.reasoning(0, LONG)
			at.blockEnd(0, LONG, 'text')
		}],
		['deltas before any block-start', at => {
			at.start()
			at.reasoning(0, LONG)
			at.blockEnd(0, LONG, 'text')
		}],
		['a re-closed block', at => {
			at.start()
			at.blockStart(0)
			at.delta(0, LONG)
			at.blockEnd(0, LONG)
			at.blockEnd(0, LONG)
		}, true],
	]) {
		const { at, blocks } = await openLive(t)
		script(at)
		await settle()
		assert.ok(blocks().length >= 1, label)
		/* 重闭块的第一帧可以省，第二帧必须带完整正文。 */
		for (const block of skipFirst ? blocks().slice(1) : blocks()) {
			assert.equal(block.block.text, LONG, `${label}: the full block text must be delivered`)
			assert.equal(block.textFromDeltas, undefined, `${label}: no omission claim`)
		}
	}
})

test('a message is compacted only when the durable seq and body both match', async t => {
	const matching = await openLive(t)
	replayAttempt(matching.at)
	matching.feed.push(durableMessage())
	matching.at.end()
	await settle()
	const messages = matching.sent.filter(isMessage)
	assert.equal(messages.length, 1)
	const data = messages[0].item.event.data
	assert.deepEqual(data.message.content.map(part => part.type), ['reasoning', 'text'])
	assert.ok(data.message.content.every(part => !Object.hasOwn(part, 'text')), 'the body lives only in the deltas')
	assert.deepEqual(data.narwalStreamBody, { attemptId: 'a1', blocks: [{ index: 0, textLength: 5 }, { index: 1, textLength: 11 }] })
	/* 元数据照带：seq/time/surfaceOp、turn/step、id/source、usage。 */
	assert.equal(messages[0].item.event.seq, 9)
	assert.equal(data.turn, 0)
	assert.equal(data.message.id, 'm-final')
	assert.deepEqual(data.usage, { input: 1, output: 2 })
	/* 紧凑消息必须在 end 之前，且 end 仍带原 outcome。 */
	const indexMessage = matching.sent.findIndex(isMessage)
	const indexEnd = matching.sent.findIndex(item => item.item?.frame?.type === 'end')
	assert.ok(indexMessage < indexEnd, 'the compact message is sent before end')
	assert.deepEqual(matching.sent[indexEnd].item.frame.outcome, { kind: 'committed', eventType: 'assistant/message', seq: 9 })

	/* 每一种失配都必须在正文被省略之前被识破，并原样发完整消息。 */
	const mismatch = async (label, mutate, close) => {
		const { feed, at, sent } = await openLive(t)
		replayAttempt(at)
		const message = durableMessage()
		mutate(message)
		feed.push(message)
		if (close === 'wrong-seq') at.end('a1', { kind: 'committed', eventType: 'assistant/message', seq: 8 })
		else if (close === 'abandoned') at.end('a1', { kind: 'abandoned' })
		else at.end()
		await settle()
		const record = sent.find(isMessage)
		assert.ok(record, `${label}: the durable record is still delivered`)
		assertFullBody(record, label)
	}
	for (const [label, mutate, close] of [
		['a corrected text', m => { m.event.data.message.content[1].text = 'corrected' }, 'commit'],
		['an extra content part', m => { m.event.data.message.content.push({ type: 'text', text: 'more' }) }, 'commit'],
		['an interrupted message', m => { m.event.data.interrupted = true }, 'commit'],
		['an ignorable message', m => { m.event.ignorable = true }, 'commit'],
		['a content order that differs from the blocks', m => {
			m.event.data.message.content = [{ type: 'text', text: 'answer body' }, { type: 'reasoning', text: 'think' }]
		}, 'commit'],
		['a non-append surface op', m => { m.event.surfaceOp = { startSeq: 1, endSeq: 2 } }, 'commit'],
		/* 中间态消息：投影会为它加 processOnly，正文同样不得省略。 */
		['processOnly intermediate content', m => {
			m.event.data.message.content = [
				{ type: 'reasoning', text: 'think' },
				{ type: 'text', text: 'answer body' },
				{ type: 'tool-call', id: 'c', name: 'n', arguments: '{}' },
			]
		}, 'commit'],
		['a mismatched end seq', () => {}, 'wrong-seq'],
		['an abandoned end', () => {}, 'abandoned'],
	]) await mismatch(label, mutate, close)

	/* 等不到匹配项：40 ms 后原样补发；其它项先到也立刻补发。 */
	const waiting = await openLive(t)
	replayAttempt(waiting.at)
	waiting.feed.push(durableMessage())
	await settle()
	assert.equal(waiting.sent.some(isMessage), false, 'held for the matching end')
	t.mock.timers.tick(40)
	const timedOut = waiting.sent.find(isMessage)
	assert.ok(timedOut)
	assertFullBody(timedOut, 'a timed-out candidate')
	assert.equal(timedOut.item.event.data.message.content[1].text, 'answer body')

	const interrupted = await openLive(t)
	replayAttempt(interrupted.at)
	interrupted.feed.push(durableMessage())
	await settle()
	interrupted.feed.push(event(10, 'turn/end', { turn: 0, reason: { kind: 'completed' } }))
	await settle()
	const flushed = interrupted.sent.filter(isMessage)
	assert.equal(flushed.length, 1)
	assertFullBody(flushed[0], 'a flushed candidate')
	assert.equal(flushed[0].item.event.data.message.content[1].text, 'answer body')
})

for (const [label, tearDown, expected] of [
	['unsubscribe', async ({ bridge, device }) => {
		handleDeviceFrame(bridge, device, JSON.stringify({ unsubscribe: true, id: 's1' }))
		await settle()
	}, { texts: ['a'], tail: 'done' }],
	['deactivation', async ({ bridge, device }) => {
		/* 复刻 impl.js `setDeviceActive`：删流 + disposeStream，**不碰** compactor。
		 * 取消定时器必须由 runStream 自己的收尾负责，不能靠调用方配合。 */
		for (const [id, task] of device.streams) {
			device.streams.delete(id)
			bridge.disposeStream(device, id, task)
		}
		await settle()
	}, { texts: ['a'], tail: 'silent' }],
	['a disconnect', async ({ bridge, device }) => {
		device.disposed = true
		bridge.devices.delete(device.sessionId)
		await settle()
	}, { texts: ['a'], tail: 'silent' }],
	['a normal end', ({ feed }) => feed.finish(), { texts: ['a', 'b'], tail: 'done' }],
	['a stream error', ({ feed }) => feed.fail(new Error('boom')), { texts: ['a', 'b'], tail: 'error' }],
]) {
	test(`${label} cancels pending timers and never emits after settling`, async t => {
		const fixture = await openLive(t, true)
		const before = fixture.sent.length
		await tearDown(fixture)
		await settle()
		assert.deepEqual(fixture.texts(), expected.texts, 'the buffered tail is flushed only on a normal finish')
		const tail = fixture.sent.slice(before)
		if (expected.tail === 'done') {
			/* 正常结束的 flush 也是一帧，只有它和 done 能出现在尾巴里。 */
			assert.ok(tail.every(item => (item.done === true && item.id === 's1')
				|| item.item?.frame?.chunk?.type === 'text-delta'), 'only the flushed tail and done may follow')
			assert.equal(tail.at(-1).done, true)
		} else if (expected.tail === 'error') {
			assert.equal(fixture.sent.find(item => item.ok === false)?.error.message, 'boom')
		} else {
			assert.equal(fixture.sent.length, before, 'nothing may be sent after the subscription is gone')
		}
		const settled = fixture.sent.length
		t.mock.timers.tick(1000)
		await settle()
		assert.equal(fixture.sent.length, settled, 'no timer may fire afterwards')
	})
}

test('a summary subscription ignores streamCompact and never follows assistant-stream', async t => {
	const { bridge, device, sent } = fresh(t)
	send(bridge, device, live(bridge, { mode: 'summary', streamCompact: true }))
	await settle()
	const snapshot = sent.find(item => item.item?.type === 'snapshot').item
	assert.equal(snapshot.narwalFollow.compact, false, 'the capability flag follows the actual mode')
	assert.equal(sent.some(item => item.item?.type === 'assistant-stream'), false)
})

test('resume and compaction compose: a trimmed snapshot then coalesced live deltas', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const { bridge, device, sent, feed } = fresh(t)
	const epoch = followEpoch(bridge, HEADER)
	send(bridge, device, {
		narwalTranscript: { mode: 'live', followVersion: 1, sinceSeq: 1, sinceEpoch: epoch, streamCompact: true, resumeTurn: 0 },
	})
	await settle()
	const snapshot = sent.find(item => item.item?.type === 'snapshot').item
	assert.equal(snapshot.resumedFrom, 1)
	assert.deepEqual(snapshot.records.map(entry => entry.event.seq), [2])
	assert.deepEqual(snapshot.narwalFollow, { version: 1, epoch, compact: true })
	const at = feeder(feed)
	at.start()
	at.blockStart(0)
	at.delta(0, 'x')
	at.delta(0, 'y')
	await settle()
	const texts = () => sent.filter(item => item.item?.frame?.chunk?.type === 'text-delta').map(item => item.item.frame.chunk.text)
	assert.deepEqual(texts(), ['x'])
	t.mock.timers.tick(40)
	assert.deepEqual(texts(), ['x', 'y'])
})
