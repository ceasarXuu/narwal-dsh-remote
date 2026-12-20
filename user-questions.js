import { randomUUID } from 'node:crypto'

const ENDPOINT = '$events/result'

function bridgeError(code, message) {
	return Object.assign(new Error(message), { code })
}

async function sendOutcome(connection, peer, clientId, eventId, outcome, signal) {
	const request = new Request(`http://narwal.local/api/${ENDPOINT}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: ENDPOINT, payload: { args: { clientId, eventId, outcome } } }),
		signal,
	})
	const response = await connection.fetch(request, peer)
	if (!response.ok) throw bridgeError('narwal/question-response', '桌面端未能接收回答')
	const { result } = await response.json()
	if (!result?.ok) throw bridgeError(result?.error?.code ?? 'narwal/question-response', result?.error?.message ?? '桌面端未能接收回答')
}

function validateAnswer(questions, answer) {
	if (!Array.isArray(answer?.answers) || answer.answers.length !== questions.length) return false
	const byId = new Map(answer.answers.map(item => [item?.id, item]))
	return questions.every(question => {
		const item = byId.get(question.id)
		if (!Array.isArray(item?.selected) || new Set(item.selected).size !== item.selected.length) return false
		if (item.custom !== undefined && (typeof item.custom !== 'string' || item.custom.trim() === '' || item.custom.length > 8000)) return false
		if (!question.multiSelect && item.selected.length + Number(item.custom !== undefined) > 1) return false
		return item.selected.every(label => question.options?.some(option => option.label === label))
	})
}

function allowedApprovalLabels(question) {
	const labels = new Set()
	const intent = question?.intent
	if (intent && typeof intent === 'object') {
		for (const candidate of [
			intent.approve,
			intent.reject,
			intent.remember?.approve,
			intent.remember?.reject,
		]) {
			if (typeof candidate === 'string' && candidate.length > 0) labels.add(candidate)
		}
	}
	if (Array.isArray(question?.options)) {
		for (const option of question.options) {
			if (typeof option?.label === 'string' && option.label.length > 0) labels.add(option.label)
		}
	}
	return labels
}

function validateApprovalAnswer(questions, answer) {
	if (!Array.isArray(answer?.answers) || answer.answers.length !== questions.length) return false
	const byId = new Map()
	for (const item of answer.answers) {
		if (!item || typeof item !== 'object' || typeof item.id !== 'string' || byId.has(item.id)) return false
		byId.set(item.id, item)
	}
	return questions.every(question => {
		const item = byId.get(question.id)
		if (!item) return false
		if (item.custom !== undefined) return false
		if (!Array.isArray(item.selected) || new Set(item.selected).size !== item.selected.length) return false
		if (!question.multiSelect && item.selected.length > 1) return false
		if (question.intent?.kind === 'approval' && item.selected.length === 0) return false
		const allowed = allowedApprovalLabels(question)
		return item.selected.every(label => typeof label === 'string' && allowed.has(label))
	})
}

export function openQuestionEvents(gateway, connection, device) {
	if (!device.peer || device.tokenId === 'relay' || !gateway?.wireStream?.open || !connection?.fetch) {
		throw bridgeError('narwal/questions-unavailable', '当前连接不支持实时 Agent 提问')
	}
	if (device.userQuestions) throw bridgeError('narwal/question-stream-exists', '提问订阅已打开')
	const controller = new AbortController()
	const pending = new Map()
	let clientId
	const subscriptions = {
		async answer(eventId, answer) {
			const row = pending.get(eventId)
			if (!clientId || !row || row.kind !== 'question' || row.submitting) return false
			if (!validateAnswer(row.questions, answer)) throw bridgeError('narwal/question-answer-invalid', '回答与原问题不匹配')
			row.submitting = true
			try {
				const value = { answers: answer.answers.map(({ id, selected, custom }) => ({ id, selected, custom })) }
				await sendOutcome(connection, device.peer, clientId, eventId, { kind: 'result', value }, controller.signal)
				pending.delete(eventId)
				return true
			} finally {
				row.submitting = false
			}
		},
		async answerApproval(eventId, args) {
			const row = pending.get(eventId)
			if (!clientId || !row || row.submitting) return false
			if (row.kind === 'tool-approval') {
				const decision = args?.decision
				if (decision !== 'allowed-once' && decision !== 'rejected') {
					throw bridgeError('narwal/approval-invalid', '无效的工具审批决定')
				}
				row.submitting = true
				try {
					await sendOutcome(connection, device.peer, clientId, eventId, { kind: 'result', value: decision }, controller.signal)
					pending.delete(eventId)
					return true
				} finally {
					row.submitting = false
				}
			}
			if (row.kind === 'question-approval') {
				const answer = args?.answer
				if (!validateApprovalAnswer(row.questions, answer)) {
					throw bridgeError('narwal/approval-invalid', '审批回答与原请求不匹配')
				}
				row.submitting = true
				try {
					const value = { answers: answer.answers.map(({ id, selected }) => ({ id, selected })) }
					await sendOutcome(connection, device.peer, clientId, eventId, { kind: 'result', value }, controller.signal)
					pending.delete(eventId)
					return true
				} finally {
					row.submitting = false
				}
			}
			return false
		},
	}
	device.userQuestions = subscriptions
	function dispose() {
		if (device.userQuestions === subscriptions) device.userQuestions = undefined
		pending.clear()
		controller.abort()
	}
	return {
		dispose,
		async *[Symbol.asyncIterator]() {
			const noUplink = (async function* () {})()
			try {
				const source = await gateway.wireStream.open('$events', { args: {} }, noUplink, device.peer, controller.signal)
				for await (const frame of source) {
					if (frame.type === 'ready') {
						clientId = frame.clientId
						yield { type: 'ready' }
					} else if (frame.type === 'cancel' && pending.delete(frame.eventId)) {
						yield { type: 'cancel', eventId: frame.eventId }
					} else if (frame.type === 'waterfall' && clientId) {
						if (frame.event === 'approval/request') {
							const { toolName, callId, reason, displayReason } = frame.request ?? {}
							if (typeof toolName !== 'string' || toolName.trim() === '') {
								await sendOutcome(connection, device.peer, clientId, frame.eventId, { kind: 'next' }, controller.signal)
								continue
							}
							pending.set(frame.eventId, { kind: 'tool-approval', toolName, callId, reason, displayReason, submitting: false })
							yield { type: 'approval', eventId: frame.eventId, sessionId: frame.agentId, callId, toolName, reason, displayReason }
							continue
						}
						if (frame.event === 'user-questions/request') {
							const questions = frame.request?.questions
							if (!Array.isArray(questions) || questions.length === 0) {
								await sendOutcome(connection, device.peer, clientId, frame.eventId, { kind: 'next' }, controller.signal)
								continue
							}
							if (questions.some(question => question?.intent?.kind === 'approval')) {
								pending.set(frame.eventId, { kind: 'question-approval', questions, submitting: false })
								yield { type: 'approval-question', eventId: frame.eventId, sessionId: frame.agentId, callId: frame.request.wait?.callId, questions }
								continue
							}
							pending.set(frame.eventId, { kind: 'question', questions, submitting: false })
							yield { type: 'question', eventId: frame.eventId, sessionId: frame.agentId, callId: frame.request.wait?.callId, questions }
							continue
						}
						// Let DSH handle all other waterfalls.
						await sendOutcome(connection, device.peer, clientId, frame.eventId, { kind: 'next' }, controller.signal)
					}
				}
			} finally {
				dispose()
			}
		},
	}
}

export function answerUserQuestion(device, args) {
	return device.userQuestions?.answer(args.eventId, args.answer) ?? false
}

export function answerToolApproval(device, args) {
	return device?.userQuestions?.answerApproval?.(args?.eventId, args) ?? false
}

export function watchPendingQuestions(gateway, notify) {
	let timer
	const read = () => {
		try {
			return new Set(gateway.getPendingRemoteEvents()
				.filter(row => (row.event === 'user-questions/request' || row.event === 'approval/request') && typeof row.agentId === 'string')
				.map(row => row.agentId))
		} catch {
			return null
		}
	}
	return (enabled) => {
		if (!enabled) {
			clearInterval(timer)
			timer = undefined
			return
		}
		if (timer || typeof gateway?.getPendingRemoteEvents !== 'function') return
		// Observe the host's outstanding requests without opening an answering waterfall.
		let seen = read()
		timer = setInterval(() => {
			const pending = read()
			if (!pending) return
			if (seen) {
				for (const sessionId of pending) if (!seen.has(sessionId)) notify(sessionId)
			}
			seen = pending
		}, 1000)
		timer.unref()
	}
}
