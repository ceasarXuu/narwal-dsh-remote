import { READ_ALOUD_METHODS, READ_ALOUD_STREAM_METHOD, invokeReadAloud, openReadAloudStream } from './read-aloud.js'
import { CODE_REVIEW_METHODS, handleCodeReviewRpc } from './code-review.js'
import { TIMELINE_METHODS, handleTimelineRpc } from './timeline.js'
import { SIDE_CHAT_METHODS, invokeSideChatRpc } from './side-chat.js'
import { readApiBalances } from './api-balances.js'
import { invokeArtifactDownload } from './artifact-downloads.js'
import { dshUpgradeError, invokeSessionPageCompat, invokeSessionSearchCompat, isMethodNotFoundError, MIN_DSH_VERSION } from './dsh-compat.js'
import { readGitHubProjects, readWorkspaceBranches } from './github-projects.js'
import { REMOTE_TERMINAL_METHODS } from './remote-terminal.js'
import { listDesktopDirectory } from './workspace-fs.js'
import { LIVE_ACTIVITY_METHODS } from './live-activities.js'
import { billingUnavailable, isBillingCode } from './relay-billing.js'
import {
	artifactReadMeter, assertBusinessAccessAsync, chargeMaidAvatarRelay, chargeReadAloudRelay, chargeTerminalRelayStrict, contentBytes,
	ensureBillingSynced, isRelayTransport, legacyAttachmentMeter, relayBusinessBypass,
} from './relay-billing-transfer.js'
import { prepareBillingRoute } from './relay-billing-route.js'
import { invokeLocalWeb, LOCAL_WEB_METHODS } from './local-web.js?websocket-preview'
import { MAID_COMPANION_METHODS, invokeMaidCompanion, readMaidReadiness } from './maid-companion.js?profile'
import { readSessionSummaries } from './session-summaries.js'
import { sessionControlFilter } from './session-control-filter.js'
import { createStreamCompactor } from './session-stream-compact.js'
import { createSummaryGapMerger } from './session-summary-gap.js'
import { pendingQuestionCallIds, projectTranscriptPage, transcriptFollower, transcriptRequest } from './session-transcript.js'
import { readWorkspaceExpansion } from './workspace-expansion.js'
import { workspaceFollowFilter } from './workspace-follow-revision.js'
import { getPluginUiLists, guardPluginManagerCall, readPluginDetailFile } from './plugin-manager-bridge.js'
import { answerToolApproval, answerUserQuestion } from './user-questions.js?event-result-args'

function streamLog(event, details) {
	try {
		const line = `${new Date().toISOString()} STREAM ${event} :: ${JSON.stringify(details)}\n`
		import('node:fs').then((fs) => fs.appendFileSync('/tmp/narwal-stream.log', line)).catch(() => {})
	} catch { }
}
const ARTIFACT_RPC_TIMEOUT_MS = 8000
/* 摘要分页最多向前翻 4 页来找问答调用身份；查不到就按无法确认折叠。 */
const QUESTION_LOOKBACK_PAGES = 4

/** A unary artifact RPC is cancelled when its secure socket closes. */
function artifactRequest(device) {
	const controller = new AbortController()
	const onClose = () => controller.abort()
	try { device?.socket?.once?.('close', onClose) } catch { /* not an EventEmitter */ }
	return {
		signal: controller.signal,
		deadline: Date.now() + ARTIFACT_RPC_TIMEOUT_MS,
		done() {
			try { device?.socket?.off?.('close', onClose) } catch { /* not an EventEmitter */ }
		},
	}
}

/**
 * 仅摘要分页需要：向前翻有限页，为形状像答案的结果找回真实 `tool/call` 工具名。
 * 只有翻到的调用才算证明；查不到的结果由 `questionStrict` 折叠。
 */
async function questionNamesBefore(bridge, device, transcript, page, pending) {
	const names = new Map()
	const remaining = new Set(pending)
	let beforeSeq = page.records[0]?.event?.seq
	for (let depth = 0; depth < QUESTION_LOOKBACK_PAGES && remaining.size > 0; depth += 1) {
		if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 0) break
		const args = { ...transcript.hostArgs, request: { ...transcript.hostArgs?.request, beforeSeq } }
		let older
		try {
			older = await invokeSessionPageCompat(bridge, device.peer, args)
		} catch { break }
		const records = Array.isArray(older?.records) ? older.records : []
		for (const record of records) {
			const event = record?.event
			if (event?.type !== 'tool/call' || typeof event.data?.name !== 'string') continue
			const callId = event.data?.callId
			if (!remaining.delete(callId)) continue
			names.set(callId, event.data.name)
		}
		const oldest = records[0]?.event?.seq
		if (!Number.isSafeInteger(oldest) || oldest <= 0 || oldest >= beforeSeq) break
		beforeSeq = oldest
	}
	return names
}

/** 摘要页投影：只有出现待确认 `callId` 且本页不是会话起点时才额外翻页。 */
function projectSummaryPage(bridge, device, transcript, page) {
	const { selection } = transcript
	const pending = pendingQuestionCallIds(page?.records)
	if (pending.length === 0) return projectTranscriptPage(page, selection)
	const startSeq = page.records[0]?.event?.seq
	if (!Number.isSafeInteger(startSeq) || startSeq <= 0) return projectTranscriptPage(page, { ...selection, questionStrict: true })
	return questionNamesBefore(bridge, device, transcript, page, pending).then(questionNames =>
		projectTranscriptPage(page, { ...selection, questionNames, questionStrict: true }))
}

/**
 * DSH 0.2.3-alpha.4 将 `session/modelCatalog` 迁移至 `models/catalog`（modelController）。
 * 运行时探测优先路由并在未知方法错误时自动回退，两端都不存在时返回 `narwal/dsh-upgrade-required`。
 */
async function invokeModelCatalogCompat(bridge, device, args) {
	const hasModelController = Boolean(bridge.ctx?.get?.('modelController'))
	const primary = hasModelController
		? { namespace: 'models', method: 'catalog' }
		: { namespace: 'session', method: 'modelCatalog' }
	const fallback = hasModelController
		? { namespace: 'session', method: 'modelCatalog' }
		: { namespace: 'models', method: 'catalog' }
	try {
		return await bridge.deps.invoke({ ...primary, args, peer: device.peer })
	} catch (firstError) {
		if (!isMethodNotFoundError(firstError)) throw firstError
		try {
			return await bridge.deps.invoke({ ...fallback, args, peer: device.peer })
		} catch (secondError) {
			if (isMethodNotFoundError(secondError)) {
				const err = dshUpgradeError('modelCatalog', bridge.dshVersion)
				throw Object.assign(new Error(err.message), err)
			}
			throw secondError
		}
	}
}

export function handleDeviceFrame(bridge, device, text) {
	if (bridge.stopping || device.disposed) return
	let request
	try {
		request = device.transport ? text : JSON.parse(text)
	} catch {
		bridge.send(device, { event: 'narwal/protocol', payload: 'frame is not JSON' })
		return
	}
	const id = typeof request?.id === 'string' && request.id.length <= 256 ? request.id : ''
	if (request?.unsubscribe === true && id) {
		if (!device.active) return
		if (!device.transport) streamLog('unsub', { sessionId: device.sessionId, id })
		const task = device.streams.get(id)
		if (task) {
			device.streams.delete(id)
			task.markUnsubscribed?.()
			bridge.disposeStream(device, id, task)
			task.compactor?.cancel()
			task.gap?.cancel()
			bridge.send(device, { id, done: true })
		} else if ((/^s|^i/.test(id) || device.pendingReadAloud?.has(id)) && typeof request?.id === 'string' && device.pendingUnsub.add(id)) {
			/* runStream 的 subscribe 若在展开中:未登记完成也提前记录,以免泄漏 */
			bridge.send(device, { id, done: true })
		}
		return
	}
	const ns = typeof request?.ns === 'string' ? request.ns : ''
	const method = typeof request?.method === 'string' ? request.method : ''
	if (!id || !ns || !method) {
		bridge.send(device, { event: 'narwal/protocol', payload: 'id/ns/method required' })
		return
	}
	const args = (request?.args && typeof request.args === 'object') ? request.args : {}
	if (ns === 'narwal' && method === 'setActive' && request?.stream !== true) {
		bridge.setDeviceActive(device, id, args.active, args.lazyAvatar === true)
		return
	}
	if (ns === 'narwal' && (LIVE_ACTIVITY_METHODS.has(method) || method === 'setPushSink')
		&& request?.stream !== true) {
		const reply = value => bridge.send(device, { id, ok: true, value }, { unary: true, compress: false })
		void Promise.resolve().then(() => bridge.push?.handle(device, method, args) ?? false)
			.then(reply, () => reply(false))
		return
	}
	if (ns === 'narwal' && method === 'setPushPresence' && request?.stream !== true) {
		device.pushForeground = args.foreground === true
		device.focusedSessionId = device.pushForeground && typeof args.focusedSessionId === 'string' && args.focusedSessionId.trim()
			? args.focusedSessionId.trim().slice(0, 512)
			: null
		device.pushPresenceAt = Date.now()
		bridge.send(
			device,
			{ id, ok: true, value: { foreground: device.pushForeground, focusedSessionId: device.focusedSessionId } },
			{ unary: true, compress: false },
		)
		return
	}
	if (((ns === 'narwal' && (method === 'billing.prepareRoute' || method === 'prepareRoute'))
		|| (ns === 'narwal.billing' && method === 'prepareRoute')) && request?.stream !== true) {
		const sendDirect = frame => {
			if (!bridge.stopping && !device.disposed) bridge.send(device, frame, { unary: true, compress: false })
		}
		if (bridge.hostIncompatible === true) {
			sendDirect({ id, ok: false, error: dshUpgradeError('core', bridge.dshVersion) })
			return
		}
		// 一次性 Claim 只接受已认证的 LAN/Tailscale 直连（即使该桌面当前未被手机选中）；Relay 转发不能替手机登记路由。
		if (!device.transport || device.transport === 'relay') {
			sendDirect({ id, ok: false, error: { code: 'narwal/billing-update-required', message: '请在桌面直连通道完成 Relay 开通。' } })
			return
		}
		void prepareBillingRoute(bridge.relayV2, device.tokenId, args).then(value => {
			sendDirect({ id, ok: true, value })
		}).catch(error => {
			const known = typeof error?.code === 'string' && error.code.startsWith('narwal/')
			sendDirect({ id, ok: false, error: { code: known ? error.code : 'narwal/billing-unavailable',
				message: error?.message ?? 'Relay 路由准备失败。', details: error?.details ?? {} } })
		})
		return
	}
	if (ns === 'narwal' && method === 'revokeWatchCompanion' && request?.stream !== true) {
		const sendDirect = frame => {
			if (!bridge.stopping && !device.disposed) bridge.send(device, frame, { unary: true, compress: false })
		}
		if (!device.transport || !device.peer || !device.tokenId || device.tokenId === 'relay') {
			sendDirect({ id, ok: false, error: { code: 'narwal/watch-companion-e2ee-required', message: 'Watch companion requires an encrypted paired phone connection.' } })
			return
		}
		if (!bridge.watchCompanion) {
			sendDirect({ id, ok: false, error: { code: 'narwal/watch-companion-unavailable', message: 'Watch companion is unavailable.' } })
			return
		}
		void bridge.watchCompanion.revoke(device.tokenId).then(value => {
			sendDirect({ id, ok: true, value })
		}).catch(error => {
			const code = typeof error?.code === 'string' && error.code.startsWith('narwal/watch-companion-')
				? error.code
				: 'narwal/watch-companion-failed'
			sendDirect({ id, ok: false, error: { code, message: error?.message ?? 'Watch companion revoke failed.' } })
		})
		return
	}
	if (!device.active) {
		bridge.send(device, { id, ok: false, error: { code: 'narwal/device-inactive', message: 'Desktop is not selected' } }, { unary: request?.stream !== true })
		return
	}
	const revision = device.activityRevision
	const entryConn = bridge.billing?.connection?.(device.tokenId) ?? null
	const isStillCurrent = () => {
		if (bridge.stopping || device.disposed || !device.active || device.activityRevision !== revision) return false
		if (!entryConn) return true
		const nowConn = bridge.billing?.connection?.(device.tokenId) ?? null
		return Boolean(nowConn && nowConn.routeId === entryConn.routeId && nowConn.connectionGen === entryConn.connectionGen)
	}
	const blocked = relayBusinessBypass(bridge, device, ns, method, args)
	if (blocked) {
		bridge.send(device, { id, ok: false, error: blocked }, { unary: true })
		return
	}
	const sendResult = frame => {
		if (device.activityRevision === revision) bridge.send(device, frame, { unary: true })
	}
	if (bridge.hostIncompatible === true) {
		sendResult({ id, ok: false, error: dshUpgradeError('core', bridge.dshVersion) })
		return
	}
	if (request?.stream === true) {
		void runStream(bridge, device, id, ns, method, args, revision)
		return
	}
	if (ns === 'narwal' && method === 'getTrafficUsage') {
		bridge.send(device, { id, ok: true, value: bridge.traffic.snapshot() }, { meter: false, unary: true })
		return
	}
	if (ns === 'narwal' && method === 'getWorkspaceExpansion') {
		sendResult({ id, ok: true, value: readWorkspaceExpansion(bridge) })
		return
	}
	if (ns === 'narwal' && method === 'getPluginUiLists') {
		void getPluginUiLists(bridge).then(value => {
			sendResult({ id, ok: true, value })
		}).catch(error => {
			sendResult({
				id,
				ok: false,
				error: {
					code: error?.code ?? 'narwal/plugin-ui-lists-failed',
					message: error?.message ?? String(error),
					details: error?.details ?? {},
				},
			})
		})
		return
	}
	if (ns === 'narwal' && method === 'readPluginDetailFile') {
		void readPluginDetailFile(bridge, args, device).then(value => {
			sendResult({ id, ok: true, value })
		}).catch(error => {
			sendResult({
				id,
				ok: false,
				error: {
					code: typeof error?.code === 'string' ? error.code : 'narwal/detail-file-unavailable',
					message: error?.message ?? String(error),
					details: error?.details ?? {},
				},
			})
		})
		return
	}
	if (ns === 'narwal' && method === 'watchCompanion') {
		if (!device.transport || !device.peer || !device.tokenId || device.tokenId === 'relay') {
			sendResult({ id, ok: false, error: { code: 'narwal/watch-companion-e2ee-required', message: 'Watch companion requires an encrypted paired phone connection.' } })
			return
		}
		if (!bridge.watchCompanion) {
			sendResult({ id, ok: false, error: { code: 'narwal/watch-companion-unavailable', message: 'Watch companion is unavailable.' } })
			return
		}
		void bridge.watchCompanion.provision(device.tokenId, args).then(value => {
			sendResult({ id, ok: true, value })
		}).catch(error => {
			const code = typeof error?.code === 'string' && error.code.startsWith('narwal/watch-companion-')
				? error.code
				: 'narwal/watch-companion-failed'
			sendResult({ id, ok: false, error: { code, message: error?.message ?? 'Watch companion request failed.' } })
		})
		return
	}
	if (ns === 'narwal' && method === 'getWorkspaceBranches') {
		void readWorkspaceBranches(bridge.ctx).then(value => {
			sendResult({ id, ok: true, value })
		}).catch(() => {
			sendResult({ id, ok: true, value: { branches: {} } })
		})
		return
	}
	if (ns === 'narwal' && method === 'listDirectory') {
		if (!device.transport || !device.peer) {
			sendResult({
				id,
				ok: false,
				error: { code: 'narwal/fs-e2ee-required', message: '浏览电脑目录仅支持端到端加密连接。' },
			})
			return
		}
		void listDesktopDirectory(args).then(value => {
			sendResult({ id, ok: true, value })
		}).catch(error => {
			const code = typeof error?.code === 'string' && error.code.startsWith('narwal/fs-')
				? error.code
				: 'narwal/fs-unavailable'
			sendResult({ id, ok: false, error: { code, message: error?.message ?? '无法读取电脑目录。' } })
		})
		return
	}
	if (ns === 'narwal' && REMOTE_TERMINAL_METHODS.has(method)) {
		if (!device.transport || !device.peer) {
			sendResult({
				id,
				ok: false,
				error: { code: 'narwal/remote-terminal-e2ee-required', message: '远程终端仅支持端到端加密连接，请重新加密配对。' },
			})
			return
		}
		if (method === 'subscribeRemoteTerminal' || method === 'unsubscribeRemoteTerminal') {
			const subId = typeof args?.terminalId === 'string' && args.terminalId ? args.terminalId : ''
			device.explicitTerminalSubs = true
			if (subId) {
				const subs = device.terminalSubscriptions instanceof Map
					? device.terminalSubscriptions
					: (device.terminalSubscriptions = new Map())
				if (method === 'subscribeRemoteTerminal') {
					const state = bridge.remoteTerminal.subscriptionState?.(subId) ?? {
						seq: bridge.remoteTerminal.currentSeq?.(subId) ?? 0,
						createdAt: null,
						dormant: false,
					}
					subs.set(subId, { minSeq: state.seq, createdAt: state.createdAt ?? null })
					void bridge.remoteTerminal.notifyRemoteViewersChanged?.(subId)?.catch?.(() => {})
					sendResult({
						id,
						ok: true,
						value: { ok: true, seq: state.seq, createdAt: state.createdAt ?? null, dormant: state.dormant === true },
					})
					return
				}
				subs.delete(subId)
				const epochs = (device.terminalUnsubEpochs ??= new Map())
				epochs.set(subId, (epochs.get(subId) ?? 0) + 1)
				const queue = device._terminalRelayQueues?.get(subId)
				if (queue) {
					queue.items.length = 0
					device._terminalRelayQueues.delete(subId)
				}
				void bridge.remoteTerminal.notifyRemoteViewersChanged?.(subId)?.catch?.(() => {})
			}
			sendResult({ id, ok: true, value: { ok: true } })
			return
		}
		if (typeof bridge.ctx?.get?.('subprocess')?.spawnTerminal !== 'function') {
			sendResult({ id, ok: false, error: dshUpgradeError('remoteTerminal', bridge.dshVersion) })
			return
		}
		if (method === 'openRemoteTerminal' && args?.explicitSub === true) {
			device.explicitTerminalSubs = true
		}
		const BILLABLE_TERMINAL_METHODS = new Set(['openRemoteTerminal', 'runRemoteTerminalResume', 'readRemoteTerminal', 'writeRemoteTerminal'])
		const rpcOpts = { isCancelled: () => !isStillCurrent(), requireCommercial: true }
		const reqTid = typeof args?.terminalId === 'string' ? args.terminalId : ''
		const unsubEpochAtStart = reqTid ? (device.terminalUnsubEpochs?.get(reqTid) ?? 0) : 0
		const executeTerminalRpc = async () => {
			if (BILLABLE_TERMINAL_METHODS.has(method) && isRelayTransport(device)) {
				const billing = await assertBusinessAccessAsync(bridge, device, { requireCommercial: true })
				if (!isStillCurrent()) return
				const reqBytes = method === 'writeRemoteTerminal' && typeof args?.data === 'string'
					? Math.max(1, Buffer.byteLength(args.data, 'utf8'))
					: 1
				billing?.assertQuota(device.tokenId, reqBytes)
				if (method === 'writeRemoteTerminal' && typeof args?.data === 'string' && args.data.length > 0) {
					await chargeTerminalRelayStrict(bridge, device, 'up', Buffer.byteLength(args.data, 'utf8'), rpcOpts)
				}
			}
			if (!isStillCurrent()) return
			const value = await bridge.remoteTerminal.invoke(method, args, rpcOpts)
			if (!isStillCurrent()) return
			if (method === 'openRemoteTerminal' || method === 'readRemoteTerminal' || method === 'runRemoteTerminalResume') {
				const subscribedId = value?.terminal?.id ?? args?.terminalId
				if (typeof subscribedId === 'string' && subscribedId) {
					const epochUnchanged = (device.terminalUnsubEpochs?.get(subscribedId) ?? 0) === unsubEpochAtStart
					if (!device.explicitTerminalSubs && epochUnchanged) {
						if (device.terminalSubscriptions instanceof Map) {
							const prev = device.terminalSubscriptions.get(subscribedId)
							const prevSeq = typeof prev === 'number' ? prev : prev?.minSeq
							const boundary = typeof value?.latestSeq === 'number' ? value.latestSeq : 0
							const createdAt = value?.terminal?.createdAt ?? null
							device.terminalSubscriptions.set(subscribedId, {
								minSeq: prevSeq !== undefined ? Math.max(prevSeq, boundary) : boundary,
								createdAt,
							})
						} else if (device.terminalSubscriptions instanceof Set) {
							device.terminalSubscriptions.add(subscribedId)
						}
						void bridge.remoteTerminal.notifyRemoteViewersChanged?.(subscribedId)?.catch?.(() => {})
					} else if (method === 'readRemoteTerminal' && device.terminalSubscriptions instanceof Map
						&& device.terminalSubscriptions.has(subscribedId)) {
						const cur = device.terminalSubscriptions.get(subscribedId)
						const curMin = typeof cur === 'number' ? cur : cur?.minSeq
						const curCreatedAt = typeof cur === 'object' && cur !== null ? cur.createdAt : null
						const nextCreatedAt = value?.terminal?.createdAt ?? null
						const revivedDifferentInstance = curMin === 0
							&& (!curCreatedAt || (nextCreatedAt && String(curCreatedAt) !== String(nextCreatedAt)))
						if (revivedDifferentInstance && typeof value?.latestSeq === 'number') {
							device.terminalSubscriptions.set(subscribedId, {
								minSeq: value.latestSeq,
								createdAt: nextCreatedAt,
							})
						}
					}
				}
			} else if (method === 'closeRemoteTerminal' && typeof args?.terminalId === 'string') {
				for (const d of bridge.devices.values()) {
					d.terminalSubscriptions?.delete(args.terminalId)
					const queue = d._terminalRelayQueues?.get(args.terminalId)
					if (queue) {
						queue.items.length = 0
						d._terminalRelayQueues.delete(args.terminalId)
					}
				}
			}
			if (method === 'readRemoteTerminal' && isRelayTransport(device) && Array.isArray(value?.chunks)) {
				let downBytes = 0
				for (const chunk of value.chunks) {
					if (typeof chunk?.data === 'string') downBytes += Buffer.byteLength(chunk.data, 'utf8')
				}
				if (downBytes > 0) {
					await chargeTerminalRelayStrict(bridge, device, 'down', downBytes, rpcOpts)
				}
			}
			if (!isStillCurrent()) return
			sendResult({ id, ok: true, value })
		}
		let task
		if (method === 'writeRemoteTerminal') {
			// 先按终端 ID 串行排队再计费/写 PTY，保证先输入的正文不会在后输入的 Return 之后才落到 PTY（R7-04）。
			device._terminalWriteQueues ??= new Map()
			const queueKey = typeof args?.terminalId === 'string' && args.terminalId
				? args.terminalId
				: (typeof args?.id === 'string' && args.id ? args.id : '__default__')
			let queue = device._terminalWriteQueues.get(queueKey)
			if (!queue) {
				queue = { tail: Promise.resolve(), pending: 0, abortedError: null }
				device._terminalWriteQueues.set(queueKey, queue)
			}
			queue.pending += 1
			const next = queue.tail.then(async () => {
				try {
					if (queue.abortedError) throw queue.abortedError
					await executeTerminalRpc()
				} catch (error) {
					if (queue.pending > 1 && !queue.abortedError) queue.abortedError = error
					throw error
				} finally {
					queue.pending -= 1
					if (queue.pending === 0) {
						queue.abortedError = null
						device._terminalWriteQueues?.delete(queueKey)
					}
				}
			})
			queue.tail = next.catch(() => {})
			task = next
		} else {
			task = executeTerminalRpc()
		}
		void task.catch(error => {
			const code = typeof error?.code === 'string' && (error.code.startsWith('narwal/remote-terminal-') || isBillingCode(error.code))
				? error.code
				: 'narwal/remote-terminal-failed'
			sendResult({ id, ok: false, error: { code, message: error?.message ?? '远程终端操作失败。', details: error?.details ?? {} } })
		})
		return
	}
	if (ns === 'narwal' && LOCAL_WEB_METHODS.has(method)) {
		void invokeLocalWeb(bridge, device, method, args, id).then(value => {
			if (Buffer.isBuffer(value?.wire)) {
				if (device.activityRevision === revision) bridge.send(device, { id, wire: value.wire }, { unary: true })
			} else sendResult({ id, ok: true, value })
		}).catch(error => {
			const known = typeof error?.code === 'string' && (error.code.startsWith('narwal/local-web-') || isBillingCode(error.code))
			sendResult({ id, ok: false, error: known ? { code: error.code, message: error.message, details: error.details ?? {} }
				: { code: 'narwal/local-web-unavailable', message: '桌面本机网页暂时无法访问。' } })
		})
		return
	}
	if (ns === 'narwal' && (method === 'getArtifact' || method === 'readArtifact')) {
		if (!device.transport || !device.peer) {
			sendResult({ id, ok: false, error: { code: 'narwal/artifact-unavailable', message: '请使用加密配对后下载文件。' } })
			return
		}
		const request = artifactRequest(device)
		const meter = artifactReadMeter(bridge, device, method, args)
		void (async () => {
			try {
				const value = await invokeArtifactDownload(bridge.ctx, method, args, bridge.artifacts?.thumbnails, request, {
					...(meter ? { beforeRead: bytes => meter.reserve(bytes) } : {}),
					resolveTerminalCwd: termId => bridge.remoteTerminal?.getCwd?.(termId),
				})
				await meter?.settle(contentBytes(value))
				sendResult({ id, ok: true, value })
			} catch (error) {
				// 读取失败也必须归还未使用的预约，否则额度会被一个坏引用永久占住。
				await meter?.release().catch(() => {})
				throw error
			} finally {
				request.done()
			}
		})().catch(error => {
			sendResult({ id, ok: false, error: { code: error.code, message: error.message, details: error.details } })
		})
		return
	}

	/* 旧 `session.attachment` 原图入口走通用 RPC：Relay 上必须补上满额门禁与正文计量。 */
	if (ns === 'session' && method === 'attachment') {
		let meter
		try { meter = legacyAttachmentMeter(bridge, device) } catch (error) {
			sendResult({ id, ok: false, error: { code: error?.code ?? 'narwal/artifact-unavailable',
				message: error?.message ?? String(error), details: error?.details ?? {} } })
			return
		}
		if (meter) {
			void bridge.deps.invoke({ namespace: ns, method, args, peer: device.peer }).then(async value => {
				await meter.charge(value)
				sendResult({ id, ok: true, value })
			}).catch(error => {
				sendResult({ id, ok: false, error: { code: error?.code ?? 'narwal/artifact-unavailable',
					message: error?.message ?? String(error), details: error?.details ?? {} } })
			})
			return
		}
	}
	if (ns === 'narwal' && method === 'attachmentUpload') {
		void bridge.attachmentUploads.invoke(device, args).then(value => {
			sendResult({ id, ok: true, value })
		}).catch(error => {
			const code = error?.code
			const known = typeof code === 'string' && (code.startsWith('narwal/upload-') || isBillingCode(code))
			sendResult({ id, ok: false, error: known ? { code, message: error.message, details: error.details ?? {} }
				: { code: 'narwal/upload-unavailable', message: '桌面暂时无法上传此附件。' } })
		})
		return
	}
	if (ns === 'narwal' && method === 'getMaid') {
		if (!device.transport || !device.peer) {
			sendResult({ id, ok: true, value: { kind: 'unavailable' } })
			return
		}
		const companion = bridge.ctx.get('maidConversation')
		if (!companion || bridge.maidIncompatible) {
			sendResult({
				id,
				ok: true,
				value: {
					kind: 'unavailable',
					reason: 'dsh-upgrade-required',
					currentDshVersion: bridge.dshVersion ?? null,
					minDshVersion: MIN_DSH_VERSION,
				},
			})
			return
		}
		const task = readMaidReadiness(companion)
		void bridge.trackMaidRequest(task).then(value => sendResult({ id, ok: true, value })).catch(error => {
			bridge.ctx.logger('narwal-server').warn('Narwal conversation unavailable: %s', error?.message)
			sendResult({ id, ok: true, value: { kind: 'failed' } })
		})
		return
	}
	if (ns === 'narwal' && MAID_COMPANION_METHODS.has(method)) {
		if (!device.transport || !device.peer) {
			sendResult({ id, ok: false, error: { code: 'narwal/maid-unavailable', message: '当前连接不支持 Narwal。' } })
			return
		}
		const companion = bridge.ctx.get('maidConversation')
		if (!companion || bridge.maidIncompatible) {
			sendResult({ id, ok: false, error: dshUpgradeError('maid', bridge.dshVersion) })
			return
		}
		const maidRpcOpts = { isCancelled: () => !isStillCurrent() }
		const task = (async () => {
			const relay = isRelayTransport(device)
			if (relay && method === 'uploadMaidAvatarChunk') {
				const rawBytes = typeof args?.chunk === 'string' && args.chunk.length > 0
					? Buffer.from(args.chunk, 'base64').length : 0
				if (!isStillCurrent()) return undefined
				if (rawBytes > 0) await chargeMaidAvatarRelay(bridge, device, 'up', rawBytes, maidRpcOpts)
				else await assertBusinessAccessAsync(bridge, device)
			} else if (relay && method === 'setMaidAvatar' && typeof args?.dataUrl === 'string' && args.dataUrl.length > 0) {
				if (!isStillCurrent()) return undefined
				const comma = args.dataUrl.indexOf(',')
				const rawBytes = comma >= 0 ? Buffer.from(args.dataUrl.slice(comma + 1), 'base64').length : Buffer.byteLength(args.dataUrl, 'utf8')
				if (rawBytes > 0) await chargeMaidAvatarRelay(bridge, device, 'up', rawBytes, maidRpcOpts)
			} else if (relay && method === 'getMaidAvatar') {
				const billing = await ensureBillingSynced(bridge, device)
				if (!isStillCurrent()) return undefined
				billing?.assertBusiness(device.tokenId)
				billing?.assertQuota(device.tokenId, 1)
			}
			if (!isStillCurrent()) return undefined
			const value = await invokeMaidCompanion(companion, method, args, { pairId: device.tokenId })
			if (!isStillCurrent()) return undefined
			if (relay && method === 'getMaidAvatar' && typeof value?.data === 'string' && value.data.length > 0) {
				const downBytes = Buffer.from(value.data, 'base64').length
				if (downBytes > 0) await chargeMaidAvatarRelay(bridge, device, 'down', downBytes, maidRpcOpts)
			}
			if (!isStillCurrent()) return undefined
			return value
		})()
		void bridge.trackMaidRequest(task).then(value => {
			if (value !== undefined) sendResult({ id, ok: true, value })
		}).catch(error => {
			const known = typeof error?.code === 'string' && (error.code.startsWith('narwal/maid-') || isBillingCode(error.code))
			sendResult({ id, ok: false, error: known ? { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
				: { code: 'narwal/maid-failed', message: '桌面 Narwal 暂时无法完成操作。' } })
		})
		return
	}
	if (ns === 'narwal' && method === 'getDesktopAvatar') {
		if (!device.peer || device.transport === 'relay' || device.socket === bridge.relay?.socket) {
			sendResult({ id, ok: true, value: { avatar: null } })
			return
		}
		const { avatar } = bridge.account
		const { avatarVersion } = bridge.lazyAvatarAccount
		sendResult({ id, ok: true, value: { avatar, avatarVersion } })
		return
	}
	if (ns === 'narwal' && method === 'getApiBalances') {
		// Local provider account metadata is available only on the direct connection.
		if (!device.peer || device.transport === 'relay' || device.socket === bridge.relay?.socket) {
			if (device.activityRevision === revision) bridge.send(device, { id, ok: true, value: { status: 'unsupported' } }, { unary: true, compress: false })
			return
		}
		void readApiBalances(bridge.ctx).then((value) => {
			if (device.activityRevision === revision) bridge.send(device, { id, ok: true, value }, { unary: true, compress: false })
		})
		return
	}
	if (ns === 'narwal' && ['getGitHubProjects', 'installGitHubProjects', 'enableGitHubProjects'].includes(method)) {
		const reply = (value) => sendResult({ id, ok: true, value })
		if (!device.peer || device.transport === 'relay' || device.tokenId === 'relay') {
			reply({ kind: 'unavailable' })
			return
		}
		const installer = bridge.deps.githubProjectsInstaller
		if (method !== 'getGitHubProjects') {
			reply(installer.start(method === 'installGitHubProjects' ? 'install' : 'enable'))
			return
		}
		void readGitHubProjects(bridge.ctx, installer, args).then(reply).catch((error) => {
			sendResult({ id, ok: false, error: { code: error.code, message: error.message, details: error.details } })
		})
		return
	}
	if (ns === 'narwal' && CODE_REVIEW_METHODS.includes(method)) {
		if (!device.peer || device.tokenId === 'relay') {
			sendResult({ id, ok: true, value: { kind: 'unavailable', reason: 'not-supported' } })
			return
		}
		void handleCodeReviewRpc({ ctx: bridge.ctx, deps: bridge.deps, peer: device.peer, method, args })
			.then(value => sendResult({ id, ok: true, value }))
			.catch(error => sendResult({ id, ok: false, error: { code: error?.code ?? 'narwal/code-review', message: error?.message ?? 'Code review request failed.', details: error?.details ?? {} } }))
		return
	}
	if (ns === 'narwal' && TIMELINE_METHODS.includes(method)) {
		void handleTimelineRpc({ ctx: bridge.ctx, device, method, args })
			.then(value => sendResult({ id, ok: true, value }))
			.catch(error => sendResult({ id, ok: false, error: { code: error?.code ?? 'narwal/timeline', message: error?.message ?? 'Timeline request failed.', details: error?.details ?? {} } }))
		return
	}
	if (ns === 'readAloud' && isRelayTransport(device)) {
		const err = { code: 'narwal/read-aloud-unavailable', message: 'Relay 通道下请使用可计量的语音朗读入口。' }
		sendResult({ id, ok: false, error: err })
		return
	}
	if (ns === 'narwal' && READ_ALOUD_METHODS.has(method)) {
		if (!device.peer || device.tokenId === 'relay') {
			sendResult({ id, ok: true, value: { kind: 'unavailable', reason: 'not-supported' } })
			return
		}
		void invokeReadAloud(bridge, device, method, args, { isCancelled: () => !isStillCurrent() }).then(value => {
			sendResult({ id, ok: true, value })
		}).catch(error => {
			sendResult({
				id,
				ok: false,
				error: {
					code: typeof error?.code === 'string' ? error.code : 'narwal/read-aloud-failed',
					message: error?.message ?? '语音朗读请求失败。',
					details: error?.details ?? {},
				},
			})
		})
		return
	}
	let result
	const transcript = ns === 'session' && method === 'page' ? transcriptRequest(args, ['summary', 'process']) : undefined
	if (transcript) {
		const load = invokeSessionPageCompat(bridge, device.peer, transcript.hostArgs)
		result = transcript.selection.mode === 'summary'
			? load.then(page => projectSummaryPage(bridge, device, transcript, page))
			: load.then(page => projectTranscriptPage(page, transcript.selection))
	} else if (ns === 'session' && method === 'page') {
		result = invokeSessionPageCompat(bridge, device.peer, args)
	} else if (ns === 'session' && method === 'search') {
		result = invokeSessionSearchCompat(bridge, device.peer, args)
	} else if (ns === 'narwal' && method === 'getTodayTokenUsage') {
		result = bridge.todayTokenUsage.read(args)
	} else if (ns === 'narwal' && method === 'answerUserQuestion') {
		result = Promise.resolve().then(() => answerUserQuestion(device, args))
	} else if (ns === 'narwal' && method === 'answerToolApproval') {
		result = Promise.resolve().then(() => answerToolApproval(device, args))
	} else if (ns === 'narwal' && method === 'getSessionSummaries') {
		const readList = () => bridge.deps.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, peer: device.peer })
		result = readSessionSummaries(readList, args.knownRevision, Boolean(device.transport && args.encoding === 'gzip-shape'))
	} else if (ns === 'narwal' && SIDE_CHAT_METHODS.has(method)) {
		if (!device.peer || device.tokenId === 'relay') {
			sendResult({ id, ok: true, value: { kind: 'unavailable', reason: 'not-supported' } })
			return
		}
		result = invokeSideChatRpc(bridge, device, method, args)
	} else if (ns === 'session' && method === 'modelCatalog') {
		result = invokeModelCatalogCompat(bridge, device, args)
	} else if (ns === 'workspace' && method === 'create') {
		result = Promise.resolve().then(() => bridge.deps.invoke({ namespace: ns, method, args, peer: device.peer })).catch(error => {
			if (isMethodNotFoundError(error)) {
				const err = dshUpgradeError('workspaceCreate', bridge.dshVersion)
				throw Object.assign(new Error(err.message), err)
			}
			throw error
		})
	} else if (ns === 'narwal' && method === 'getSessionCursor') {
		result = bridge.deps.invoke({ namespace: 'session', method: 'projections', args, peer: device.peer })
			.then(baseline => ({ kind: baseline?.kind, asOfSeq: baseline?.asOfSeq }))
	} else if (ns === 'narwal' && method === 'getSessionReadStates') {
		result = Promise.resolve().then(() => (
			bridge.sessionReadSync ? bridge.sessionReadSync.snapshot() : { available: false, items: [] }
		))
	} else if (ns === 'narwal' && method === 'markSessionRead') {
		result = Promise.resolve().then(() => (
			bridge.sessionReadSync
				? bridge.sessionReadSync.markRead(args?.sessionId, args?.throughTurn)
				: { ok: true, available: false }
		))
	} else if (ns === 'pluginManager') {
		result = Promise.resolve()
			.then(() => guardPluginManagerCall(bridge, device, method, args))
			.then(() => bridge.deps.invoke({ namespace: ns, method, args, peer: device.peer }))
	} else {
		result = bridge.deps.invoke({ namespace: ns, method, args, peer: device.peer })
	}
	void result.then((value) => {
		sendResult({ id, ok: true, value })
	}).catch((error) => {
		sendResult({
			id,
			ok: false,
			error: {
				code: error?.code ?? 'narwal/bridge',
				message: error?.message ?? String(error),
				details: error?.details ?? {},
			},
		})
	})
}

async function runStream(bridge, device, id, ns, method, args, revision) {
	if (typeof bridge.deps?.stream !== 'function') {
		bridge.send(device, { id, ok: false, error: { code: 'narwal/bridge', message: 'stream() bridge not wired' } })
		return
	}
	if (device.streams.has(id)) {
		bridge.send(device, { id, ok: false, error: { code: 'narwal/protocol', message: 'duplicate stream id' } })
		return
	}
	let handle = null
	let compactor
	let gap
	/* 私有信封永远不进宿主：即使 mode 不受支持，也只能把剥离后的参数交出去。 */
	const { narwalFilter, narwalTranscript: _privateTranscript, narwalWorkspace, ...hostArgs } = args
	const follow = ns === 'session' && method === 'follow'
	const transcript = follow ? transcriptRequest(args, ['summary', 'live']) : undefined
	/* #2 只对显式请求 `streamCompact` 的 live 订阅启用；还要等首帧声明 compact 后才真正生效。 */
	const wantsCompact = transcript?.selection.mode === 'live'
		&& transcript.selection.followVersion === 1 && transcript.selection.streamCompact === true
	/* #5 只对显式请求 `gapVersion: 1` 的 summary 订阅启用；还要等首帧回显后才真正生效。 */
	const wantsGap = transcript?.selection.mode === 'summary' && transcript.selection.gapVersion === 1
	const filter = transcript ? transcriptFollower(transcript.selection, { instance: bridge, compact: wantsCompact })
		: ns === 'session' && method === 'control' ? sessionControlFilter(narwalFilter)
			: ns === 'workspace' && method === 'follow' && narwalWorkspace ? workspaceFollowFilter(narwalWorkspace) : undefined
	let streamArgs = transcript?.hostArgs ?? hostArgs
	if (follow && streamArgs.request?.assistantStream === false) {
		// DSH accepts true or omission. Older Narwal clients send false to hide the stream.
		const request = { ...streamArgs.request }
		delete request.assistantStream
		streamArgs = { ...streamArgs, request }
	}
	if (ns === 'readAloud' && isRelayTransport(device)) {
		bridge.send(device, { id, ok: false, error: { code: 'narwal/read-aloud-unavailable', message: 'Relay 通道下请使用可计量的语音朗读入口。' } })
		return
	}
	if (ns === 'narwal' && method === READ_ALOUD_STREAM_METHOD && (!device.peer || device.tokenId === 'relay')) {
		bridge.send(device, { id, ok: false, error: { code: 'narwal/read-aloud-unavailable', message: '当前连接不支持语音朗读。' } })
		return
	}
	if (ns === 'narwal' && method === 'followForgePanel') {
		if (!device.peer || device.tokenId === 'relay') {
			bridge.send(device, { id, ok: false, error: { code: 'narwal/code-review-unavailable', message: '当前连接不支持代码审查实时状态。' } })
			return
		}
		const sessionId = typeof streamArgs?.sessionId === 'string' ? streamArgs.sessionId.trim() : ''
		if (!sessionId || sessionId.length > 256) {
			bridge.send(device, { id, ok: false, error: { code: 'narwal/bad-request', message: '缺少有效的会话标识。', details: { field: 'sessionId' } } })
			return
		}
		streamArgs = { sessionId }
	}
	const isReadAloudStream = ns === 'narwal' && method === READ_ALOUD_STREAM_METHOD
	let readAloudUnsubscribed = false
	if (isReadAloudStream) {
		if (!device.pendingReadAloud) device.pendingReadAloud = new Set()
		device.pendingReadAloud.add(id)
	}
	const readAloudCancelled = () => (
		readAloudUnsubscribed
		|| bridge.stopping
		|| bridge.devices.get(device.sessionId) !== device
		|| device.disposed
		|| !device.active
		|| device.activityRevision !== revision
		|| device.pendingUnsub.has(id)
	)
	try {
		if (isReadAloudStream && isRelayTransport(device)) {
			if (readAloudCancelled()) {
				device.pendingUnsub.delete(id)
				device.pendingReadAloud?.delete(id)
				bridge.send(device, { id, done: true })
				return
			}
			const billing = await assertBusinessAccessAsync(bridge, device, { requireCommercial: true })
			if (readAloudCancelled()) {
				device.pendingUnsub.delete(id)
				device.pendingReadAloud?.delete(id)
				bridge.send(device, { id, done: true })
				return
			}
			if (!billing) throw billingUnavailable('billing-unconfigured')
			billing.assertQuota?.(device.tokenId, 1)
			if (readAloudCancelled()) {
				device.pendingUnsub.delete(id)
				device.pendingReadAloud?.delete(id)
				bridge.send(device, { id, done: true })
				return
			}
		}
		handle = ns === 'narwal' && method === 'userQuestionEvents'
			? bridge.deps.openQuestionEvents(device)
			: isReadAloudStream
				? await openReadAloudStream(bridge, device, streamArgs, {
					isCancelled: readAloudCancelled,
					onBytes: bytes => chargeReadAloudRelay(bridge, device, bytes, { isCancelled: readAloudCancelled }),
				})
				: ns === 'narwal' && method === 'followForgePanel'
					? await bridge.deps.stream({ namespace: 'forgePanel', method: 'follow', args: streamArgs, peer: device.peer })
					: await bridge.deps.stream({ namespace: ns, method, args: streamArgs, peer: device.peer })
	} catch (error) {
		if (isReadAloudStream) {
			device.pendingReadAloud?.delete(id)
			if (readAloudCancelled()) {
				device.pendingUnsub.delete(id)
				return
			}
		}
		if (device.activityRevision !== revision) return
		const forgeUnavailable = ns === 'narwal' && method === 'followForgePanel' && (
			isMethodNotFoundError(error)
			|| error?.code === 'gateway/unknown-namespace'
			|| error?.code === 'gateway/unknown-method'
		)
		bridge.send(device, {
			id,
			ok: false,
			error: forgeUnavailable
				? { code: 'narwal/code-review-unavailable', message: '当前桌面端未启用代码审查插件。', details: {} }
				: {
					code: error?.code ?? 'narwal/bridge',
					message: error?.message ?? String(error),
					details: error?.details ?? {},
				},
		})
		return
	}
	const iterator = handle?.[Symbol.asyncIterator]?.()
	if (isReadAloudStream) device.pendingReadAloud?.delete(id)
	if (device.disposed || device.activityRevision !== revision) {
		bridge.disposeStream(device, id, { iterator, handle })
		return
	}
	if (!iterator) {
		bridge.send(device, { id, ok: false, error: { code: 'narwal/bridge', message: 'stream method returned no async iterator' } })
		try { handle?.dispose?.() } catch { }
		return
	}
	if (!device.transport) streamLog('runStream', { sessionId: device.sessionId, id, ns, method })
	/* 桥始终提供自己的句柄：即使宿主没有 dispose()，同步取消也不依赖迭代器 finally。 */
	const hostHandle = handle
	const delegate = (name, delegateArgs) => {
		const owner = typeof hostHandle?.[name] === 'function' ? hostHandle : iterator
		const method = owner?.[name]
		return typeof method === 'function' ? method.apply(owner, delegateArgs) : undefined
	}
	const bridgeHandle = {
		[Symbol.asyncIterator]() { return hostHandle[Symbol.asyncIterator]() },
		next(...nextArgs) { return delegate('next', nextArgs) },
		return(...returnArgs) { return delegate('return', returnArgs) },
		throw(...throwArgs) { return delegate('throw', throwArgs) },
		dispose(...disposeArgs) {
			compactor?.cancel()
			gap?.cancel()
			if (typeof hostHandle?.dispose === 'function') return hostHandle.dispose.apply(hostHandle, disposeArgs)
		},
	}
	const task = {
		iterator,
		handle: bridgeHandle,
		...(isReadAloudStream ? { markUnsubscribed: () => { readAloudUnsubscribed = true } } : {}),
	}
	/* 延迟发送（合帧/终态等待）统一校验设备归属、活动修订与当前 task。 */
	const emitItem = item => {
		if (bridge.devices.get(device.sessionId) !== device) return
		if (device.disposed || device.activityRevision !== revision) return
		if (device.streams.get(id) !== task) return
		bridge.send(device, { id, item })
	}
	const enableCompact = item => {
		if (compactor) return
		if (!wantsCompact || item?.type !== 'snapshot') return
		if (item.narwalFollow?.version !== 1 || item.narwalFollow?.compact !== true) return
		compactor = createStreamCompactor({ emit: emitItem })
		task.compactor = compactor
	}
	const enableGap = item => {
		if (gap) return
		if (!wantsGap || item?.type !== 'snapshot') return
		if (item.narwalFollow?.version !== 1 || item.narwalFollow?.gapVersion !== 1) return
		gap = createSummaryGapMerger({ emit: emitItem })
		task.gap = gap
	}
	device.streams.set(id, task)
	if (device.pendingUnsub.has(id)) {
		device.pendingUnsub.delete(id)
		device.streams.delete(id)
		compactor?.cancel()
		gap?.cancel()
		bridge.disposeStream(device, id, task)
		bridge.send(device, { id, done: true })
		return
	}
	void (async () => {
		let first = true
		try {
			while (true) {
				const next = await iterator.next()
				if (bridge.devices.get(device.sessionId) !== device) return
				if (device.disposed || device.activityRevision !== revision) return
				if (device.streams.get(id) !== task) return
				if (next?.done) {
					compactor?.finish()
					gap?.finish()
					device.streams.delete(id)
					bridge.send(device, { id, done: true })
					return
				}
				const raw = next?.value
				const item = filter ? filter(raw) : raw
				/* 只有首帧快照明确声明 compact 才创建合成器；声明之前一律原样下发。 */
				if (first) {
					first = false
					enableCompact(item)
					enableGap(item)
				}
				if (compactor) compactor.accept(raw, item)
				else if (gap) {
					if (item !== undefined) gap.accept(item)
				} else if (item !== undefined) bridge.send(device, { id, item })
			}
		} catch (error) {
			if (bridge.devices.get(device.sessionId) !== device) return
			if (device.disposed || device.activityRevision !== revision) return
			if (device.streams.get(id) !== task) return
			compactor?.finish()
			gap?.finish()
			device.streams.delete(id)
			bridge.send(device, {
				id,
				ok: false,
				error: {
					code: error?.code ?? 'narwal/stream',
					message: error?.message ?? String(error),
					details: error?.details ?? {},
				},
			})
		} finally {
			compactor?.cancel()
			gap?.cancel()
			try { handle?.dispose?.() } catch { /* nop */ }
		}
	})()
}
