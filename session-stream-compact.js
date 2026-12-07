// Issue #11 阶段一 #2：40 ms 非滑动合帧与可证明的正文去重。
//
// 只对显式 `narwalTranscript: { mode: 'live', streamCompact: true }` 且在首帧
// `narwalFollow.compact === true` 的新订阅启用，状态严格按订阅隔离。
//
// 三条不变量：
// 1. 首块首个非空 delta 立即发；之后从第一片缓冲起算固定 40 ms，不滑动。
// 2. 只有「本订阅从 start 看到该 attempt、原始 chunk 无缺口、块类型一致、
//    同类型已发 delta 串与 block.text 全等」时才省略 block-end 的正文。
// 3. 只有紧随且可见的匹配 `end` 才允许省略 assistant/message 的正文，并且
//    必须同时匹配已发闭块的权威正文；任何其它下一项都立即回退完整正文。

const FLUSH_MS = 40
const CANDIDATE_MS = 40
const MAX_PENDING_BYTES = 8 * 1024
const MAX_PROOF_BYTES = 256 * 1024
const MAX_PROOF_BLOCKS = 256
const MAX_TRACKED_BLOCKS = 1024
const MAX_ATTEMPTS = 4

function bytesOf(value) {
	return Buffer.byteLength(JSON.stringify(value))
}

function deltaInfo(frame) {
	if (frame?.type !== 'chunk' || typeof frame.attemptId !== 'string') return
	const chunk = frame.chunk
	const type = chunk?.type
	if (type !== 'text-delta' && type !== 'reasoning-delta') return
	if (typeof chunk.text !== 'string') return
	if (!Number.isSafeInteger(chunk.index) || chunk.index < 0) return
	return { attemptId: frame.attemptId, index: chunk.index, type, kind: type === 'text-delta' ? 'text' : 'reasoning', text: chunk.text }
}

function freshState() {
	return {
		started: true, emitted: false, nextIndex: 0, gap: false, omit: true,
		/* 合帧只需要「该块已发过首片」，与正文证明预算完全解耦。 */
		sentBlocks: new Set(),
		proofBytes: 0, blocks: new Map(),
	}
}

export function createStreamCompactor({ emit }) {
	const attempts = new Map()
	let pending
	let timer
	let candidate
	let candidateTimer
	let lastAttemptId
	let closed = false

	function clearFlush() {
		if (timer) clearTimeout(timer)
		timer = undefined
	}

	function clearCandidate() {
		if (candidateTimer) clearTimeout(candidateTimer)
		candidateTimer = undefined
	}

	function evict() {
		while (attempts.size > MAX_ATTEMPTS) {
			const oldest = attempts.keys().next().value
			if (oldest === lastAttemptId && attempts.size > 1) {
				const state = attempts.get(oldest)
				attempts.delete(oldest)
				attempts.set(oldest, state)
				continue
			}
			attempts.delete(oldest)
		}
	}

	/* 证明预算超限只关闭省正文；整个证明表立即释放，合帧只依赖独立 sentBlocks。 */
	function disableProof(state) {
		state.omit = false
		state.proofBytes = 0
		state.blocks.clear()
	}

	function blockOf(state, index) {
		if (!state.omit) return
		if (!Number.isSafeInteger(index) || index < 0) return
		let block = state.blocks.get(index)
		if (block) return block
		if (state.blocks.size >= MAX_TRACKED_BLOCKS) {
			disableProof(state)
			return
		}
		block = {
			index, type: undefined, opened: false, deltaText: '', conflict: false,
			closes: 0, sentCloses: 0, closedText: undefined, closedType: undefined, closedValid: false, stale: false,
		}
		state.blocks.set(index, block)
		if (state.blocks.size > MAX_PROOF_BLOCKS) {
			disableProof(state)
			return
		}
		return block
	}

	function noteEmitted(state, index, type, text) {
		if (!state || text === '') return
		state.sentBlocks.add(index)
		if (!state.omit) return
		state.emitted = true
		const block = blockOf(state, index)
		if (!block) return
		if (block.type === undefined) block.type = type
		if (block.type !== type) {
			block.conflict = true
			return
		}
		block.deltaText += text
		state.proofBytes += Buffer.byteLength(text)
		if (state.proofBytes > MAX_PROOF_BYTES) disableProof(state)
	}

	/* 结构事实来自**原始**帧，即使该帧随后被投影过滤掉也要记账。 */
	function observe(frame) {
		if (!frame || typeof frame.attemptId !== 'string') return
		lastAttemptId = frame.attemptId
		if (frame.type === 'start') {
			/* 同 ID 的新 start 是一次全新 attempt：不得继承旧首片/证明/缺口状态。 */
			attempts.set(frame.attemptId, freshState())
			evict()
			return
		}
		const state = attempts.get(frame.attemptId)
		if (!state) return
		if (frame.type === 'end') {
			/* 终态立即释放，避免复用 attempt ID 时旧状态延迟新首字。 */
			attempts.delete(frame.attemptId)
			return
		}
		if (frame.type !== 'chunk') return
		/* 证明关闭后停止证明记账；合帧状态在 noteEmitted 里独立维护。 */
		if (!state.omit) return
		if (frame.index !== state.nextIndex) state.gap = true
		state.nextIndex = Number.isSafeInteger(frame.index) ? frame.index + 1 : state.nextIndex + 1
		const chunk = frame.chunk
		if (!chunk) return
		if (chunk.type === 'block-start') {
			const block = blockOf(state, chunk.index)
			if (!block) return
			block.opened = true
			if (block.type === undefined) block.type = chunk.blockType
			else if (block.type !== chunk.blockType) block.conflict = true
			return
		}
		if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
			const block = blockOf(state, chunk.index)
			if (!block) return
			const type = chunk.type === 'text-delta' ? 'text' : 'reasoning'
			if (block.closes > 0) block.stale = true
			if (block.type === undefined) block.type = type
			else if (block.type !== type) block.conflict = true
			return
		}
		if (chunk.type === 'block-end') {
			const block = blockOf(state, chunk.index)
			if (block) block.closes += 1
		}
	}

	function flush() {
		clearFlush()
		const current = pending
		pending = undefined
		/* 取消/失活之后即使残留一次定时器回调，也绝不再发帧。 */
		if (!current || closed) return
		noteEmitted(current.state, current.index, current.kind, current.text)
		const outer = current.last
		emit({ ...outer, frame: { ...outer.frame, chunk: { ...outer.frame.chunk, text: current.text } } })
	}

	function acceptDelta(info, projected) {
		const same = pending && pending.attemptId === info.attemptId
			&& pending.index === info.index && pending.type === info.type
		/* 换键先 flush；随后被过滤的宿主 delta 不进入缓冲。 */
		if (pending && !same) flush()
		if (projected === undefined) return
		const state = attempts.get(info.attemptId)
		const started = state?.sentBlocks.has(info.index) === true
		if (!started || info.text === '') {
			/* 已有同键缓冲时绝不先发新帧：先 flush 旧帧，外层 index/revision 不得倒退。 */
			if (pending) flush()
			noteEmitted(state, info.index, info.kind, info.text)
			emit(projected)
			return
		}
		/* 先按上限 flush 旧缓冲，再收这一片：单帧不会越到约 8 KiB 之上。 */
		if (pending && Buffer.byteLength(pending.text) + Buffer.byteLength(info.text) > MAX_PENDING_BYTES) flush()
		if (!pending) pending = { attemptId: info.attemptId, index: info.index, type: info.type, kind: info.kind, state, last: projected, text: '' }
		pending.text += info.text
		pending.last = projected
		pending.state = state
		if (Buffer.byteLength(pending.text) >= MAX_PENDING_BYTES) {
			flush()
			return
		}
		if (!timer) timer = setTimeout(() => { timer = undefined; flush() }, FLUSH_MS)
	}

	function blockEndItem(state, item) {
		const frame = item.frame
		const chunk = frame.chunk
		const block = state?.blocks.get(chunk.index)
		const text = chunk.block?.text
		if (!state || !state.omit || !state.started || state.gap) return item
		if (typeof text !== 'string' || !block || !block.opened) return item
		if (block.closes !== 1 || block.conflict || block.stale) return item
		if (block.type !== chunk.block.type) return item
		if (block.deltaText !== text) return item
		const { text: _omitted, ...rest } = chunk.block
		const compactChunk = { ...chunk, block: rest, textFromDeltas: true, textLength: text.length }
		if (bytesOf(compactChunk) >= bytesOf(chunk)) return item
		return { ...item, frame: { ...frame, chunk: compactChunk } }
	}

	function candidateFor(item) {
		const event = item.event
		if (event?.type !== 'assistant/message' || event.ignorable === true) return
		if ((event.surfaceOp ?? 'append') !== 'append') return
		if (item.processOnly === true) return
		const data = event.data
		if (!data || data.interrupted === true) return
		if (!Number.isSafeInteger(event.seq) || event.seq < 0) return
		const content = data.message?.content
		if (!Array.isArray(content) || content.length === 0) return
		if (!content.every(part => (part?.type === 'text' || part?.type === 'reasoning') && typeof part.text === 'string')) return
		const attemptId = lastAttemptId
		const state = attempts.get(attemptId)
		if (!state || !state.emitted || !state.started || state.gap || !state.omit) return
		const blocks = [...state.blocks.values()].sort((left, right) => left.index - right.index)
		if (blocks.length !== content.length) return
		const entries = []
		for (let index = 0; index < content.length; index += 1) {
			const block = blocks[index]
			const part = content[index]
			/* 必须逐块看到 start、只发过一次闭块，且闭块类型/权威正文与消息内容完全一致。 */
			if (!block.opened || block.conflict || block.stale || !block.closedValid) return
			if (block.closes !== 1 || block.sentCloses !== 1) return
			if (block.type !== part.type || block.closedType !== part.type) return
			if (block.closedText !== part.text || block.deltaText !== block.closedText) return
			entries.push({ index: block.index, textLength: part.text.length })
		}
		return { seq: event.seq, attemptId, item, blocks: entries }
	}

	function compactMessage(staged) {
		const { item, attemptId, blocks } = staged
		const data = item.event.data
		const message = data.message
		const content = message.content.map(part => {
			const { text: _omitted, ...rest } = part
			return rest
		})
		return {
			...item,
			event: { ...item.event, data: {
				...data,
				message: { ...message, content },
				narwalStreamBody: { attemptId, blocks },
			} },
		}
	}

	function emitCandidate() {
		const current = candidate
		candidate = undefined
		clearCandidate()
		if (current) emit(current.item)
	}

	function stage(next) {
		candidate = next
		clearCandidate()
		candidateTimer = setTimeout(() => { candidateTimer = undefined; emitCandidate() }, CANDIDATE_MS)
	}

	function candidateProven(staged, projected) {
		if (projected?.type !== 'assistant-stream' || projected.frame?.type !== 'end') return false
		const frame = projected.frame
		const outcome = frame.outcome
		return staged.attemptId === frame.attemptId && outcome?.kind === 'committed'
			&& outcome.eventType === 'assistant/message' && outcome.seq === staged.seq
	}

	function emitBlockEnd(state, item) {
		const chunk = item.frame.chunk
		const block = state?.omit ? state.blocks.get(chunk.index) : undefined
		if (block) {
			const { type, text } = chunk.block ?? {}
			block.sentCloses += 1
			block.closedText = text
			block.closedType = type
			/* 发闭块时同时核对类型与正文；任一处不符都不得作为省略消息正文的权威。 */
			block.closedValid = block.type === type && block.deltaText === text
			if (typeof text === 'string') {
				/* 闭块正文同样进入 256 KiB 证明预算。 */
				state.proofBytes += Buffer.byteLength(text)
				if (state.proofBytes > MAX_PROOF_BYTES) disableProof(state)
			}
		}
		emit(blockEndItem(state, item))
	}

	/** 接受一条流项；`raw` 是宿主原帧，`projected` 是投影后的可见项（可能被过滤掉）。 */
	function accept(raw, projected) {
		if (closed) return
		const frame = raw?.type === 'assistant-stream' ? raw.frame : undefined
		observe(frame)
		/* 持久消息候选只允许被「紧随且可见的匹配 end」省正文；任何下一项都立即回退。 */
		if (candidate) {
			const staged = candidate
			candidate = undefined
			clearCandidate()
			flush()
			if (candidateProven(staged, projected)) {
				emit(compactMessage(staged))
				emit(projected)
				return
			}
			emit(staged.item)
		}
		const info = deltaInfo(frame)
		if (info) {
			acceptDelta(info, projected)
			return
		}
		/* 任一非 delta 帧（含随后被过滤的宿主帧）与持久事件都先 flush。 */
		flush()
		if (projected === undefined) return
		if (projected.type === 'assistant-stream') {
			const projectedFrame = projected.frame
			if (projectedFrame?.type === 'end') {
				emit(projected)
				return
			}
			if (projectedFrame?.type === 'chunk' && projectedFrame.chunk?.type === 'block-end') {
				emitBlockEnd(attempts.get(projectedFrame.attemptId), projected)
				return
			}
			emit(projected)
			return
		}
		if (projected.event?.type === 'assistant/message') {
			const staged = candidateFor(projected)
			if (staged) {
				stage(staged)
				return
			}
			emit(projected)
			return
		}
		emit(projected)
	}

	/** 正常结束或错误：先 flush，再把等不到匹配项的候选原样补发。 */
	function finish() {
		if (closed) return
		flush()
		emitCandidate()
		closed = true
		clearFlush()
		clearCandidate()
	}

	/** 退订、失活、换路、断链：取消定时器并丢弃缓冲，绝不补发。 */
	function cancel() {
		closed = true
		clearFlush()
		clearCandidate()
		pending = undefined
		candidate = undefined
	}

	return { accept, finish, cancel }
}
