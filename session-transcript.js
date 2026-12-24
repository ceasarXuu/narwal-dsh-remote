import { createHash, randomUUID } from 'node:crypto'

import { mergeGapRecords } from './session-summary-gap.js'

const replyTypes = new Set(['text', 'image', 'file'])
const turnEvents = new Set(['turn/start', 'turn/end', 'step/start', 'step/end', 'llm/retry', 'llm/retry-started'])
const questionTool = 'ask_user_question'
const maxToolSummary = 180

/* 桌面桥实例标识只在内存里：同进程的直连与中继共用，重启（重新加载运行时）即变。 */
const processNonce = randomUUID()
const instances = new WeakMap()
let instanceCounter = 0

function instanceId(instance) {
	if (!instance || (typeof instance !== 'object' && typeof instance !== 'function')) return undefined
	let id = instances.get(instance)
	if (id === undefined) {
		instanceCounter += 1
		id = `${processNonce}:${instanceCounter}`
		instances.set(instance, id)
	}
	return id
}

/**
 * 续传 epoch：绑定桌面桥实例与快照会话标识（`header.id`、`createdAt`）。
 * 同桥同会话稳定，重启或换会话即变；无法确定身份时返回 undefined（不宣称支持续传）。
 */
export function followEpoch(instance, header) {
	const id = instanceId(instance)
	const sessionId = header?.id
	const createdAt = header?.createdAt
	if (id === undefined || typeof sessionId !== 'string' || !sessionId) return undefined
	if (!Number.isSafeInteger(createdAt) || createdAt < 0) return undefined
	return createHash('sha256').update(`${id}\u0000${sessionId}\u0000${createdAt}`).digest('hex').slice(0, 24)
}

function isSeq(value) {
	return Number.isSafeInteger(value) && value >= -1
}

/**
 * 原始快照窗口必须按序、无重号地覆盖 `sinceSeq + 1 … cursor` 的每个序号。
 * 任何非法原始序号（字符串、非安全整数等）都不再跳过，而是直接判为不可证明。
 * 返回后缀在**原始**窗口中的起始下标；`records.length` 表示空后缀。
 */
function suffixStart(records, sinceSeq, cursor) {
	if (!Array.isArray(records)) return
	let expected = sinceSeq + 1
	let start
	let previous
	for (let index = 0; index < records.length; index += 1) {
		const seq = records[index]?.event?.seq
		/* 原始事件序号必须是 >= 0 的安全整数；-1 只留给游标，-0 也必须拒绝。 */
		if (!Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0)) return
		if (previous !== undefined && seq <= previous) return
		previous = seq
		if (seq <= sinceSeq) {
			if (start !== undefined) return
			continue
		}
		if (start === undefined) {
			/* 后缀必须从 `sinceSeq + 1` 开始，窗口不得缺少这一段。 */
			if (seq !== expected) return
			start = index
		}
		if (seq > cursor || seq !== expected) return
		expected = seq + 1
	}
	if (expected !== cursor + 1) return
	return start ?? records.length
}

/**
 * 用同一张开流快照验证续传，并按**原始**窗口验证出的下标裁掉已应用的后缀。
 * 投影已在调用方按完整原始快照完成，投影与原始窗口逐项对齐，这里只做下标裁剪。
 */
function followSnapshot(item, selection, follow, compact, records) {
	if (!follow.versioned) return { records }
	const { epoch, cursor, resumable, asked, staleEpoch } = follow
	const gap = follow.versioned && selection.mode === 'summary' && selection.gapVersion === 1
	if (!resumable) return asked ? { records, extra: { reset: true } } : { records }
	const extra = { narwalFollow: { version: 1, epoch, compact: compact === true, ...(gap ? { gapVersion: 1 } : {}) } }
	if (!asked) return { records, extra }
	const sinceSeq = selection.sinceSeq
	const start = isSeq(sinceSeq) && sinceSeq <= cursor && !staleEpoch
		&& selection.sinceEpoch === epoch ? suffixStart(item.records, sinceSeq, cursor) : undefined
	/* 投影必须与原始窗口逐项对齐，否则无法用同一个下标安全裁剪。 */
	const proven = start !== undefined && records.length === item.records.length
	if (!proven) return { records, extra: { ...extra, reset: true } }
	return {
		records: records.slice(start),
		extra: { ...extra, resumedFrom: sinceSeq },
	}
}

/** epoch 先于投影核验：旧 epoch 的检查点一律取消 `resumeTurn` 回合资格。 */
function followState(item, selection, instance) {
	const versioned = selection?.followVersion === 1
	const epoch = versioned ? followEpoch(instance, item.header) : undefined
	const asked = Object.hasOwn(selection ?? {}, 'sinceSeq')
	const claimsResume = asked || Object.hasOwn(selection ?? {}, 'sinceEpoch')
	return {
		versioned, epoch, asked,
		cursor: item.cursor,
		resumable: epoch !== undefined && isSeq(item.cursor),
		staleEpoch: versioned && claimsResume && (epoch === undefined || selection?.sinceEpoch !== epoch),
	}
}

function visibleChunk(chunk) {
	if (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta') return true
	return chunk?.type === 'block-start' && ['text', 'reasoning'].includes(chunk.blockType)
		|| chunk?.type === 'block-end' && ['text', 'reasoning'].includes(chunk.block?.type)
}

export function transcriptRequest(args, modes) {
	const { narwalTranscript, ...hostArgs } = args
	return modes.includes(narwalTranscript?.mode) ? { selection: narwalTranscript, hostArgs } : undefined
}

function withData(record, data, type = record.event.type) {
	const { seq, time, ignorable, surfaceOp } = record.event
	return { type: record.type, event: { type, seq, time, ignorable, surfaceOp, data } }
}

function usageOf(data) {
	if (data.usage) return data.usage
	const record = data.stream?.findLast?.(entry => (entry?.chunk ?? entry)?.type === 'usage')
	return (record?.chunk ?? record)?.usage
}

function assistantMessage(record, mode) {
	const data = record.event.data
	const { turn, step, interrupted, message } = data
	const content = Array.isArray(message?.content) ? message.content : []
	const intermediate = content.some(part => part?.type === 'tool-call')
		|| Boolean(record.event.surfaceOp && record.event.surfaceOp !== 'append')
	let parts
	if (mode === 'process') {
		parts = content.filter(part => part?.type === 'reasoning' || (intermediate && part?.type === 'text'))
		if (!parts.length) return
	} else {
		parts = content.filter(part => {
			if (mode === 'live') return replyTypes.has(part?.type) || part?.type === 'reasoning'
			return !intermediate && replyTypes.has(part?.type)
		})
	}
	const { provider, model } = message?.source ?? {}
	const result = withData(record, {
		turn, step, interrupted, usage: usageOf(data),
		message: { id: message?.id, source: { provider, model }, content: parts },
	})
	return mode === 'live' && intermediate ? { ...result, processOnly: true } : result
}

function json(text) {
	if (typeof text !== 'string' || text.length > 64 * 1024) return
	try { return JSON.parse(text) } catch { /* Invalid tool content is not displayable. */ }
}

function questionCall(data) {
	if (data.name !== questionTool) return
	const args = typeof data.arguments === 'string' ? json(data.arguments) : data.arguments
	if (!Array.isArray(args?.questions)) return
	const questions = args.questions.map(question => ({
		id: question?.id, question: question?.question, header: question?.header,
		intent: question?.intent ? { kind: question.intent.kind } : undefined,
	}))
	return JSON.stringify({ questions })
}

function questionResult(data, native) {
	const result = native ? data.message : data
	const parts = result?.content
	if (!Array.isArray(parts) || parts.length !== 1 || parts[0]?.type !== 'text') return
	const payload = json(parts[0].text)
	if (!Array.isArray(payload?.answers) || payload.pending === true || result.isError === true) return
	const answers = payload.answers
	if (!answers.every(answer => typeof answer?.id === 'string' && Array.isArray(answer.selected)
		&& answer.selected.every(value => typeof value === 'string') && (answer.custom === undefined || typeof answer.custom === 'string'))) return
	const content = [{ type: 'text', text: JSON.stringify({ answers: answers.map(({ id, selected, custom }) => ({ id, selected, custom })) }) }]
	return native ? { message: { source: { callId: result.source?.callId }, content } } : { content }
}

/**
 * 可信调用身份：同一页/同一窗口里出现的 `tool/call` 名字优先于结果载荷形状。
 * `names` 记录每个 callId 的工具名，`calls` 只保留已确认的提问调用。
 */
function newQuestionState() {
	return { calls: new Set(), names: new Map(), strict: false }
}

function noteToolCall(record, state) {
	const { event } = record
	/* 移动端整体跳过 ignorable 记录；它们也不参与问答身份判定。 */
	if (event?.ignorable === true) return
	let callId
	let name
	if (event?.type === 'tool/call') {
		callId = event.data?.callId
		name = event.data?.name
	} else if (event?.type === 'tool/ptc-dispatch-start') {
		callId = event.data?.subCallId ?? event.data?.callId
		name = event.data?.name
	} else return
	if (typeof callId !== 'string' || typeof name !== 'string') return
	state.names.set(callId, name)
	if (name === questionTool) state.calls.add(callId)
}

function noteQuestionResult(record, state) {
	const { event } = record
	if (event?.ignorable === true) return
	if (event?.type !== 'tool/result') return
	if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return
	const callId = event.data?.message?.source?.callId ?? event.data?.callId
	if (typeof callId !== 'string') return
	/* 结果自带的工具名就是可信身份：只有提问工具直接保留，其它工具直接折叠。 */
	const resultName = event.data?.message?.source?.toolName ?? event.data?.name
	if (typeof resultName === 'string') {
		if (resultName !== questionTool) return
		state.names.set(callId, resultName)
		state.calls.add(callId)
		return
	}
	/*
	 * 已知调用身份永远优先：同页/同窗口里的普通工具即使返回同形 `answers`，
	 * 也不得凭载荷形状混入摘要。
	 */
	const known = state.names.get(callId)
	if (known !== undefined && known !== questionTool) return
	if (!questionResult(event.data, true)) return
	/* 翻页仍无法确认归属时必须折叠，不能凭形状把普通工具的正文当成答案。 */
	if (known === undefined && state.strict) return
	state.calls.add(callId)
}

function questionStateIn(records, identity) {
	const state = newQuestionState()
	state.strict = identity?.strict === true
	/* `session/page` 向前翻页查到的调用名先注入，再以同页调用身份覆盖。 */
	if (identity?.names instanceof Map) {
		for (const [callId, name] of identity.names) {
			if (typeof callId !== 'string' || typeof name !== 'string') continue
			state.names.set(callId, name)
			if (name === questionTool) state.calls.add(callId)
		}
	}
	/* 先收集整页调用身份，再判断结果，避免结果先于同页调用被误判。 */
	for (const record of records) noteToolCall(record, state)
	for (const record of records) noteQuestionResult(record, state)
	return state
}

/**
 * `session/page` 投影前找出形状像答案、但本页既无调用身份也无结果工具名的 callId。
 * 这些结果必须先向前翻页确认归属，查不到或不归属提问调用的只能折叠。
 */
export function pendingQuestionCallIds(records) {
	if (!Array.isArray(records)) return []
	const state = questionStateIn(records)
	const pending = []
	for (const record of records) {
		const event = record?.event
		if (event?.ignorable === true || event?.type !== 'tool/result') continue
		if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
		const callId = event.data?.message?.source?.callId ?? event.data?.callId
		if (typeof callId !== 'string' || state.names.has(callId)) continue
		const resultName = event.data?.message?.source?.toolName ?? event.data?.name
		if (typeof resultName === 'string') continue
		if (!questionResult(event.data, true) || pending.includes(callId)) continue
		pending.push(callId)
	}
	return pending
}

function toolRecord(record, mode, questionCalls) {
	const { type, data } = record.event
	const { turn, step } = data
	const native = type === 'tool/call' || type === 'tool/result'
	const call = type === 'tool/call' || type === 'tool/ptc-dispatch-start'
	const callId = data.message?.source?.callId ?? data.callId
	const isQuestion = native && !call ? questionCalls?.has(callId) : data.name === questionTool
	if (mode === 'summary' || !native) {
		let detail
		if (isQuestion) detail = call ? { arguments: questionCall(data) } : questionResult(data, native)
		return { ...withData(record, { turn, step, callId: data.callId, subCallId: data.subCallId, name: detail && data.name, ...detail }), processHidden: true }
	}
	if (call) {
		const args = json(data.arguments)
		const summary = args?.description || args?.command || args?.path || args?.file_path || args?.pattern || args?.query || args?.url || (args === undefined ? data.arguments : '')
		const preview = typeof summary === 'string' ? summary.slice(0, maxToolSummary) : ''
		return withData(record, {
			turn, step, callId: data.callId, name: data.name,
			arguments: mode === 'live' && data.name === questionTool ? questionCall(data) : JSON.stringify({ description: preview }),
		})
	}
	const error = typeof data.error === 'string' ? data.error : data.error?.message ?? data.error?.code
	return withData(record, {
		turn, step, callId: data.callId ?? data.message?.source?.callId,
		isError: data.message?.isError === true || data.isError === true || data.error != null,
		error: typeof error === 'string' ? error.slice(0, maxToolSummary) : undefined,
		...(mode === 'live' && isQuestion ? questionResult(data, true) : undefined),
	})
}

function projectRecord(record, mode, questionCalls) {
	const { type, seq, data = {} } = record.event ?? {}
	if (mode === 'process') {
		if (type === 'assistant/message') return assistantMessage(record, mode)
		if (type === 'tool/call' || type === 'tool/result') return toolRecord(record, mode)
		return
	}
	if (type === 'assistant/message') return assistantMessage(record, mode)
	if (type === 'assistant/attempt') return withData(record, { turn: data.turn, step: data.step, usage: usageOf(data) })
	if (type === 'deliverables/presented') return record
	if (type === 'user/message' && ['user', 'user-question-reply'].includes(data.source?.kind)) return record
	if (type === 'agent/inbox/spliced') return withData(record, { inserted: promptSources(data.inserted) })
	if (type === 'tool/call' || type === 'tool/result' || type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
		return toolRecord(record, mode, questionCalls) ?? { type: 'event', event: { seq } }
	}
	if (turnEvents.has(type)) {
		const { turn, step, reason } = data
		const result = withData(record, { turn, step, reason: reason && { kind: reason.kind } })
		return type === 'turn/end' && mode === 'summary' ? { ...result, processTurn: turn } : result
	}
	if (type === 'request/context' || type === 'request/header') {
		const { provider, model } = (type === 'request/header' ? data.header?.config : data) ?? {}
		return withData(record, type === 'request/header' ? { header: { config: { provider, model } } } : { provider, model })
	}
	// Keep the host's dense sequence and cursor while omitting unrelated event data.
	return { type: 'event', event: { seq } }
}

function promptSources(messages) {
	return Array.isArray(messages) ? messages.flatMap(message => (
		message?.source?.kind === 'user' ? [{ source: { kind: 'user', rpcId: message.source.rpcId } }] : []
	)) : undefined
}

export function projectTranscriptPage(page, { mode, turn, gapVersion, questionNames, questionStrict }) {
	if (!Array.isArray(page?.records)) return page
	const gap = mode === 'summary' && gapVersion === 1
	if (mode !== 'process') {
		const questionState = questionStateIn(page.records, { names: questionNames, strict: questionStrict })
		const records = page.records.map(record => projectRecord(record, 'summary', questionState.calls))
		return { ...page, records: gap ? mergeGapRecords(records) : records, ...(gap ? { gapVersion: 1 } : {}) }
	}
	const nextBeforeSeq = page.records[0]?.event?.seq
	const records = []
	let reachedStart = false
	for (const record of page.records) {
		const event = record.event
		if (event?.data?.turn !== turn) continue
		if (event.type === 'turn/start') reachedStart = true
		const projected = projectRecord(record, mode)
		if (projected) records.push(projected)
	}
	return { records, nextBeforeSeq, hasMore: page.hasMore === true && !reachedStart }
}

function isNonNegInt(value) {
	return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/**
 * 从原始快照窗口与活跃流提取当前运行回合的轻量步数进度（不含任何工具/思考正文）。
 * 仅在存在未结束回合时返回 `{ turn, stepCount }`（`stepCount` 为 1-based 步数，尚无 step 时为 0）；
 * 回合已结束或空闲时返回 undefined，保持快照零额外开销与完全向后兼容。
 */
export function activeTurnProgressOf(records, assistantStream) {
	const list = Array.isArray(records) ? records : []
	let boundaryIndex = -1
	let boundary
	for (let i = list.length - 1; i >= 0; i -= 1) {
		const event = list[i]?.event
		if (!event || event.ignorable === true) continue
		if (event.type === 'turn/start' || event.type === 'turn/end') {
			boundaryIndex = i
			boundary = event
			break
		}
	}
	const attempt = assistantStream?.activeAttempt
	const attemptTurn = isNonNegInt(attempt?.turn) ? attempt.turn : undefined
	let activeTurn
	if (boundary?.type === 'turn/start') {
		activeTurn = isNonNegInt(boundary.data?.turn) ? boundary.data.turn : attemptTurn
	} else if (boundary?.type === 'turn/end') {
		if (attemptTurn !== undefined && attemptTurn !== boundary.data?.turn) activeTurn = attemptTurn
	} else if (attemptTurn !== undefined) {
		activeTurn = attemptTurn
	} else {
		/* 长回合中 turn/start 可能已滚出窗口尾部：若窗口内存在未以 turn/end 结尾的回合事件，仍可恢复当前步数。 */
		for (let i = list.length - 1; i >= 0; i -= 1) {
			const event = list[i]?.event
			if (!event || event.ignorable === true) continue
			if (isNonNegInt(event.data?.turn) && isNonNegInt(event.data?.step)) {
				activeTurn = event.data.turn
				break
			}
		}
	}
	if (activeTurn === undefined) return undefined
	let maxStep = attemptTurn === activeTurn && isNonNegInt(attempt?.step) ? attempt.step : undefined
	const scanFrom = boundary?.type === 'turn/start' ? boundaryIndex : 0
	for (let i = scanFrom; i < list.length; i += 1) {
		const event = list[i]?.event
		if (!event || event.ignorable === true) continue
		if (event.data?.turn !== activeTurn) continue
		const step = event.data?.step
		if (isNonNegInt(step) && (maxStep === undefined || step > maxStep)) maxStep = step
	}
	return { turn: activeTurn, stepCount: maxStep === undefined ? 0 : maxStep + 1 }
}

export function transcriptFollower(selection, { instance, compact } = {}) {
	const { mode, resumeTurn } = selection ?? {}
	let detailedTurn
	let detailedAttempt
	let staleReset = false
	let questionState = newQuestionState()
	return item => {
		if (!item) return
		if (item?.type === 'snapshot') {
			const { records = [], assistantStream, projections } = item
			const follow = followState(item, selection, instance)
			const boundary = records.findLast(record => record.event?.type === 'turn/start' || record.event?.type === 'turn/end')?.event
			const activeProgress = activeTurnProgressOf(records, assistantStream)
			const activeTurn = activeProgress?.turn
			staleReset = follow.staleEpoch === true
			/* 旧 epoch 的快照不得按同回合号带出旧基线；新鲜打开（无 sinceSeq/resumeTurn）时直接附着当前运行回合。 */
			const canResume = mode === 'live' && !staleReset && Number.isSafeInteger(resumeTurn) && boundary?.type !== 'turn/end'
				&& (boundary?.data?.turn ?? assistantStream?.activeAttempt?.turn ?? activeTurn) === resumeTurn
			const canAttachFresh = mode === 'live' && !follow.asked && !staleReset && resumeTurn === undefined && activeTurn !== undefined
			detailedTurn = canResume ? resumeTurn : (canAttachFresh ? activeTurn : undefined)
			const activeAttempt = detailedTurn !== undefined && assistantStream?.activeAttempt?.turn === detailedTurn
				? assistantStream.activeAttempt : undefined
			detailedAttempt = activeAttempt?.attemptId
			questionState = questionStateIn(records)
			const { title, inbox } = projections?.values ?? {}
			const snapshot = {
				...item,
				records: records.map(record => projectRecord(record,
					detailedTurn !== undefined && record.event?.data?.turn === detailedTurn ? 'live' : 'summary', questionState.calls)),
				assistantStream: activeAttempt ? { ...assistantStream, activeAttempt: {
					...activeAttempt,
					stream: activeAttempt.stream?.filter(entry => entry?.type === 'text-chunks' || entry?.type === 'reasoning-chunks'
						|| visibleChunk(entry?.chunk ?? entry)),
				} } : undefined,
				projections: { asOfSeq: projections?.asOfSeq, values: {
					title, inbox: { 'next-turn': promptSources(inbox?.['next-turn']), 'next-step': promptSources(inbox?.['next-step']) },
				} },
				...(activeProgress ? { activeTurnProgress: activeProgress } : {}),
			}
			const followed = followSnapshot(item, selection, follow, compact, snapshot.records)
			const gap = followed.extra?.narwalFollow?.gapVersion === 1
			return { ...snapshot, records: gap ? mergeGapRecords(followed.records) : followed.records, ...followed.extra }
		}
		if (item.type === 'assistant-stream') {
			const frame = item.frame
			if (!frame) return
			if (frame.type === 'start') {
				detailedAttempt = detailedTurn !== undefined && frame.turn === detailedTurn ? frame.attemptId : undefined
				return detailedAttempt === undefined ? undefined : item
			}
			if (detailedAttempt === undefined || frame.attemptId !== detailedAttempt) return
			if (frame.type === 'end') { detailedAttempt = undefined; return item }
			if (frame.type === 'chunk' && visibleChunk(frame.chunk)) return item
			return
		}
		const { type, data } = item?.event ?? {}
		if (type === 'turn/start') { staleReset = false; detailedTurn = mode === 'live' ? data?.turn : undefined }
		else if (mode === 'live' && detailedTurn === undefined && !staleReset && isNonNegInt(data?.turn)
			&& (type === 'step/start' || type === 'assistant/attempt' || type === 'tool/call')) detailedTurn = data.turn
		const isDetailed = detailedTurn !== undefined && data?.turn === detailedTurn
		noteToolCall(item, questionState)
		noteQuestionResult(item, questionState)
		const result = projectRecord(item, isDetailed ? 'live' : 'summary', questionState.calls)
		if (type === 'turn/end') { questionState = newQuestionState(); detailedTurn = undefined; detailedAttempt = undefined; staleReset = false }
		return type === 'turn/start' && isDetailed ? { ...result, processLive: true } : result
	}
}
