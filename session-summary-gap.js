// Issue #11 Phase 2 D2: summary 模式聊天转录的序号区间合并。
//
// 只折叠两类记录：投影后的 seq 空壳，以及不携带任何可展示载荷的隐藏工具事件。
// 问答、正文、附件、用量、重试与 `turn/end.processTurn` 一律保留。区间为
// `{ type:'gap', fromSeq, toSeq, toolTail?: { turn, seq } }`，端点均包含，每段最多
// 256 个连续序号；`toolTail` 记住该段最后一个参与回复操作判定的工具事件。
export const GAP_VERSION = 1
export const GAP_WINDOW_MS = 40
export const MAX_GAP_SEQS = 256

const PAYLOAD_KEYS = ['name', 'arguments', 'message', 'content', 'error', 'isError', 'questions', 'answers']

function isSeq(value) {
	return Number.isSafeInteger(value) && value >= 0
}

/** 只有“没有可见载荷”的记录才允许被区间覆盖。 */
export function isGapRecord(record) {
	if (!record || record.type !== 'event') return false
	const event = record.event
	if (!event || !isSeq(event.seq)) return false
	/* `turn/end.processTurn` 是工作过程边界，必须保留。 */
	if (record.processTurn !== undefined) return false
	if (record.processHidden === true) {
		const data = event.data
		if (!data || typeof data !== 'object' || Array.isArray(data)) return false
		for (const key of PAYLOAD_KEYS) if (data[key] !== undefined) return false
		return true
	}
	return event.type === undefined && event.data === undefined
}

function turnOf(record) {
	const turn = record.event?.data?.turn
	return Number.isSafeInteger(turn) ? turn : undefined
}

/** 该段最后一个参与移动端 footer/fork 判定的工具事件。 */
export function toolTailOf(record) {
	const event = record.event
	const type = event?.type
	if (type !== 'tool/call' && type !== 'tool/result') return undefined
	/* 移动端在投影时直接丢弃 ignorable 事件，它们不得进入 footer/fork。 */
	if (event.ignorable === true) return undefined
	/* 与移动端一致：只有 append（或未声明 surfaceOp）的工具事件参与 append footer。 */
	if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return undefined
	const turn = turnOf(record)
	return turn === undefined ? undefined : { turn, seq: event.seq }
}

function gapOf(run) {
	return { type: 'gap', fromSeq: run.fromSeq, toSeq: run.toSeq, ...(run.toolTail ? { toolTail: run.toolTail } : {}) }
}

function newRun(record) {
	return { fromSeq: record.event.seq, toSeq: record.event.seq, count: 1, turn: turnOf(record), toolTail: toolTailOf(record) }
}

function turnChanged(run, turn) {
	return turn !== undefined && run.turn !== undefined && turn !== run.turn
}

/** 快照/分页的批量合并：无计时器，纯函数。 */
export function mergeGapRecords(records) {
	if (!Array.isArray(records) || records.length === 0) return records ?? []
	const merged = []
	let run
	const flush = () => {
		if (!run) return
		merged.push(gapOf(run))
		run = undefined
	}
	for (const record of records) {
		if (!isGapRecord(record)) {
			flush()
			merged.push(record)
			continue
		}
		const turn = turnOf(record)
		if (run && (run.toSeq + 1 !== record.event.seq || run.count >= MAX_GAP_SEQS || turnChanged(run, turn))) flush()
		if (!run) {
			run = newRun(record)
		} else {
			run.toSeq = record.event.seq
			run.count += 1
			if (turn !== undefined) run.turn = turn
			const tail = toolTailOf(record)
			if (tail) run.toolTail = tail
		}
		if (run.count >= MAX_GAP_SEQS) flush()
	}
	flush()
	return merged
}

/**
 * 实时合并器：从第一段可省略事件起开固定 40 ms 窗口，后续事件不延长窗口。
 * 达到 256 条、遇到可见事件/控制边界、正常结束或报错时先 flush gap 再发边界帧。
 */
export function createSummaryGapMerger({ emit }) {
	let run
	let timer
	let closed = false

	function clear() {
		if (!timer) return
		clearTimeout(timer)
		timer = undefined
	}

	function flush() {
		clear()
		if (!run || closed) return
		const current = run
		run = undefined
		emit(gapOf(current))
	}

	function accept(record) {
		if (closed) return
		if (!isGapRecord(record)) {
			flush()
			emit(record)
			return
		}
		const turn = turnOf(record)
		if (run && (record.event.seq !== run.toSeq + 1 || run.count >= MAX_GAP_SEQS || turnChanged(run, turn))) flush()
		if (!run) {
			run = newRun(record)
			timer = setTimeout(flush, GAP_WINDOW_MS)
			timer?.unref?.()
		} else {
			run.toSeq = record.event.seq
			run.count += 1
			if (turn !== undefined) run.turn = turn
			const tail = toolTailOf(record)
			if (tail) run.toolTail = tail
		}
		if (run.count >= MAX_GAP_SEQS) flush()
	}

	return {
		accept,
		finish() {
			if (closed) return
			flush()
			closed = true
			clear()
		},
		/** 取消/换路：丢弃未发区间并清掉计时器，未发部分由持久游标续传补齐。 */
		cancel() {
			closed = true
			clear()
			run = undefined
		},
	}
}
