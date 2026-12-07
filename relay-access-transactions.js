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
	 */
	async recoverable(operation, send, recover) {
		try { return await send() } catch (error) {
			if (!(error instanceof RelayHttpError) || !error.ambiguous) {
				if (error instanceof RelayHttpError && [400, 401, 404, 422].includes(error.status)) await this.abandon(operation.operationId)
				throw error
			}
			try { return await recover() } catch (recovery) {
				throw new RelayAccessError('ACCESS_RECOVER_PENDING', 'relay reply was lost and recovery has not completed yet',
					{ cause: recovery, operationId: operation.operationId, status: recovery?.status ?? 0 })
			}
		}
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
}
