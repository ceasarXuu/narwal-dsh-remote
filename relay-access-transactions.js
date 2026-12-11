// 控制器使用的锁内事务原语：prepare / commit / 丢回包恢复（#9 D2-B）。
//
// 与 controller 分离是为了让「先持久化意图再出网」与「回执只按 kind 提交」保持单点，
// 同时把设置编排留在 controller。这里不碰 dialer/UI。
import { randomBytes } from 'node:crypto'

import { RelayHttpError } from './relay-access-http.js'
import { RelayAccessError, digestOf } from './relay-access-schema.js'
import { accountAt } from './relay-access-operations.js'
import { accountBinding, operationEpochs, routeBinding } from './relay-access-receipts.js'

const operationId = () => randomBytes(16).toString('hex')
const PERMANENT_ROUTE_STATE_ERRORS = new Set([
	'ACCESS_EPOCH_CONFLICT', 'ACCESS_REVISION_CONFLICT', 'ACCESS_POLICY_CLOSED',
	'ACCESS_EXPIRED_RECEIPT', 'ACCESS_RECONCILE_REQUIRED', 'ACCESS_DEVICE_UNKNOWN', 'ACCESS_ROUTE_UNKNOWN',
])

/** 收集被未确认撤销记录冻结的 pendingOp ID，后台清理绝不触碰。 */
export function frozenPendingIds(state) {
	const ids = new Set()
	for (const record of state?.revocations ?? []) {
		for (const id of record.pendingIds ?? []) ids.add(id)
		if (record.createPendingId) ids.add(record.createPendingId)
	}
	return ids
}

/**
 * 判定非撤销的 `route-state` 待办是否已确定过时（绝不影响 `revoked` 或换密/建路待办）。
 * 只要本地路由已达到目标状态、已换代/撤销、策略已反转、或设备/路由已不存在，该待办
 * 永远无法再提交，可直接静默裁剪。
 */
export function isObsoleteRouteState(state, op, frozen = frozenPendingIds(state)) {
	if (!op || op.kind !== 'route-state' || op.state === 'revoked') return false
	if (frozen.has(op.operationId)) return false
	const pairId = op.subject?.pairId
	const device = pairId ? state.devices?.[pairId] : null
	const route = op.routeId ? state.accessRoutes?.[op.routeId] : null
	if (!device || !route) return true
	if (route.origin !== op.opOrigin) return false
	if (route.remoteState === 'revoked' || route.remoteState === op.state) return true
	if (op.expectedRouteEpoch !== undefined && route.routeEpoch !== op.expectedRouteEpoch) return true
	const account = accountAt(state, op.opOrigin)
	if (!account) return true
	if (op.expectedAccountEpoch !== undefined && account.accountEpoch !== op.expectedAccountEpoch) return true
	if (op.expectedDesktopEpoch !== undefined && account.desktopEpoch !== op.expectedDesktopEpoch) return true
	return false
}

export class RelayAccessTransactions {
	constructor({ store, http, now = Date.now, id = operationId }) {
		this.store = store
		this.http = http
		this.now = now
		this.newId = id
	}

	async prepare(operation) {
		const id = this.newId()
		const state = await this.store.prepareOperation({ ...operation, operationId: id })
		const prepared = state.pendingOps.find(op => op.operationId === id)
		if (!prepared) throw new RelayAccessError('ACCESS_OPERATION_UNKNOWN', 'operation was not persisted')
		return prepared
	}

	async commitAccount(operation, receipt, tokens) {
		const state = this.store.verify()
		const previous = state?.accountsByOrigin?.[operation.opOrigin] ?? null
		return this.store.commitOperation(operation.operationId, {
			account: accountBinding(operation.opOrigin, previous, receipt, tokens, operation.kind),
			requestHash: operation.requestHash, ...operationEpochs(operation),
		})
	}

	async commitRoute(operation, pairId, receipt, candidates = {}) {
		const state = this.store.verify()
		const entity = state?.accessRoutes?.[operation.routeId]
		if (entity && entity.origin !== operation.opOrigin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'route entity origin does not match the operation')
		const route = entity ?? { device: pairId, origin: operation.opOrigin, routeId: operation.routeId, phoneToken: undefined, resume: undefined }
		return this.store.commitOperation(operation.operationId, {
			device: pairId,
			route: { ...routeBinding({ ...route, device: pairId }, receipt, candidates, operation.kind), device: pairId },
			now: this.now(),
			requestHash: operation.requestHash, ...operationEpochs(operation),
		})
	}

	/** 明确被拒的意图不再保留；409/429/5xx 仍可对账或重试。 */
	async abandon(operationIdValue) {
		await this.store.update(() => this.store.load(), current => ({
			state: { ...current, pendingOps: current.pendingOps.filter(op => op.operationId !== operationIdValue) },
		}))
	}

/**
 * 写请求丢回包：按动作走对应恢复入口。恢复失败时保留待办，绝不把未确认结果当成功。
 * 429 属于限流暂态，保留待办由后台退避重试，不直接丢弃意图。
 */
	async #rebaseOnConflict(operation, error) {
		const info = error?.payload ?? error?.details ?? error?.body ?? null
		const nested = info?.details && typeof info.details === 'object' ? info.details : null
		const routeObj = info?.route ?? nested?.route ?? null
		const remoteEpoch = Number(info?.routeEpoch ?? nested?.routeEpoch ?? routeObj?.routeEpoch ?? info?.currentEpoch ?? nested?.currentEpoch)
		const remoteState = info?.state ?? nested?.state ?? routeObj?.state ?? info?.remoteState ?? nested?.remoteState
		if (!Number.isSafeInteger(remoteEpoch) || !['active', 'paused', 'revoked'].includes(remoteState)) return
		await this.store.update(() => this.store.load(), current => {
			const route = current.accessRoutes?.[operation.routeId]
			if (!route || route.origin !== operation.opOrigin || route.routeEpoch >= remoteEpoch) return { state: current, publish: false }
			return {
				state: {
					...current,
					accessRoutes: {
						...current.accessRoutes,
						[operation.routeId]: { ...route, routeEpoch: remoteEpoch, remoteState },
					},
				},
			}
		}).catch(() => {})
	}

	async recoverable(operation, send, recover) {
		try { return await send() } catch (error) {
			if (!(error instanceof RelayHttpError) || !error.ambiguous) {
				const definite = operation.kind === 'route-state' && operation.state !== 'revoked'
					? [400, 401, 404, 409, 422] : [400, 401, 404, 422]
				if (error instanceof RelayHttpError && definite.includes(error.status)) {
					if (error.status === 409 && operation.kind === 'route-state') await this.#rebaseOnConflict(operation, error)
					await this.abandon(operation.operationId)
				}
				throw error
			}
			try { return await recover() } catch (recovery) {
				throw new RelayAccessError('ACCESS_RECOVER_PENDING', 'relay reply was lost and recovery has not completed yet',
					{ cause: recovery, operationId: operation.operationId, status: recovery?.status ?? 0 })
			}
		}
	}

	#isRetryableRouteStateOp(state, op, frozen) {
		if (!op || op.kind !== 'route-state' || op.state === 'revoked') return false
		if (frozen.has(op.operationId)) return false
		const route = op.routeId ? state.accessRoutes?.[op.routeId] : null
		// 同 routeId 异源冲突属于永久结构异常，不进入无限后台重试循环。
		if (route && route.origin !== op.opOrigin) return false
		return true
	}

	hasPendingRouteStates(state) {
		if (!state?.pendingOps?.length) return false
		const frozen = frozenPendingIds(state)
		return state.pendingOps.some(op => this.#isRetryableRouteStateOp(state, op, frozen))
	}

	/** 锁内静默裁剪确定过时的非撤销 route-state 待办（无变化时不落盘，绝不盲目抹除离线待对账的较旧 ID）。 */
	async pruneObsoleteRouteStates({ routeId = null } = {}) {
		let removed = 0
		await this.store.update(() => this.store.load(), current => {
			const frozen = frozenPendingIds(current)
			const matchesRoute = op => routeId === null || op.routeId === routeId
			const nextPendingOps = current.pendingOps.filter(op => {
				if (!matchesRoute(op)) return true
				return !isObsoleteRouteState(current, op, frozen)
			})
			removed = current.pendingOps.length - nextPendingOps.length
			if (removed === 0) return { state: current, publish: false }
			return { state: { ...current, pendingOps: nextPendingOps } }
		})
		return removed
	}

	/** 后台静默对账并清理遗留的非撤销 route-state 待办；离线时保留待核对 ID 直至网络恢复。 */
	async reconcilePendingRouteStates({ applyRecovered, routeId = null, converged = () => true, stopped = () => false, log = () => {} } = {}) {
		if (!converged() || stopped()) return { reconciled: 0, pruned: 0, remaining: 0 }
		let reconciled = 0
		let pruned = await this.pruneObsoleteRouteStates({ routeId })
		if (!converged() || stopped()) return { reconciled, pruned, remaining: 0 }
		const snapshot = this.store.verify()
		const frozen = frozenPendingIds(snapshot)
		const candidates = (snapshot?.pendingOps ?? [])
			.filter(op => this.#isRetryableRouteStateOp(snapshot, op, frozen)
				&& (routeId === null || op.routeId === routeId))
			.reverse()
		const unreachable = new Set()
		for (const op of candidates) {
			if (!converged() || stopped()) break
			const key = `${op.opOrigin}\u0000${op.routeId}`
			if (unreachable.has(key)) continue
			const current = this.store.verify()
			const live = current?.pendingOps?.find(item => item.operationId === op.operationId)
			if (!live || !this.#isRetryableRouteStateOp(current, live, frozenPendingIds(current))) continue
			if (isObsoleteRouteState(current, live, frozenPendingIds(current))) continue
			let receipt
			try {
				receipt = await this.recoverPending(live)
			} catch (error) {
				if (stopped()) break
				if (error?.code === 'ACCESS_ORIGIN_MISMATCH') continue
				if (error instanceof RelayHttpError && !error.ambiguous && error.status === 404) {
					// 回执明确不存在（例如原写请求 429 未落盘）：若当前本地策略仍期望该状态，复用原 operationId 幂等重放。
					const dev = live.subject?.pairId ? current.devices?.[live.subject.pairId] : null
					const route = current.accessRoutes?.[live.routeId]
					const account = accountAt(current, live.opOrigin)
					const desired = current.policy?.enabled === true && dev?.allowRelay === true ? 'active' : 'paused'
					if (dev && route && account?.desktopToken && live.state === desired && route.remoteState !== desired && route.routeEpoch === live.expectedRouteEpoch) {
						try {
							receipt = await this.http.setRouteState({
								origin: live.opOrigin, desktopToken: account.desktopToken,
								routeId: live.routeId, operationId: live.operationId,
								expectedRouteEpoch: live.expectedRouteEpoch, state: live.state,
							})
						} catch (replayError) {
							if (stopped()) break
							if (replayError instanceof RelayHttpError && !replayError.ambiguous && [400, 401, 404, 409, 422].includes(replayError.status)) {
								if (replayError.status === 409) await this.#rebaseOnConflict(live, replayError)
								await this.abandon(live.operationId)
								pruned++
							} else {
								unreachable.add(key)
								log('relay background route-state replay deferred for %s: %s', live.operationId.slice(0, 8), replayError?.message)
							}
							continue
						}
					} else {
						await this.abandon(live.operationId)
						pruned++
						continue
					}
				} else if (error instanceof RelayHttpError && !error.ambiguous && [400, 401, 422].includes(error.status)) {
					await this.abandon(live.operationId)
					pruned++
					continue
				} else if (error?.code === 'ACCESS_ACCOUNT_UNKNOWN') {
					await this.abandon(live.operationId)
					pruned++
					continue
				} else {
					unreachable.add(key)
					log('relay background route-state reconcile deferred for %s: %s', live.operationId.slice(0, 8), error?.message)
					continue
				}
			}
			if (stopped()) break
			try {
				await applyRecovered(live, receipt)
				reconciled++
			} catch (error) {
				if (error?.code === 'ACCESS_READONLY') throw error
				if (error?.code === 'ACCESS_ORIGIN_MISMATCH') continue
				if (error?.code === 'ACCESS_REVISION_CONFLICT' && receipt) {
					// 策略反转推进了本地 device.revision，但远端回执已确认落盘：先同步权威 routeEpoch/remoteState 再清理旧待办。
					const rEpoch = Number(receipt.routeEpoch)
					const rState = receipt.state
					if (Number.isSafeInteger(rEpoch) && ['active', 'paused', 'revoked'].includes(rState)) {
						await this.store.update(() => this.store.load(), st => {
							const rt = st.accessRoutes?.[live.routeId]
							const nextRoutes = rt && rt.origin === live.opOrigin && rt.routeEpoch < rEpoch
								? { ...st.accessRoutes, [live.routeId]: { ...rt, routeEpoch: rEpoch, remoteState: rState } }
								: st.accessRoutes
							return { state: { ...st, accessRoutes: nextRoutes, pendingOps: st.pendingOps.filter(item => item.operationId !== live.operationId) } }
						}).catch(() => {})
						reconciled++
						continue
					}
				}
				if (PERMANENT_ROUTE_STATE_ERRORS.has(error?.code)) {
					await this.abandon(live.operationId)
					pruned++
				} else {
					unreachable.add(key)
					log('relay background route-state commit deferred for %s: %s', live.operationId.slice(0, 8), error?.message)
				}
			}
		}
		if (converged() && !stopped()) pruned += await this.pruneObsoleteRouteStates({ routeId })
		const after = this.store.verify()
		const remainingFrozen = frozenPendingIds(after)
		const remaining = (after?.pendingOps ?? []).filter(op => this.#isRetryableRouteStateOp(after, op, remainingFrozen)
			&& (routeId === null || op.routeId === routeId)).length
		return { reconciled, pruned, remaining }
	}

	async recoverWith(operation, credentials, role) {
		let last
		for (const credential of credentials.filter(Boolean)) {
			try {
				return await this.http.recoverOperation({ origin: operation.opOrigin, credential, credentialRole: role,
					operationId: operation.operationId, desktopDigest: operation.desktopDigest })
			} catch (error) { last = error }
		}
		throw last ?? new RelayAccessError('ACCESS_RECOVER_PENDING', 'no credential is available for recovery')
	}

	/** 按动作选择正确的恢复入口与凭据角色；返回实际回执（不再统一返回 null）。 */
	async recoverPending(operation) {
		const state = this.store.verify()
		const account = accountAt(state, operation.opOrigin)
		if (operation.kind === 'redeem' || operation.kind === 'recover') {
			return this.http.recoverAccount({ origin: operation.opOrigin, accountToken: operation.candidates.accountToken,
				operationId: operation.operationId, desktopDigest: operation.desktopDigest })
		}
		if (operation.kind === 'rotate-account') {
			return this.recoverWith(operation, [account?.accountToken, operation.candidates.accountToken], 'account')
		}
		if (operation.kind === 'rotate-desktop') {
			// 桌面换密用账户 Bearer + 原 operationId/候选摘要幂等重放，绝不走通用恢复 401。
			const nextDigest = digestOf('desktop', operation.candidates.desktopToken)
			if (!nextDigest || !account?.accountToken) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'account credential is required for desktop replay')
			return this.http.rotateDesktop({ origin: operation.opOrigin, accountToken: account.accountToken,
				operationId: operation.operationId, expectedEpoch: operation.expectedDesktopEpoch, nextDigest })
		}
		if (operation.kind === 'route-create' || operation.kind === 'route-state') {
			const route = state.accessRoutes?.[operation.routeId]
			if (route && route.origin !== operation.opOrigin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the pending operation')
			return this.recoverWith(operation, [account?.desktopToken], 'desktop')
		}
		throw new RelayAccessError('ACCESS_OPERATION_UNKNOWN', 'operation kind cannot be recovered')
	}

	/** 显式对账单条待办；revoked 401 墓碑回退用桌面 token 重放 setRouteState(revoked)。 */
	async recoverExplicit(operation) {
		try { return await this.recoverPending(operation) } catch (error) {
			const tombstone = operation.kind === 'route-state' && operation.state === 'revoked'
				&& error instanceof RelayHttpError && error.status === 401
			if (!tombstone) throw error
			const account = this.store.verify()?.accountsByOrigin?.[operation.opOrigin]
			if (!account?.desktopToken) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'no desktop credential for revocation')
			return this.http.setRouteState({ origin: operation.opOrigin, desktopToken: account.desktopToken,
				routeId: operation.routeId, operationId: operation.operationId,
				expectedRouteEpoch: operation.expectedRouteEpoch, state: 'revoked' })
		}
	}
}

/** 查找可幂等复用的非撤销 route-state 待办，避免重复分配 operationId。 */
export function findReusableRouteStatePending(state, pairId, stateValue, route, device, account) {
	if (stateValue === 'revoked' || !account || !route) return null
	const frozen = frozenPendingIds(state)
	return state.pendingOps.find(op => op.kind === 'route-state' && op.state === stateValue
		&& op.opOrigin === route.origin && op.routeId === route.routeId && op.subject?.pairId === pairId
		&& !op.needsReconcile && !frozen.has(op.operationId)
		&& op.expectedRouteEpoch === route.routeEpoch
		&& op.expectedRevision === (device?.revision ?? 0)
		&& op.expectedAccountEpoch === (account.accountEpoch ?? 0)
		&& op.expectedDesktopEpoch === (account.desktopEpoch ?? 0)) ?? null
}
