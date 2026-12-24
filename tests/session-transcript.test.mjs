// Issue #11 阶段一 #1：`session/follow` 游标续传的桌面端契约。
//
// 覆盖（技术经理方案 §2、§4）：
// - 私有信封 `narwalTranscript` 不进 host 参数；
// - epoch 绑定桥实例与会话标识（`header.id`、`createdAt`）；
// - 空后缀、连续后缀、跨窗、缺号、重号、游标倒退、epoch 变更；
// - **先投影再截断**：截出的后缀与全量快照投影后的同段逐项相等；
// - 任意校验失败下发原全量并标 `reset: true`，同一订阅继续跟流；
// - 旧手机（不发 `followVersion`）输出形状与正文 100% 不变。
//
// 运行：node --test tests/
import assert from 'node:assert/strict'
import test from 'node:test'

import { createStreamCompactor } from '../session-stream-compact.js'
import { followEpoch, projectTranscriptPage, transcriptFollower, transcriptRequest } from '../session-transcript.js'

const LONG = 'a body long enough that omitting it really saves bytes on the wire'
const INSTANCE = { name: 'bridge-a' }
const HEADER = { id: 'session-1', createdAt: 1_700_000_000_000, cwd: '/w' }

function record(seq, type, data, extra = {}) {
	return { type: 'event', event: { type, seq, time: 1000 + seq, ...extra, data } }
}

/** 一段可被投影的会话：用户提问、回合开始、正文增量与完成消息。 */
function conversation() {
	return [
		record(0, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
		record(1, 'turn/start', { turn: 0 }),
		record(2, 'assistant/message', {
			turn: 0, step: 0, message: { id: 'm1', source: { provider: 'p', model: 'm' },
				content: [{ type: 'text', text: 'hello' }] },
		}),
		record(3, 'turn/end', { turn: 0, reason: { kind: 'completed' } }),
	]
}

function snapshot(records, { cursor = records.at(-1)?.event.seq ?? -1, header = HEADER } = {}) {
	return {
		type: 'snapshot', header, cursor, records,
		hasMore: false,
		projections: { asOfSeq: cursor, values: { title: 'T', inbox: {} } },
	}
}

function run(selection, item, options) {
	const follower = transcriptFollower(selection, options)
	return follower(item)
}

function seqs(records) {
	return records.map(entry => entry.event.seq)
}

test('the private transcript envelope never reaches the host request', () => {
	const hostArgs = { request: { address: { kind: 'session', sessionId: 's' }, activate: true } }
	const args = {
		...hostArgs,
		narwalTranscript: { mode: 'live', followVersion: 1, sinceSeq: 3, sinceEpoch: 'e', streamCompact: true },
	}
	const transcript = transcriptRequest(args, ['summary', 'live'])
	assert.deepEqual(transcript.hostArgs, hostArgs)
	assert.deepEqual(Object.keys(transcript.hostArgs).sort(), Object.keys(hostArgs).sort())
	assert.equal(JSON.stringify(transcript.hostArgs).includes('narwalTranscript'), false)
	assert.equal(JSON.stringify(transcript.hostArgs).includes('sinceSeq'), false)
	assert.equal(JSON.stringify(transcript.hostArgs).includes('streamCompact'), false)
	assert.equal(JSON.stringify(transcript.hostArgs).includes('gapVersion'), false)
	assert.equal(transcript.selection.followVersion, 1)
	/* 未知 mode 仍然不接受，行为与旧协议一致。 */
	assert.equal(transcriptRequest(args, ['process']), undefined)
	assert.equal(transcriptRequest({ narwalTranscript: { mode: 'bogus' } }, ['summary', 'live']), undefined)
})

test('the epoch binds the bridge instance and the snapshot session identity', () => {
	const epoch = followEpoch(INSTANCE, HEADER)
	assert.match(epoch, /^[0-9a-f]{24}$/, 'a stable opaque id')

	/* 同桥同会话稳定：直连与中继都会算出同一个值。 */
	assert.equal(followEpoch(INSTANCE, HEADER), epoch)
	assert.equal(followEpoch(INSTANCE, { ...HEADER }), epoch)
	/* 重启（新桥实例）变更。 */
	assert.notEqual(followEpoch({ name: 'bridge-b' }, HEADER), epoch)
	/* 换会话或会话被重建（createdAt 变）都变更。 */
	assert.notEqual(followEpoch(INSTANCE, { ...HEADER, id: 'session-2' }), epoch)
	assert.notEqual(followEpoch(INSTANCE, { ...HEADER, createdAt: HEADER.createdAt + 1 }), epoch)
	/* 身份不足时不宣称续传能力。 */
	assert.equal(followEpoch(INSTANCE, {}), undefined)
	assert.equal(followEpoch(INSTANCE, { id: '', createdAt: 1 }), undefined)
	assert.equal(followEpoch(undefined, HEADER), undefined)
	assert.equal(followEpoch(INSTANCE, { id: 'session-1', createdAt: -1 }), undefined)
})

test('a fresh follow advertises version/epoch/compact and keeps the full snapshot', () => {
	const records = conversation()
	const selection = { mode: 'summary', followVersion: 1 }
	const item = run(selection, snapshot(records), { instance: INSTANCE, compact: false })
	assert.deepEqual(item.narwalFollow, { version: 1, epoch: followEpoch(INSTANCE, HEADER), compact: false })
	assert.equal(Object.hasOwn(item, 'resumedFrom'), false)
	assert.deepEqual(seqs(item.records), [0, 1, 2, 3])
	/* compact 只是本订阅是否接受 #2，不是全局开关。 */
	assert.equal(run(selection, snapshot(records), { instance: INSTANCE, compact: true }).narwalFollow.compact, true)
})

test('an empty suffix (sinceSeq === cursor) returns no records', () => {
	const records = conversation()
	const selection = { mode: 'summary', followVersion: 1, sinceSeq: 3, sinceEpoch: followEpoch(INSTANCE, HEADER) }
	const item = run(selection, snapshot(records), { instance: INSTANCE })
	assert.equal(item.resumedFrom, 3)
	assert.deepEqual(item.records, [])
	assert.equal(item.reset, undefined)
	assert.equal(item.cursor, 3, 'the cursor still describes the applied position')
	assert.deepEqual(item.header, HEADER)
	assert.equal(item.projections.values.title, 'T')})

test('a contiguous suffix is trimmed and reports resumedFrom', () => {
	const records = conversation()
	const epoch = followEpoch(INSTANCE, HEADER)
	for (const sinceSeq of [0, 1, 2]) {
		const item = run({ mode: 'summary', followVersion: 1, sinceSeq, sinceEpoch: epoch },
			snapshot(records), { instance: INSTANCE })
		assert.equal(item.resumedFrom, sinceSeq)
		assert.deepEqual(seqs(item.records), [0, 1, 2, 3].filter(seq => seq > sinceSeq))
		assert.equal(item.reset, undefined)
	}
	/* 空日志可以用 -1：整段窗口都算后缀。 */
	const empty = run({ mode: 'summary', followVersion: 1, sinceSeq: -1, sinceEpoch: epoch },
		snapshot([], { cursor: -1 }), { instance: INSTANCE })
	assert.equal(empty.resumedFrom, -1)
	assert.deepEqual(empty.records, [])
})

test('a resumed suffix is projected exactly like the full snapshot, only trimmed', () => {
	const records = conversation()
	const epoch = followEpoch(INSTANCE, HEADER)
	const full = run({ mode: 'summary', followVersion: 1 }, snapshot(records), { instance: INSTANCE })
	const resumed = run({ mode: 'summary', followVersion: 1, sinceSeq: 1, sinceEpoch: epoch },
		snapshot(records), { instance: INSTANCE })
	assert.deepEqual(resumed.records, full.records.filter(entry => entry.event.seq > 1),
		'projection runs over the original window before the suffix is cut')
	/* 投影会改写事件内容（assistant/message 只留需要的字段），必须真的发生过。 */
	assert.deepEqual(Object.keys(resumed.records[0].event.data).sort(), ['message', 'turn', 'step', 'usage', 'interrupted'].sort())
})

test('a live resume keeps the assistantStream baseline picked from the original window', () => {
	/* 快照停在进行中的回合里：回合边界仍是 turn/start，resumeTurn 才能命中。 */
	const records = conversation().filter(entry => entry.event.type !== 'turn/end')
	const epoch = followEpoch(INSTANCE, HEADER)
	const assistantStream = {
		revision: 3,
		activeAttempt: {
			attemptId: 'a1', turn: 0, step: 0, nextIndex: 2, startedAfterSeq: 1,
			stream: [
				{ type: 'text-chunks', time0: 1000, index: 0, dt: [], texts: ['he'] },
				{ type: 'chunk', time: 1001, chunk: { type: 'usage', usage: { in: 1 } } },
			],
		},
	}
	const item = run({ mode: 'live', followVersion: 1, sinceSeq: 2, sinceEpoch: epoch, resumeTurn: 0 },
		{ ...snapshot(records), assistantStream }, { instance: INSTANCE })
	assert.equal(item.resumedFrom, 2)
	assert.equal(item.assistantStream.activeAttempt.attemptId, 'a1')
	/* 与旧行为一致：非可见增量记录被过滤，回合基线保留。 */
	assert.deepEqual(item.assistantStream.activeAttempt.stream.map(entry => entry.type), ['text-chunks'])
	assert.equal(item.assistantStream.revision, 3)
})

for (const [label, selection, setup] of [
	['a missing seq (gap inside the window)', { sinceSeq: 1 }, () => {
		const records = conversation()
		return snapshot([records[0], records[1], records[3]])
	}],
	['a duplicated seq', { sinceSeq: 0 }, () => {
		const records = conversation()
		return snapshot([records[0], records[1], records[2], records[2], records[3]])
	}],
	['a window that does not reach cursor', { sinceSeq: 1 }, () => {
		const records = conversation()
		return snapshot([records[0], records[1]], { cursor: 3 })
	}],
	['a cursor beyond the window', { sinceSeq: -1 }, () => {
		const records = conversation()
		return snapshot(records, { cursor: 9 })
	}],
	['records without real sequence numbers', { sinceSeq: 1 }, () => {
		const records = conversation().map(entry => ({ ...entry, event: { ...entry.event, seq: undefined } }))
		return snapshot(records, { cursor: 3 })
	}],
	['a descending sinceSeq', { sinceSeq: 3, cursor: 1 }, () => {
		const records = [record(0, 'turn/start', { turn: 0 }), record(1, 'turn/end', { turn: 0 })]
		return snapshot(records, { cursor: 1 })
	}],
	['a sinceSeq past the cursor', { sinceSeq: 4 }, () => snapshot(conversation())],
	['a sinceSeq below -1', { sinceSeq: -2 }, () => snapshot(conversation())],
	['a non-integer sinceSeq', { sinceSeq: 1.5 }, () => snapshot(conversation())],
	['a non-numeric sinceSeq', { sinceSeq: '1' }, () => snapshot(conversation())],
	['a missing sinceEpoch', { sinceSeq: 1, sinceEpoch: undefined }, () => snapshot(conversation())],
	['an epoch from a previous bridge lifecycle', { sinceSeq: 1, sinceEpoch: 'stale' }, () => snapshot(conversation())],
]) {
	test(`an unprovable resume falls back to the whole snapshot with reset: ${label}`, () => {
		const epoch = followEpoch(INSTANCE, HEADER)
		/* 只有「epoch 缺失 / 陈旧」这两条要显式构造；其余默认带当前 epoch，单独验证序号本身。 */
		const selection2 = { mode: 'summary', followVersion: 1, ...selection }
		if (!Object.hasOwn(selection, 'sinceEpoch')) selection2.sinceEpoch = epoch
		const item = run(selection2, setup(), { instance: INSTANCE })
		assert.equal(item.reset, true)
		assert.equal(Object.hasOwn(item, 'resumedFrom'), false)
		assert.deepEqual(seqs(item.records), seqs(run({ mode: 'summary', followVersion: 1 }, setup(), { instance: INSTANCE }).records),
			'the reset path must deliver the original bounded full snapshot')
		/* 同一订阅继续跟流：能力标记仍在，后续实时项照旧通过。 */
		assert.deepEqual(item.narwalFollow, { version: 1, epoch, compact: false })
	})
}

test('a stale epoch resets even when the sequence window is intact', () => {
	const records = conversation()
	const item = run({ mode: 'summary', followVersion: 1, sinceSeq: 1, sinceEpoch: followEpoch({ name: 'previous' }, HEADER) },
		snapshot(records), { instance: INSTANCE })
	assert.equal(item.reset, true)
	assert.deepEqual(seqs(item.records), [0, 1, 2, 3])
})

test('resume keeps following the same subscription after the snapshot', () => {
	/* 快照停在未结束的回合：续传后同一订阅继续吐该回合的实时项。 */
	const records = conversation().filter(entry => entry.event.type !== 'turn/end')
	const epoch = followEpoch(INSTANCE, HEADER)
	const follower = transcriptFollower({ mode: 'live', followVersion: 1, sinceSeq: 2, sinceEpoch: epoch, resumeTurn: 0 },
		{ instance: INSTANCE })
	const snapshotItem = follower(snapshot(records))
	assert.equal(snapshotItem.resumedFrom, 2)
	assert.equal(snapshotItem.reset, undefined)

	/* 快照之后的实时项不重新请求，直接继续：回合内的可见增量照旧下发。 */
	const start = follower({ type: 'assistant-stream', frame: { type: 'start', attemptId: 'a2', turn: 0 } })
	assert.equal(start.type, 'assistant-stream')
	const chunk = follower({
		type: 'assistant-stream',
		frame: { type: 'chunk', attemptId: 'a2', chunk: { type: 'text-delta', index: 0, text: 'x' } },
	})
	assert.equal(chunk.frame.chunk.text, 'x')
	const event = follower(record(5, 'assistant/message', {
		turn: 0, step: 0, message: { id: 'm2', content: [{ type: 'text', text: 'y' }] },
	}))
	assert.equal(event.event.data.message.content[0].text, 'y')
})

test('an old phone without followVersion keeps the exact legacy snapshot shape', () => {
	const records = conversation()
	const assistantStream = { revision: 1, activeAttempt: {
		attemptId: 'a1', turn: 0, step: 0, stream: [{ type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'x' } }],
	} }
	const item = run({ mode: 'live', resumeTurn: 0 }, { ...snapshot(records), assistantStream }, { instance: INSTANCE })
	assert.equal(Object.hasOwn(item, 'narwalFollow'), false)
	assert.equal(Object.hasOwn(item, 'resumedFrom'), false)
	assert.equal(Object.hasOwn(item, 'reset'), false)
	assert.deepEqual(Object.keys(item).sort(),
		['assistantStream', 'cursor', 'hasMore', 'header', 'projections', 'records', 'type'].sort())
	assert.deepEqual(seqs(item.records), [0, 1, 2, 3])
})

test('legacy callers can still pass a bare selection object', () => {
	/* 旧的 `transcriptFollower({ mode, resumeTurn })` 签名必须继续可用。 */
	const item = transcriptFollower({ mode: 'summary' })(snapshot(conversation()))
	assert.deepEqual(seqs(item.records), [0, 1, 2, 3])
	assert.equal(item.type, 'snapshot')
})

test('a falsy item is ignored instead of emitting a frame', () => {
	const follower = transcriptFollower({ mode: 'summary', followVersion: 1 }, { instance: INSTANCE })
	assert.equal(follower(undefined), undefined)
	assert.equal(follower(null), undefined)
})

test('gapVersion merges summary snapshots but not live or process projections', () => {
	const records = [
		record(0, 'user/message', { source: { kind: 'user' }, content: [] }),
		record(1, 'provider/noop', {}),
		record(2, 'provider/noop', {}),
	]
	const live = run({ mode: 'live', followVersion: 1, gapVersion: 1 }, snapshot(records), { instance: INSTANCE })
	assert.equal(Object.hasOwn(live.narwalFollow, 'gapVersion'), false)
	assert.deepEqual(seqs(live.records), [0, 1, 2])

	const summary = run({ mode: 'summary', followVersion: 1, gapVersion: 1 }, snapshot(records), { instance: INSTANCE })
	assert.equal(summary.narwalFollow.gapVersion, 1)
	assert.deepEqual(summary.records.map(entry => entry.type), ['event', 'gap'])
	assert.deepEqual(summary.records[1], { type: 'gap', fromSeq: 1, toSeq: 2 })

	const page = projectTranscriptPage({ records, hasMore: true }, { mode: 'process', turn: 0, gapVersion: 1 })
	assert.equal(Object.hasOwn(page, 'gapVersion'), false)
})

/* ---------------- #2：合成器的独立契约（不经桥） ---------------- */

/** 直接驱动合成器：收集发出的帧，并提供 pass/chunk 便捷方法。 */
function probe() {
	const out = []
	const compactor = createStreamCompactor({ emit: item => out.push(item) })
	const pass = (frame, visible = frame) => compactor.accept(
		{ type: 'assistant-stream', frame }, { type: 'assistant-stream', frame: visible })
	let ordinal = 0
	return {
		out, compactor, pass,
		chunk: payload => pass({ type: 'chunk', attemptId: 'a1', index: ordinal++, chunk: payload }),
		text: () => out.filter(i => i.frame?.chunk?.type === 'text-delta').length,
	}
}

test('the compactor honors processOnly without the bridge in the way', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	/* 集成路径里 processOnly 总伴随 tool-call（先被内容检查挡掉），
	 * 这道显式门闩只能在这里直接对合成器证明。 */
	const guarded = probe()
	guarded.pass({ type: 'start', attemptId: 'a1', turn: 0 })
	guarded.chunk({ type: 'block-start', index: 0, blockType: 'text' })
	guarded.chunk({ type: 'text-delta', index: 0, text: LONG })
	guarded.chunk({ type: 'block-end', index: 0, block: { type: 'text', text: LONG } })
	/* 与结构完全匹配，只多了投影附加的 processOnly。 */
	const message = {
		type: 'event',
		event: { type: 'assistant/message', seq: 9, time: 10, data: {
			turn: 0, step: 0, message: { id: 'm', source: {}, content: [{ type: 'text', text: LONG }] },
		} },
	}
	guarded.compactor.accept(message, { ...message, processOnly: true })
	const end = { type: 'assistant-stream', frame: { type: 'end', attemptId: 'a1', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 9 } } }
	guarded.compactor.accept(end, end)
	guarded.compactor.finish()
	const delivered = guarded.out.find(item => item.event?.type === 'assistant/message')
	assert.ok(delivered)
	assert.equal(delivered.event.data.narwalStreamBody, undefined, 'processOnly must keep the full body')
	assert.equal(delivered.event.data.message.content[0].text, LONG)
})

test('cancel stops the flush timer itself, not merely the send guard', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	/* runStream 的发送守卫会吞掉晚帧，所以「没有晚发」证明不了定时器被取消。 */
	const cancelled = probe()
	cancelled.pass({ type: 'start', attemptId: 'a1', turn: 0 })
	cancelled.chunk({ type: 'block-start', index: 0, blockType: 'text' })
	cancelled.chunk({ type: 'text-delta', index: 0, text: 'a' })
	await Promise.resolve()
	cancelled.chunk({ type: 'text-delta', index: 0, text: 'b' })
	assert.equal(cancelled.text(), 1, 'the tail sits in the buffer')
	cancelled.compactor.cancel()
	t.mock.timers.tick(1000)
	assert.equal(cancelled.text(), 1, 'cancel must clear the flush timer')
	cancelled.chunk({ type: 'text-delta', index: 0, text: 'c' })
	cancelled.compactor.finish()
	assert.equal(cancelled.text(), 1, 'a cancelled compactor accepts nothing more')
})

test('a reused attempt id gets a fresh immediate first fragment after start/end', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const p = probe()
	p.pass({ type: 'start', attemptId: 'a1', turn: 0 })
	p.chunk({ type: 'block-start', index: 0, blockType: 'text' })
	p.chunk({ type: 'text-delta', index: 0, text: 'a' })
	await Promise.resolve()
	p.pass({ type: 'end', attemptId: 'a1', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } })
	p.pass({ type: 'start', attemptId: 'a1', turn: 1 })
	p.chunk({ type: 'block-start', index: 0, blockType: 'text' })
	p.chunk({ type: 'text-delta', index: 0, text: 'b' })
	assert.equal(p.text(), 2, 'the new first delta is not delayed by the old attempt state')
	t.mock.timers.tick(40)
	assert.equal(p.text(), 2, 'the terminal state was released, nothing stale was flushed')
	assert.deepEqual(p.out.filter(item => item.frame?.chunk?.type === 'text-delta').map(item => item.frame.chunk.text), ['a', 'b'])
})

test('a new start without an end clears the previous attempt state', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const p = probe()
	p.pass({ type: 'start', attemptId: 'a1', turn: 0 })
	p.chunk({ type: 'block-start', index: 0, blockType: 'text' })
	p.chunk({ type: 'text-delta', index: 0, text: 'a' })
	/* 没有 end，同 ID 直接新 start：旧首片状态必须被彻底清除。 */
	p.pass({ type: 'start', attemptId: 'a1', turn: 1 })
	p.chunk({ type: 'block-start', index: 0, blockType: 'text' })
	p.chunk({ type: 'text-delta', index: 0, text: 'b' })
	assert.equal(p.text(), 2, 'the new attempt sends its first fragment immediately')
	t.mock.timers.tick(40)
	assert.equal(p.text(), 2, 'no stale buffered tail from the previous attempt')
	assert.deepEqual(p.out.filter(item => item.frame?.chunk?.type === 'text-delta').map(item => item.frame.chunk.text), ['a', 'b'])
})

test('the 256-block proof budget only disables omission at block 257', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const p = probe()
	p.pass({ type: 'start', attemptId: 'a1', turn: 0 })
	for (let index = 0; index < 257; index += 1) {
		p.chunk({ type: 'block-start', index, blockType: 'text' })
		p.chunk({ type: 'text-delta', index, text: LONG })
		p.chunk({ type: 'block-end', index, block: { type: 'text', text: LONG } })
	}
	const ends = p.out.filter(item => item.frame?.chunk?.type === 'block-end').map(item => item.frame.chunk)
	assert.equal(ends.length, 257)
	assert.equal(ends[255].textFromDeltas, true, 'block 256 is still provable')
	assert.equal(ends[256].block.text, LONG, 'block 257 falls back to the full body')
	assert.equal(ends[256].textFromDeltas, undefined)
})

test('the 256 KiB proof budget turns omission off above the boundary', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	/* delta 与闭块正文同时计入：128 KiB 正文 + 128 KiB 闭块恰好 256 KiB。 */
	const half = 'x'.repeat(128 * 1024)
	const p = probe()
	p.pass({ type: 'start', attemptId: 'a1', turn: 0 })
	p.chunk({ type: 'block-start', index: 0, blockType: 'text' })
	p.chunk({ type: 'text-delta', index: 0, text: half })
	p.chunk({ type: 'block-end', index: 0, block: { type: 'text', text: half } })
	/* LONG 本来可省略；再记一次 delta 就超过 256 KiB，之后的闭块必须发完整正文。 */
	p.chunk({ type: 'block-start', index: 1, blockType: 'text' })
	p.chunk({ type: 'text-delta', index: 1, text: LONG })
	p.chunk({ type: 'block-end', index: 1, block: { type: 'text', text: LONG } })
	const ends = p.out.filter(item => item.frame?.chunk?.type === 'block-end').map(item => item.frame.chunk)
	assert.equal(ends[0].textFromDeltas, true, 'exactly 256 KiB is still provable')
	assert.equal(ends[1].block.text, LONG, 'an over-budget but normally omittable body keeps its full text')
	assert.equal(ends[1].textFromDeltas, undefined)
})

test('exhausting the proof block budget still coalesces the next block', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const p = probe()
	p.pass({ type: 'start', attemptId: 'a1', turn: 0 })
	for (let index = 0; index < 257; index += 1) {
		p.chunk({ type: 'block-start', index, blockType: 'text' })
		p.chunk({ type: 'text-delta', index, text: 'a' })
	}
	p.chunk({ type: 'block-start', index: 257, blockType: 'text' })
	p.chunk({ type: 'text-delta', index: 257, text: 'a' })
	const count = p.text()
	p.chunk({ type: 'text-delta', index: 257, text: 'b' })
	p.chunk({ type: 'text-delta', index: 257, text: 'c' })
	assert.equal(p.text(), count, 'later fragments are still buffered after the proof table is released')
	t.mock.timers.tick(40)
	assert.equal(p.text(), count + 1)
	assert.equal(p.out.filter(item => item.frame?.chunk?.type === 'text-delta').at(-1).frame.chunk.text, 'bc')
})

test('an unsent close or a delta after close keeps the full message body', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	for (const [label, script] of [
		['a filtered close', p => {
			p.pass({ type: 'start', attemptId: 'a1', turn: 0 })
			p.chunk({ type: 'block-start', index: 0, blockType: 'text' })
			p.chunk({ type: 'text-delta', index: 0, text: LONG })
			/* 闭块被投影过滤：宿主原始结构仍记账，但客户端从未收到权威正文。 */
			p.compactor.accept({
				type: 'assistant-stream',
				frame: { type: 'chunk', attemptId: 'a1', index: 2, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: LONG } } },
			}, undefined)
		}],
		['a delta after close', p => {
			p.pass({ type: 'start', attemptId: 'a1', turn: 0 })
			p.chunk({ type: 'block-start', index: 0, blockType: 'text' })
			p.chunk({ type: 'text-delta', index: 0, text: LONG })
			p.chunk({ type: 'block-end', index: 0, block: { type: 'text', text: LONG } })
			p.chunk({ type: 'text-delta', index: 0, text: 'late' })
		}],
	]) {
		const p = probe()
		script(p)
		const message = {
			type: 'event',
			event: { type: 'assistant/message', seq: 9, time: 10, data: {
				turn: 0, step: 0, message: { id: 'm', source: {}, content: [{ type: 'text', text: LONG }] },
			} },
		}
		p.compactor.accept(message, message)
		const end = { type: 'assistant-stream', frame: { type: 'end', attemptId: 'a1', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 9 } } }
		p.compactor.accept(end, end)
		p.compactor.finish()
		const delivered = p.out.find(item => item.event?.type === 'assistant/message')
		assert.ok(delivered, label)
		assert.equal(delivered.event.data.narwalStreamBody, undefined, `${label}: no compaction claim`)
		assert.equal(delivered.event.data.message.content[0].text, LONG, `${label}: full body stays`)
	}
})

test('a fresh live open mid-turn attaches to activeTurn and streams live process details', () => {
	const records = [
		record(0, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect files' }] }),
		record(1, 'turn/start', { turn: 0 }),
		record(2, 'step/start', { turn: 0, step: 0 }),
		record(3, 'assistant/message', {
			turn: 0, step: 0,
			message: {
				id: 'm0', source: { provider: 'p', model: 'm' },
				content: [
					{ type: 'reasoning', text: 'Checking config first' },
					{ type: 'tool-call', id: 'c1', name: 'read_file' },
				],
			},
		}),
		record(4, 'tool/call', {
			turn: 0, step: 0, callId: 'c1', name: 'read_file',
			arguments: JSON.stringify({ path: '/tmp/config.json' }),
		}),
	]
	const assistantStream = {
		revision: 2,
		activeAttempt: {
			attemptId: 'a-live', turn: 0, step: 1, nextIndex: 1, startedAfterSeq: 4,
			stream: [{ type: 'reasoning-chunks', time0: 1000, index: 0, dt: [], texts: ['Thinking…'] }],
		},
	}
	const follower = transcriptFollower({ mode: 'live', followVersion: 1 }, { instance: INSTANCE })
	const snap = follower({ ...snapshot(records), assistantStream })
	assert.equal(snap.assistantStream?.activeAttempt?.attemptId, 'a-live')
	const toolCall = snap.records.find(entry => entry.event?.type === 'tool/call')
	assert.ok(toolCall)
	assert.equal(toolCall.processHidden, undefined)
	assert.deepEqual(JSON.parse(toolCall.event.data.arguments), { description: '/tmp/config.json' })
	const midMsg = snap.records.find(entry => entry.event?.type === 'assistant/message')
	assert.equal(midMsg?.processOnly, true)
	assert.equal(midMsg?.event?.data?.message?.content?.find(part => part.type === 'reasoning')?.text, 'Checking config first')

	// Subsequent live reasoning-delta and tool/call pass through without waiting for next turn/start
	const chunk = follower({
		type: 'assistant-stream',
		frame: { type: 'chunk', attemptId: 'a-live', chunk: { type: 'reasoning-delta', index: 0, text: ' more' } },
	})
	assert.equal(chunk?.frame?.chunk?.text, ' more')
	const nextTool = follower(record(5, 'tool/call', {
		turn: 0, step: 1, callId: 'c2', name: 'grep',
		arguments: JSON.stringify({ pattern: 'TODO' }),
	}))
	assert.equal(nextTool?.processHidden, undefined)
	assert.deepEqual(JSON.parse(nextTool?.event?.data?.arguments), { description: 'TODO' })
})

test('a fresh live open when turn/start scrolled out of window still attaches via activeTurnProgressOf', () => {
	const records = [
		record(10, 'step/start', { turn: 3, step: 4 }),
		record(11, 'tool/call', {
			turn: 3, step: 4, callId: 'c9', name: 'edit_file',
			arguments: JSON.stringify({ file_path: 'src/app.ts' }),
		}),
	]
	const assistantStream = {
		revision: 5,
		activeAttempt: {
			attemptId: 'a-scroll', turn: 3, step: 5, nextIndex: 1,
			stream: [{ type: 'reasoning-chunks', time0: 1000, index: 0, dt: [], texts: ['Editing…'] }],
		},
	}
	const follower = transcriptFollower({ mode: 'live', followVersion: 1 }, { instance: INSTANCE })
	const snap = follower({ ...snapshot(records, { cursor: 11 }), assistantStream })
	assert.equal(snap.assistantStream?.activeAttempt?.attemptId, 'a-scroll')
	assert.deepEqual(snap.activeTurnProgress, { turn: 3, stepCount: 6 })
	const toolCall = snap.records.find(entry => entry.event?.type === 'tool/call')
	assert.equal(toolCall?.processHidden, undefined)
	assert.deepEqual(JSON.parse(toolCall?.event?.data?.arguments), { description: 'src/app.ts' })
})
