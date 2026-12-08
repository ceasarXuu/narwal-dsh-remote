// Issue #11 Phase 2 D2 #5：summary 序号区间合并。
//
// 覆盖双向协商、固定 40 ms 窗口、256 条切分、不同回合 toolTail、终态/可见事件前
// flush、取消/换代清计时器、全 gap 页与跨页问答保留。
import assert from 'node:assert/strict'
import test from 'node:test'

import { handleDeviceFrame } from '../bridge-rpc.js'
import {
	createSummaryGapMerger, GAP_WINDOW_MS, isGapRecord, MAX_GAP_SEQS, mergeGapRecords, toolTailOf,
} from '../session-summary-gap.js'
import { followEpoch, projectTranscriptPage, transcriptFollower } from '../session-transcript.js'
import { event, fresh, send, settle } from './helpers/bridge-rpc-follow-fixtures.mjs'
import { pageRpc, requestPage } from './helpers/session-page-rpc.mjs'

const HEADER = { id: 'session-1', createdAt: 1_700_000_000_000 }
const INSTANCE = { name: 'bridge-a' }

const shell = seq => ({ type: 'event', event: { seq } })
const hiddenTool = (seq, turn, type = 'tool/call') => ({
	type: 'event', processHidden: true,
	event: { type, seq, time: 1 + seq, data: { turn, step: 0, callId: `c${seq}` } },
})
const question = (seq, turn, type = 'tool/call') => ({
	type: 'event', processHidden: true,
	event: { type, seq, time: 1 + seq, data: { turn, step: 0, name: 'ask_user_question', arguments: '{}' } },
})
const user = seq => ({
	type: 'event',
	event: { type: 'user/message', seq, time: 1 + seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
})
const assistant = seq => ({
	type: 'event',
	event: { type: 'assistant/message', seq, time: 1 + seq, data: {
		turn: 0, step: 0, message: { id: 'm', content: [{ type: 'text', text: 'answer' }] },
	} },
})
const turnEnd = (seq, turn) => ({
	type: 'event', processTurn: turn,
	event: { type: 'turn/end', seq, time: 1 + seq, data: { turn, reason: { kind: 'completed' } } },
})
const usage = seq => ({
	type: 'event',
	event: { type: 'assistant/attempt', seq, time: 1 + seq, data: { turn: 0, step: 0, usage: { inputTokens: 1 } } },
})
const replaceResult = (seq, turn = 0) => ({
	type: 'event',
	event: { type: 'tool/result', seq, time: 1 + seq, surfaceOp: 'replace', data: { turn, step: 0, callId: `c${seq}` } },
})
const ignorableResult = (seq, turn = 0) => ({
	type: 'event',
	event: {
		type: 'tool/result', seq, time: 1 + seq, ignorable: true, surfaceOp: 'append',
		data: {
			turn, step: 0, callId: `c${seq}`,
			message: { source: { callId: `c${seq}` }, content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'a', selected: ['one'] }] }) }] },
		},
	},
})

function recordsOf(entries) {
	return entries.map(entry => ({ type: 'event', event: { type: entry.type, seq: entry.seq, time: entry.seq, data: entry.data } }))
}

function snapshotOf(records, { cursor = records.at(-1)?.event.seq ?? -1, header = HEADER } = {}) {
	return { type: 'snapshot', header, cursor, records, hasMore: false, projections: { asOfSeq: cursor, values: { title: 'T', inbox: {} } } }
}

function follow(selection, item, options = {}) {
	return transcriptFollower(selection, { instance: INSTANCE, ...options })(item)
}

/* ---------------- 纯合并 ---------------- */

test('only seq shells and payload-free hidden tools are gap-eligible', () => {
	assert.equal(isGapRecord(shell(0)), true)
	assert.equal(isGapRecord(hiddenTool(1, 0)), true)
	assert.equal(isGapRecord(question(2, 0)), false)
	assert.equal(isGapRecord(question(3, 0, 'tool/result')), false)
	assert.equal(isGapRecord(user(4)), false)
	assert.equal(isGapRecord(assistant(5)), false)
	assert.equal(isGapRecord(usage(6)), false)
	assert.equal(isGapRecord(turnEnd(7, 0)), false)
	assert.deepEqual(toolTailOf(hiddenTool(8, 2)), { turn: 2, seq: 8 })
	assert.equal(toolTailOf(shell(9)), undefined)
	assert.equal(toolTailOf(ignorableResult(10, 2)), undefined)
	assert.equal(toolTailOf(replaceResult(11, 2)), undefined)
})

test('batch merge collapses contiguous runs and keeps every visible record', () => {
	const merged = mergeGapRecords([
		shell(0), hiddenTool(1, 0), shell(2), user(3), shell(4), usage(5), assistant(6), turnEnd(7, 0),
	])
	assert.deepEqual(merged, [
		{ type: 'gap', fromSeq: 0, toSeq: 2, toolTail: { turn: 0, seq: 1 } },
		user(3),
		{ type: 'gap', fromSeq: 4, toSeq: 4 },
		usage(5), assistant(6), turnEnd(7, 0),
	])
	/* 非连续序号必须断开，不能把未覆盖的序号算进区间。 */
	assert.deepEqual(mergeGapRecords([shell(0), shell(2)]),
		[{ type: 'gap', fromSeq: 0, toSeq: 0 }, { type: 'gap', fromSeq: 2, toSeq: 2 }])
})

test('each gap covers at most 256 consecutive sequences', () => {
	const merged = mergeGapRecords(Array.from({ length: 257 }, (_, seq) => shell(seq)))
	assert.equal(merged.length, 2)
	assert.deepEqual(merged[0], { type: 'gap', fromSeq: 0, toSeq: MAX_GAP_SEQS - 1 })
	assert.deepEqual(merged[1], { type: 'gap', fromSeq: MAX_GAP_SEQS, toSeq: MAX_GAP_SEQS })
	assert.equal(MAX_GAP_SEQS, 256)
})

test('toolTail is segmented by turn so fork eligibility never mixes turns', () => {
	const merged = mergeGapRecords([hiddenTool(0, 0), shell(1), hiddenTool(2, 1), hiddenTool(3, 1)])
	assert.deepEqual(merged, [
		{ type: 'gap', fromSeq: 0, toSeq: 1, toolTail: { turn: 0, seq: 0 } },
		{ type: 'gap', fromSeq: 2, toSeq: 3, toolTail: { turn: 1, seq: 3 } },
	])
	/* 壳子没有回合，不能误触发分段。 */
	assert.deepEqual(mergeGapRecords([shell(0), hiddenTool(1, 0), shell(2)]),
		[{ type: 'gap', fromSeq: 0, toSeq: 2, toolTail: { turn: 0, seq: 1 } }])
})

test('surfaceOp replace tool results never produce a toolTail', () => {
	/* 桌面契约：只有 append（或未声明 surfaceOp）的工具事件参与 footer/fork。 */
	assert.deepEqual(toolTailOf({ type: 'event', event: { type: 'tool/result', seq: 9, surfaceOp: 'append', data: { turn: 1 } } }),
		{ turn: 1, seq: 9 })
	assert.deepEqual(toolTailOf({ type: 'event', event: { type: 'tool/result', seq: 10, data: { turn: 1 } } }),
		{ turn: 1, seq: 10 })
	assert.equal(toolTailOf(replaceResult(11)), undefined)
	assert.equal(toolTailOf({ type: 'event', event: { type: 'tool/call', seq: 12, surfaceOp: 'replace', data: { turn: 1 } } }), undefined)

	const page = {
		records: [
			{ type: 'event', event: { type: 'turn/start', seq: 0, time: 1, data: { turn: 0 } } },
			assistant(1),
			replaceResult(2),
			turnEnd(3, 0),
		],
		hasMore: false,
	}
	const plain = projectTranscriptPage(page, { mode: 'summary' })
	const folded = projectTranscriptPage(page, { mode: 'summary', gapVersion: 1 })
	const gap = folded.records.find(record => record.type === 'gap' && record.fromSeq <= 2 && record.toSeq >= 2)
	assert.ok(gap, 'the replace result is folded')
	assert.equal(gap.toolTail, undefined, 'replace results are invisible to the footer')
	assert.equal(plain.records.some(toolTailOf), false, 'without gaps they carry no tail either')
})

test('an ignorable append tool result never becomes toolTail', () => {
	const page = {
		records: [
			{ type: 'event', event: { type: 'turn/start', seq: 0, time: 1, data: { turn: 0 } } },
			assistant(1),
			ignorableResult(2),
			turnEnd(3, 0),
		],
		hasMore: false,
	}
	const plain = projectTranscriptPage(page, { mode: 'summary' })
	const folded = projectTranscriptPage(page, { mode: 'summary', gapVersion: 1 })
	const gap = folded.records.find(record => record.type === 'gap' && record.fromSeq <= 2 && record.toSeq >= 2)
	assert.ok(gap, 'the ignorable result is still folded')
	assert.equal(gap.toolTail, undefined, 'ignorable records are invisible to the footer')
	assert.equal(JSON.stringify(folded.records).includes('answers'), false)
	assert.equal(plain.records.some(toolTailOf), false)

	/* 合法的 append 隐藏工具结果仍按回合分段生成 toolTail（桌面契约输出）。 */
	const append = (seq, turn) => ({
		type: 'event', processHidden: true,
		event: { type: 'tool/result', seq, time: 1 + seq, data: { turn } },
	})
	assert.deepEqual(mergeGapRecords([append(30, 0), append(31, 1)]), [
		{ type: 'gap', fromSeq: 30, toSeq: 30, toolTail: { turn: 0, seq: 30 } },
		{ type: 'gap', fromSeq: 31, toSeq: 31, toolTail: { turn: 1, seq: 31 } },
	])
})

/* ---------------- 快照 / 分页协商 ---------------- */

test('a summary follow echoes gapVersion and merges the proven suffix only', () => {
	const records = recordsOf([
		{ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [] } },
		{ seq: 1, type: 'turn/start', data: { turn: 0 } },
		{ seq: 2, type: 'provider/noop', data: {} },
		{ seq: 3, type: 'provider/noop', data: {} },
	])
	const full = follow({ mode: 'summary', followVersion: 1, gapVersion: 1 }, snapshotOf(records))
	assert.deepEqual(full.narwalFollow, { version: 1, epoch: followEpoch(INSTANCE, HEADER), compact: false, gapVersion: 1 })
	assert.equal(full.records[0].event.type, 'user/message')
	assert.equal(full.records[1].event.type, 'turn/start')
	assert.deepEqual(full.records[2], { type: 'gap', fromSeq: 2, toSeq: 3 })

	/* 先按原始序号证明并裁剪，再合并：区间必须从 sinceSeq + 1 开始。 */
	const resumed = follow({ mode: 'summary', followVersion: 1, gapVersion: 1, sinceSeq: 1, sinceEpoch: followEpoch(INSTANCE, HEADER) }, snapshotOf(records))
	assert.equal(resumed.resumedFrom, 1)
	assert.deepEqual(resumed.records, [{ type: 'gap', fromSeq: 2, toSeq: 3 }])

	const reset = follow({ mode: 'summary', followVersion: 1, gapVersion: 1, sinceSeq: 2, sinceEpoch: 'stale' }, snapshotOf(records))
	assert.equal(reset.reset, true)
	assert.deepEqual(reset.records.slice(-1), [{ type: 'gap', fromSeq: 2, toSeq: 3 }])
})

test('gap capability stays absent unless the request asks for it', () => {
	const records = recordsOf([{ seq: 0, type: 'provider/noop', data: {} }, { seq: 1, type: 'provider/noop', data: {} }])
	const plain = follow({ mode: 'summary', followVersion: 1 }, snapshotOf(records))
	assert.equal(Object.hasOwn(plain.narwalFollow, 'gapVersion'), false)
	assert.deepEqual(plain.records, [shell(0), shell(1)])
	/* 没有 followVersion 就没有 narwalFollow 可回显，也不合并。 */
	const legacy = follow({ mode: 'summary', gapVersion: 1 }, snapshotOf(records))
	assert.equal(Object.hasOwn(legacy, 'narwalFollow'), false)
	assert.deepEqual(legacy.records, [shell(0), shell(1)])
})

test('a snapshot without an echoed gapVersion never folds records into gaps', () => {
	const records = recordsOf([
		{ seq: 0, type: 'provider/noop', data: {} },
		{ seq: 1, type: 'provider/noop', data: {} },
	])
	/* 缺 createdAt 无法建立 epoch，followSnapshot 不会回显 gapVersion。 */
	const item = snapshotOf(records, { header: { id: 'session-1' } })
	const full = follow({ mode: 'summary', followVersion: 1, gapVersion: 1 }, item)
	assert.equal(Object.hasOwn(full.narwalFollow ?? {}, 'gapVersion'), false)
	assert.deepEqual(full.records, [shell(0), shell(1)])

	/* 带续传请求时同样只能 reset，不能折叠。 */
	const asked = follow({ mode: 'summary', followVersion: 1, gapVersion: 1, sinceSeq: 0, sinceEpoch: 'stale' }, item)
	assert.equal(asked.reset, true)
	assert.deepEqual(asked.records, [shell(0), shell(1)])
})

test('a summary page echoes gapVersion and can be entirely gap', () => {
	const page = {
		records: recordsOf([
			{ seq: 0, type: 'provider/noop', data: {} },
			{ seq: 1, type: 'provider/noop', data: {} },
		]),
		hasMore: true,
	}
	const merged = projectTranscriptPage(page, { mode: 'summary', gapVersion: 1 })
	assert.equal(merged.gapVersion, 1)
	assert.equal(merged.hasMore, true)
	assert.deepEqual(merged.records, [{ type: 'gap', fromSeq: 0, toSeq: 1 }])
	const plain = projectTranscriptPage(page, { mode: 'summary' })
	assert.equal(Object.hasOwn(plain, 'gapVersion'), false)
	assert.equal(plain.records.length, 2)
	/* process 分页不参与 summary 区间。 */
	assert.equal(Object.hasOwn(projectTranscriptPage(page, { mode: 'process', turn: 0, gapVersion: 1 }), 'gapVersion'), false)
})

test('two real page RPCs reconstruct a cross-page question and answer', async () => {
	/* 移动端先取新页（beforeSeq=6）再取旧页（3）；答案在结果页，提问在更旧的页。 */
	const answerPage = {
		beforeSeq: 6,
		records: recordsOf([
			{ seq: 3, type: 'provider/noop', data: {} },
			{ seq: 4, type: 'tool/result', data: {
				turn: 0, step: 0, callId: 'q1',
				message: { source: { callId: 'q1' }, content: [{ type: 'text', text: JSON.stringify({ answers: [
					{ id: 'a', selected: ['one'], custom: 'note' },
				] }) }] },
			} },
			{ seq: 5, type: 'provider/noop', data: {} },
		]),
		hasMore: true,
	}
	const callPage = {
		beforeSeq: 3,
		records: recordsOf([
			{ seq: 0, type: 'provider/noop', data: {} },
			{ seq: 1, type: 'tool/call', data: {
				turn: 0, step: 0, callId: 'q1', name: 'ask_user_question',
				arguments: JSON.stringify({ questions: [{ id: 'a', question: 'Pick one', header: 'Choice' }] }),
			} },
			{ seq: 2, type: 'provider/noop', data: {} },
		]),
		hasMore: true,
	}
	const fixture = pageRpc([answerPage, callPage])
	const newer = await requestPage(fixture, 'i1', 6)
	const older = await requestPage(fixture, 'i2', 3)
	/* 新页的待确认结果先触发一次向前翻页，之后才是移动端显式的旧页请求。 */
	assert.deepEqual(fixture.invoked.map(call => call.args.request.beforeSeq), [6, 3, 3])
	/* 私有信封不得进入宿主参数。 */
	for (const call of fixture.invoked) assert.equal(JSON.stringify(call.args).includes('narwalTranscript'), false)

	assert.equal(newer.gapVersion, 1)
	assert.equal(older.gapVersion, 1)
	const answer = newer.records.find(record => record.event?.type === 'tool/result' && record.event.data?.callId === 'q1')
	assert.ok(answer, 'the answer result survives on the newer page')
	assert.ok(!newer.records.some(record => record.type === 'gap' && record.fromSeq <= 4 && record.toSeq >= 4),
		'the answer sequence must not be covered by a gap')
	const call = older.records.find(record => record.event?.type === 'tool/call' && record.event.data?.callId === 'q1')
	assert.ok(call, 'the question call survives on the older page')
	const questions = JSON.parse(call.event.data.arguments).questions
	const answers = JSON.parse(answer.event.data.message.content[0].text).answers
	assert.deepEqual(answers, [{ id: 'a', selected: ['one'], custom: 'note' }])
	assert.deepEqual(questions.map(question => question.id), answers.map(reply => reply.id))
})

test('a non-question tool result with an answers-shaped payload is folded into the gap', () => {
	/* 同页 tool/call 明确属于普通工具：结果形状再像答案也不得保留。 */
	const page = {
		records: recordsOf([
			{ seq: 0, type: 'tool/call', data: {
				turn: 0, step: 0, callId: 'tool-1', name: 'web_search', arguments: '{"query":"x"}',
			} },
			{ seq: 1, type: 'tool/result', data: {
				turn: 0, step: 0, callId: 'tool-1',
				message: { source: { callId: 'tool-1' }, content: [{ type: 'text', text: JSON.stringify({
					answers: [{ id: 'a', selected: ['one'] }],
				}) }] },
			} },
			{ seq: 2, type: 'provider/noop', data: {} },
		]),
		hasMore: false,
	}
	const plain = projectTranscriptPage(page, { mode: 'summary' })
	const folded = projectTranscriptPage(page, { mode: 'summary', gapVersion: 1 })
	assert.equal(JSON.stringify(plain.records).includes('answers'), false,
		'a non-question call id must never be promoted by payload shape')
	assert.deepEqual(folded.records, [
		{ type: 'gap', fromSeq: 0, toSeq: 2, toolTail: { turn: 0, seq: 1 } },
	])
	assert.equal(JSON.stringify(folded.records).includes('answers'), false)
})

test('a cross-page non-question result with an answers-shaped payload is folded into the gap', async () => {
	/* 普通工具的 tool/call 在旧页（beforeSeq=3），同形 answers 结果在新页（beforeSeq=6）。 */
	const answerPage = {
		beforeSeq: 6,
		records: recordsOf([
			{ seq: 3, type: 'provider/noop', data: {} },
			{ seq: 4, type: 'tool/result', data: {
				turn: 0, step: 0, callId: 'tool-1',
				message: { source: { callId: 'tool-1' }, content: [{ type: 'text', text: JSON.stringify({
					answers: [{ id: 'a', selected: ['one'] }],
				}) }] },
			} },
			{ seq: 5, type: 'provider/noop', data: {} },
		]),
		hasMore: true,
	}
	const callPage = {
		beforeSeq: 3,
		records: recordsOf([
			{ seq: 0, type: 'provider/noop', data: {} },
			{ seq: 1, type: 'tool/call', data: {
				turn: 0, step: 0, callId: 'tool-1', name: 'web_search', arguments: '{"query":"x"}',
			} },
			{ seq: 2, type: 'provider/noop', data: {} },
		]),
		hasMore: true,
	}
	const fixture = pageRpc([answerPage, callPage])
	const newer = await requestPage(fixture, 'i1', 6)
	/* 新页发现待确认形状答案，先向前翻一页拿到真实工具名 web_search。 */
	assert.deepEqual(fixture.invoked.map(call => call.args.request.beforeSeq), [6, 3])
	const gap = newer.records.find(record => record.type === 'gap' && record.fromSeq <= 4 && record.toSeq >= 4)
	assert.ok(gap, 'the unowned answers-shaped result must be folded into the gap')
	assert.equal(JSON.stringify(newer.records).includes('"answers"'), false, 'no fake answer text may survive')
	assert.equal(newer.records.some(record => record.event?.type === 'tool/result'), false)
})

/* ---------------- 实时窗口与边界 ---------------- */

function mergerProbe() {
	const out = []
	const merger = createSummaryGapMerger({ emit: item => out.push(item) })
	return { out, merger }
}

test('the 40 ms window is fixed: later events never extend it', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const { out, merger } = mergerProbe()
	assert.equal(GAP_WINDOW_MS, 40)
	merger.accept(shell(0))
	t.mock.timers.tick(20)
	merger.accept(shell(1))
	t.mock.timers.tick(19)
	assert.equal(out.length, 0)
	t.mock.timers.tick(1)
	assert.deepEqual(out, [{ type: 'gap', fromSeq: 0, toSeq: 1 }])
	merger.finish()
	assert.equal(out.length, 1)
})

test('a visible event or control boundary flushes the gap first', () => {
	const { out, merger } = mergerProbe()
	merger.accept(shell(0))
	merger.accept(user(1))
	assert.deepEqual(out, [{ type: 'gap', fromSeq: 0, toSeq: 0 }, user(1)])
	merger.accept(hiddenTool(2, 0))
	merger.accept(turnEnd(3, 0))
	assert.deepEqual(out[2], { type: 'gap', fromSeq: 2, toSeq: 2, toolTail: { turn: 0, seq: 2 } })
	assert.deepEqual(out[3], turnEnd(3, 0))
})

test('256 records flush immediately, and different turns segment the toolTail', () => {
	const { out, merger } = mergerProbe()
	for (let seq = 0; seq < MAX_GAP_SEQS; seq += 1) merger.accept(shell(seq))
	assert.equal(out.length, 1)
	assert.deepEqual(out[0], { type: 'gap', fromSeq: 0, toSeq: MAX_GAP_SEQS - 1 })

	out.length = 0
	merger.accept(hiddenTool(300, 0))
	merger.accept(hiddenTool(301, 1))
	merger.finish()
	assert.deepEqual(out, [
		{ type: 'gap', fromSeq: 300, toSeq: 300, toolTail: { turn: 0, seq: 300 } },
		{ type: 'gap', fromSeq: 301, toSeq: 301, toolTail: { turn: 1, seq: 301 } },
	])
})

test('finish flushes, cancel drops the buffer and clears the timer', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const finished = mergerProbe()
	finished.merger.accept(shell(0))
	finished.merger.finish()
	assert.deepEqual(finished.out, [{ type: 'gap', fromSeq: 0, toSeq: 0 }])
	finished.merger.accept(shell(1))
	assert.equal(finished.out.length, 1, 'a finished merger accepts nothing more')

	const cancelled = mergerProbe()
	cancelled.merger.accept(shell(0))
	cancelled.merger.cancel()
	t.mock.timers.tick(1000)
	assert.deepEqual(cancelled.out, [])
})

/* ---------------- 桥接线：协商、实时帧与取消 ---------------- */

test('the bridge negotiates gapVersion and cancels the window on unsubscribe or a new generation', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const { bridge, device, sent, feed } = fresh(t)
	send(bridge, device, { narwalTranscript: { mode: 'summary', followVersion: 1, gapVersion: 1 } })
	await settle()
	const snapshot = sent.find(frame => frame.item?.type === 'snapshot')
	assert.equal(snapshot.item.narwalFollow.gapVersion, 1)

	feed.push(event(10, 'provider/noop', {}))
	feed.push(event(11, 'provider/noop', {}))
	await settle()
	assert.equal(sent.some(frame => frame.item?.type === 'gap'), false, 'the gap waits for the fixed window')
	t.mock.timers.tick(GAP_WINDOW_MS)
	const gap = sent.find(frame => frame.item?.type === 'gap')
	assert.deepEqual(gap.item, { type: 'gap', fromSeq: 10, toSeq: 11 })

	feed.push(event(12, 'provider/noop', {}))
	await settle()
	handleDeviceFrame(bridge, device, JSON.stringify({ unsubscribe: true, id: 's1' }))
	await settle()
	t.mock.timers.tick(GAP_WINDOW_MS * 10)
	assert.equal(sent.filter(frame => frame.item?.type === 'gap').length, 1, 'unsubscribe clears the timer')

	/* 换代：修订号变化后 loop 收尾，计时器不得再发出旧区间。 */
	const second = fresh(t)
	send(second.bridge, second.device, { narwalTranscript: { mode: 'summary', followVersion: 1, gapVersion: 1 } })
	await settle()
	second.feed.push(event(20, 'provider/noop', {}))
	await settle()
	second.device.activityRevision += 1
	second.feed.push(event(21, 'provider/noop', {}))
	await settle()
	t.mock.timers.tick(GAP_WINDOW_MS * 10)
	assert.equal(second.sent.some(frame => frame.item?.type === 'gap'), false)
})

test('without an echoed gapVersion the bridge never starts a realtime gap window', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const { bridge, device, sent, feed, source } = fresh(t)
	/* 缺 createdAt 的快照无法建立 epoch，首帧不会回显 gapVersion。 */
	source.snapshot = snapshotOf(recordsOf([
		{ seq: 0, type: 'provider/noop', data: {} },
		{ seq: 1, type: 'provider/noop', data: {} },
	]), { header: { id: 'session-1' } })
	send(bridge, device, { narwalTranscript: { mode: 'summary', followVersion: 1, gapVersion: 1 } })
	await settle()
	const snapshot = sent.find(frame => frame.item?.type === 'snapshot')
	assert.equal(Object.hasOwn(snapshot.item.narwalFollow ?? {}, 'gapVersion'), false)
	assert.equal(snapshot.item.records.some(record => record.type === 'gap'), false)

	feed.push(event(10, 'provider/noop', {}))
	feed.push(event(11, 'provider/noop', {}))
	await settle()
	t.mock.timers.tick(GAP_WINDOW_MS * 10)
	assert.equal(sent.some(frame => frame.item?.type === 'gap'), false, 'no echo means no realtime folding')
	assert.ok(sent.filter(frame => frame.item?.type === 'event').length >= 2)
})

test('a seq=0 start page folds an unowned answers-shaped result without paging back', async () => {
	const answer = { type: 'event', event: { type: 'tool/result', seq: 0, time: 1, data: {
		turn: 0, step: 0, callId: 'tool-1', message: { source: { callId: 'tool-1' }, content: [{ type: 'text', text: '{"answers":[{"id":"a","selected":["one"]}]}' }] },
	} } }
	const fixture = pageRpc([{ beforeSeq: 3, hasMore: true, records: [answer, shell(1)] }])
	const page = await requestPage(fixture, 'i1', 3)
	assert.deepEqual(fixture.invoked.map(call => call.args.request.beforeSeq), [3], 'a start page never pages back')
	assert.deepEqual(page.records, [{ type: 'gap', fromSeq: 0, toSeq: 1, toolTail: { turn: 0, seq: 0 } }])
	assert.equal(JSON.stringify(page.records).includes('answers'), false)
})
