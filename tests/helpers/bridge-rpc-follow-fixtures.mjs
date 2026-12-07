// Issue #11 阶段一桥接测试夹具：feed / fake-clock / snapshot / feeder。
// 所有用例仍走真实入口 `handleDeviceFrame`，只替换 DSH 的 `deps.stream` 并注入 fake clock。
import { handleDeviceFrame } from '../../bridge-rpc.js'
import { followEpoch } from '../../session-transcript.js'

export const HEADER = { id: 'session-1', createdAt: 1_700_000_000_000 }
export const REQUEST = { address: { kind: 'session', sessionId: 'session-1' }, activate: true, maxMessages: 10, assistantStream: true }
/* 足够长的正文：短到加标记反而更大时按规范必须发完整块。 */
export const LONG = 'a body long enough that omitting it really saves bytes on the wire'

export const event = (seq, type, data) => ({ type: 'event', event: { type, seq, time: 1 + seq, data } })

export function conversation() {
	return [
		event(0, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
		event(1, 'turn/start', { turn: 0 }),
		event(2, 'assistant/message', { turn: 0, step: 0, message: { id: 'm1', content: [{ type: 'text', text: 'hello' }] } }),
	]
}

/** 开流快照：`cursor` 默认落在窗口最后一条。 */
export function snapshotOf(records, { cursor = records.at(-1)?.event.seq ?? -1, header = HEADER } = {}) {
	return { type: 'snapshot', header, cursor, records, hasMore: false, projections: { asOfSeq: cursor, values: { title: 'T', inbox: {} } } }
}

/** 可手动推进的异步迭代器：逐项喂入，可正常结束或抛错。 */
export function feedable({ hostDispose = true } = {}) {
	const queue = []
	const waiters = []
	const state = { done: false, failure: undefined }
	const end = () => { state.done = true; for (const w of waiters.splice(0)) w.resolve({ value: undefined, done: true }) }
	/* `return()` 必须让挂起的 `next()` 立刻以 done 结束，runStream 才能走到 finally。 */
	const iterator = {
		next() {
			if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
			if (state.failure) return Promise.reject(state.failure)
			if (state.done) return Promise.resolve({ value: undefined, done: true })
			return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
		},
		return() { end(); return Promise.resolve({ value: undefined, done: true }) },
	}
	return {
		push(value) {
			const waiter = waiters.shift()
			if (waiter) waiter.resolve({ value, done: false })
			else queue.push(value)
		},
		finish: end,
		pending: () => waiters.length,
		fail(error) { state.failure = error; for (const w of waiters.splice(0)) w.reject(error) },
		/* 宿主句柄可能没有 dispose：桥控句柄必须始终可同步取消。 */
		handleStream: () => ({
			[Symbol.asyncIterator]: () => iterator,
			...(hostDispose ? { dispose() {} } : {}),
		}),
	}
}

/** 推进微任务与已排队的 Promise 到稳定，不依赖真实定时器。 */
export async function settle(rounds = 3) {
	for (let round = 0; round < rounds; round += 1) {
		for (let index = 0; index < 24; index += 1) await Promise.resolve()
		await new Promise(resolve => setImmediate(resolve))
	}
}

/**
 * 一个桥实例可承载多个订阅：每次 `deps.stream` 拿到独立的 feed。
 * `source.snapshot` 可替换首次快照，供半途恢复/旧 epoch 等用例使用。
 */
export function fresh(t, { hostDispose = true } = {}) {
	const sent = []
	const calls = []
	const feeds = [feedable({ hostDispose })]
	const source = { snapshot: undefined }
	const bridge = {
		stopping: false, devices: new Map(), calls,
		deps: {
			invoke: async () => ({}),
			stream: async (args) => {
				calls.push(args)
				const index = calls.length - 1
				const feed = feeds[index] ?? (feeds[index] = feedable({ hostDispose }))
				feed.push(source.snapshot ?? snapshotOf(conversation()))
				return feed.handleStream()
			},
		},
		send: (_device, frame) => sent.push(frame),
		disposeStream(_device, _id, task) { try { task.handle?.dispose?.() } catch { /* nop */ } },
	}
	const device = {
		sessionId: 'nv_test', active: true, activityRevision: 0,
		streams: new Map(), pendingUnsub: new Set(), disposed: false,
	}
	bridge.devices.set(device.sessionId, device)
	t.after(() => { device.disposed = true })
	return { bridge, device, sent, calls, feeds, source, get feed() { return feeds[0] } }
}

/** live 订阅的 `narwalTranscript`，epoch 由真实桥实例算出。 */
export const live = (bridge, extra = {}) => ({
	narwalTranscript: { mode: 'live', followVersion: 1, sinceEpoch: followEpoch(bridge, HEADER), resumeTurn: 0, ...extra },
})

/** 走真实入口发一帧 `session/follow`。 */
export const send = (bridge, device, transcript, id = 's1') => handleDeviceFrame(bridge, device, JSON.stringify({
	ns: 'session', method: 'follow', stream: true, id, args: { request: REQUEST, ...transcript },
}))

/** 按 DSH 真实帧序喂 attempt：只有 chunk 帧带外层 `index`（严格递增），`chunk.index` 是块号。 */
export function feeder(feed) {
	let ordinal = 0
	const stream = (frame) => {
		feed.push({ type: 'assistant-stream', frame: frame.type === 'chunk' ? { ...frame, index: ordinal } : frame })
		if (frame.type === 'chunk') ordinal += 1
		return ordinal - 1
	}
	const chunk = (attemptId, payload) => stream({ type: 'chunk', attemptId, chunk: payload })
	return {
		start: (attemptId = 'a1', turn = 0) => stream({ type: 'start', attemptId, turn }),
		blockStart: (index, blockType = 'text', attemptId = 'a1') => chunk(attemptId, { type: 'block-start', index, blockType }),
		delta: (index, text, attemptId = 'a1') => chunk(attemptId, { type: 'text-delta', index, text }),
		reasoning: (index, text, attemptId = 'a1') => chunk(attemptId, { type: 'reasoning-delta', index, text }),
		blockEnd: (index, text, type = 'text', attemptId = 'a1') => chunk(attemptId, { type: 'block-end', index, block: { type, text } }),
		raw: (payload, attemptId = 'a1') => chunk(attemptId, payload),
		/* 跳过一个外层序号：构造「原始 chunk 缺口」。 */
		skip: () => { ordinal += 1 },
		end: (attemptId = 'a1', outcome = { kind: 'committed', eventType: 'assistant/message', seq: 9 }) =>
			stream({ type: 'end', attemptId, outcome }),
	}
}

/** 在既有桥实例上发一帧 `session/follow` 并取回首个快照（不装 fake clock）。 */
export async function openSnapshotOn(t, fixture, selection, { id = 's1', snapshot } = {}) {
	if (snapshot) fixture.source.snapshot = snapshot
	const before = fixture.sent.length
	send(fixture.bridge, fixture.device, typeof selection === 'function' ? selection(fixture.bridge) : selection, id)
	await settle()
	const item = fixture.sent.slice(before).find(frame => frame.id === id && frame.item?.type === 'snapshot')?.item
	return { ...fixture, id, feed: fixture.feeds[fixture.calls.length - 1], snapshot: item }
}

/** 发一帧 `session/follow` 并取回首个快照（独立桥实例）。 */
export function openSnapshot(t, selection) {
	return openSnapshotOn(t, fresh(t), selection)
}

/** 开一个 compact live 订阅（`prime` 时先发 `a`、再缓冲 `b`），返回已就绪的夹具。 */
export async function openLiveOn(t, fixture, { id = 's1', prime = false } = {}) {
	/* 同一个用例里可能多次开订阅：mock clock 只装一次。 */
	try { t.mock.timers.enable({ apis: ['setTimeout'] }) } catch { /* already enabled */ }
	const opened = await openSnapshotOn(t, fixture, bridge => live(bridge, { streamCompact: true }), { id })
	t.after(async () => { opened.feed.finish(); await settle() })
	const at = feeder(opened.feed)
	if (prime) {
		at.start()
		at.blockStart(0)
		for (const text of ['a', 'b']) { at.delta(0, text); await settle() }
	}
	const deltas = () => fixture.sent.filter(item => item.id === id && item.item?.frame?.chunk?.type === 'text-delta')
	return {
		...opened, at, deltas, texts: () => deltas().map(item => item.item.frame.chunk.text),
		blocks: () => fixture.sent.filter(item => item.id === id && item.item?.frame?.chunk?.type === 'block-end').map(item => item.item.frame.chunk),
	}
}

/** 开一个 compact live 订阅（独立桥实例）。 */
export function openLive(t, prime = false) {
	return openLiveOn(t, fresh(t), { prime })
}

/** 回放一个「delta 串 == 持久消息正文」的完整 attempt。 */
export function replayAttempt(at, reasoning = 'think', text = 'answer body') {
	at.start()
	at.blockStart(0, 'reasoning')
	at.reasoning(0, reasoning)
	at.blockEnd(0, reasoning, 'reasoning')
	at.blockStart(1, 'text')
	at.delta(1, text)
	at.blockEnd(1, text)
}

/** 持久消息：DSH 先提交持久事件、后发指向它的 `end`。 */
export const durableMessage = (content = [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'answer body' }]) =>
	event(9, 'assistant/message', {
		turn: 0, step: 0, message: { id: 'm-final', source: { provider: 'p', model: 'm' }, content }, usage: { input: 1, output: 2 },
	})

/** 断言持久消息带完整正文、没有任何紧凑声明。 */
export function assertFullBody(record, label) {
	const data = record.item.event.data
	if (data.narwalStreamBody !== undefined) throw new Error(`${label}: no compaction claim`)
	if (!data.message.content.some(part => typeof part.text === 'string')) throw new Error(`${label}: the full body must be present`)
}
