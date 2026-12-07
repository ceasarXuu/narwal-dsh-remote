// access 待办操作的校验与提交（从 relay-access-store.js 拆出，控行数）。
//
// 所有写入都发生在 store 的 profile 锁内：`prepareOperation` 先落盘意图（operationId、
// canonical origin、候选秘密、请求摘要、预期三代际），`commitOperation` 只用**账本回执** +
// 当前绑定做 CAS。这里不碰网络、文件；`binding.now` 由调用方注入以判定期限。
import {
	ACCESS_FORMAT, OPERATION_CANDIDATES, RECEIPTS_LIMIT, ROTATE_KINDS, ROUTE_KINDS, ROUTE_STATE_SET,
	RelayAccessError, applyRevisionBumps, assertSameAs, assertSameEpochs, broken, canonicalOrigin, defined,
	operationFrom, operationRule, routeEntity,
} from './relay-access-schema.js'

const closed = message => broken('ACCESS_POLICY_CLOSED', message)
const ACCOUNT_KINDS = new Set(['redeem', 'recover', ...ROTATE_KINDS])
const knownOrigin = (state, origin) => state.targetOrigin === origin || Object.hasOwn(state.accountsByOrigin, origin)

/** 设备的当前路由实体（只按选中指针查找，绝不猜测同源其它路线）。 */
export function routeForDevice(state, pairId) {
	const selected = state.devices?.[pairId]?.selectedRoute
	if (selected?.kind !== 'access') return null
	return state.accessRoutes?.[selected.routeId] ?? null
}

/** 账户当前绑定（canonical origin 唯一）。 */
export const accountAt = (state, origin) => state.accountsByOrigin?.[origin] ?? null

/** prepare 时锁内验证调用方给的预期值：任何与当前对象不符的代际都不能落成待办。 */
function assertPrepareEpochs(state, operation, device, account, route) {
	const revision = device?.revision
	if (operation.expectedRevision !== undefined) {
		if (operation.expectedRevision === 0 ? revision !== undefined : revision !== operation.expectedRevision) {
			throw broken('ACCESS_REVISION_CONFLICT', 'device revision changed before preparation')
		}
	}
	const expected = [
		['expectedAccountEpoch', account?.accountEpoch],
		['expectedDesktopEpoch', account?.desktopEpoch],
		['expectedRouteEpoch', ROUTE_KINDS.has(operation.kind) ? route?.routeEpoch ?? 0 : undefined],
	]
	for (const [field, current] of expected) {
		const value = operation[field]
		if (value === undefined) continue
		if (current === undefined ? value !== 0 : value !== current) throw broken('ACCESS_EPOCH_CONFLICT', `${field} changed before preparation`)
	}
	if (ACCOUNT_KINDS.has(operation.kind)) {
		if (account ? operation.expectedEpoch !== account.accountEpoch : operation.expectedEpoch !== 0) {
			throw broken('ACCESS_EPOCH_CONFLICT', 'account epoch changed before preparation')
		}
	}
	if (ROUTE_KINDS.has(operation.kind) && operation.expectedEpoch !== (route?.routeEpoch ?? 0)) {
		throw broken('ACCESS_EPOCH_CONFLICT', 'route epoch changed before preparation')
	}
}

/**
 * 落盘一次出网意图。`state` 是锁内已校验的基线；返回变更后的状态，由 store 发布。
 * 同一 operationId 同摘要幂等（不重复追加）；异摘要按冲突拒绝。
 */
export function prepareOperation(state, operation) {
	const buried = operationFrom(operation)
	const receipt = state.receipts.find(item => item.operationId === buried.operationId)
	if (receipt) {
		if (receipt.requestHash !== buried.requestHash) throw broken('ACCESS_OPERATION_CONFLICT', 'operationId already completed with different content')
		return state
	}
	if (!['redeem', 'recover'].includes(buried.kind) && !knownOrigin(state, buried.opOrigin)) {
		throw new RelayAccessError('ACCESS_ORIGIN_UNKNOWN', 'pending operation targets an unknown origin')
	}
	const existing = state.pendingOps.find(item => item.operationId === buried.operationId)
	if (existing) {
		if (existing.requestHash !== buried.requestHash) throw broken('ACCESS_OPERATION_CONFLICT', 'operationId reused with different content')
		return state
	}
	const device = state.devices?.[buried.subject.pairId]
	const account = accountAt(state, buried.opOrigin)
	const route = ROUTE_KINDS.has(buried.kind) ? state.accessRoutes?.[buried.routeId] : null
	if (ROUTE_KINDS.has(buried.kind)) {
		// 既有实体必须与待办同源；旧待办不得把请求发往另一个 relay。
		if (route && route.origin !== buried.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the operation')
		// 迁移/提交同规则：routeId 已有 pairId 归属或另一设备正在建同一路线都拒绝。
		if (route?.pairId !== undefined && route.pairId !== buried.subject.pairId) throw broken('ACCESS_SUBJECT_MISMATCH', 'routeId is already owned by another device')
		if (Object.entries(state.devices).some(([pairId, item]) => pairId !== buried.subject.pairId
			&& item.selectedRoute?.kind === 'access' && item.selectedRoute.routeId === buried.routeId)) {
			throw broken('ACCESS_SUBJECT_MISMATCH', 'routeId is selected by another device')
		}
		if (state.pendingOps.some(op => op.routeId === buried.routeId && op.subject?.pairId !== buried.subject.pairId)) {
			throw broken('ACCESS_SUBJECT_MISMATCH', 'routeId is already pending for another device')
		}
	}
	assertPrepareEpochs(state, buried, device, account, route)
	const prepared = defined({
		...buried,
		expectedRevision: operation?.expectedRevision ?? device?.revision ?? 0,
		expectedAccountEpoch: buried.expectedAccountEpoch ?? account?.accountEpoch ?? 0,
		expectedDesktopEpoch: buried.expectedDesktopEpoch ?? account?.desktopEpoch ?? 0,
		expectedRouteEpoch: ROUTE_KINDS.has(buried.kind) ? buried.expectedEpoch
			: buried.expectedRouteEpoch ?? route?.routeEpoch ?? 0,
	})
	operationRule(prepared)
	return { ...state, pendingOps: [...state.pendingOps, prepared] }
}

/**
 * 用服务回执提交。`binding` 须复述 prepare 记下的请求哈希、三代际与决定；任何不符都
 * 拒绝且不消费待办（冲突保留待对账）。
 */
export function commitOperation(state, operationId, binding = {}) {
	const requestHash = binding.requestHash ?? binding.hash
	const operation = state.pendingOps.find(item => item.operationId === operationId)
	if (!operation) {
		const receipt = state.receipts.find(item => item.operationId === operationId)
		if (!receipt) throw new RelayAccessError('ACCESS_OPERATION_UNKNOWN', 'pending operation not found', { operationId })
		assertSameAs(receipt, { ...binding, requestHash }, 'replay')
		return { state, publish: false }
	}
	// origin 必须先于 needsReconcile 与任何代际比较：异源实体即使 epoch 不同也只报 origin 冲突。
	if (ROUTE_KINDS.has(operation.kind)) {
		if (binding.route && canonicalOrigin(binding.route.origin) !== operation.opOrigin) {
			throw broken('ACCESS_ORIGIN_MISMATCH', 'route binding origin does not match the operation')
		}
		const entity = state.accessRoutes?.[operation.routeId]
		if (entity && entity.origin !== operation.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'route entity origin does not match the operation')
	}
	if (ACCOUNT_KINDS.has(operation.kind) && binding.account
		&& canonicalOrigin(binding.account.origin) !== operation.opOrigin) {
		throw broken('ACCESS_ORIGIN_MISMATCH', 'account binding origin does not match the operation')
	}
	if (operation.kind === 'redeem' && state.targetOrigin !== null && state.targetOrigin !== operation.opOrigin) {
		throw broken('ACCESS_ORIGIN_MISMATCH', 'this desktop is already bound to another relay origin')
	}
	if (operation.needsReconcile) {
		throw new RelayAccessError('ACCESS_RECONCILE_REQUIRED', 'operation must be reconciled before it can commit', { operationId })
	}
	assertSameAs(operation, { ...binding, requestHash }, 'commitOperation')
	assertSameEpochs(operation, binding)
	// 按 kind 强制要求本次变更对应的绑定载荷，缺一不得消费待办。
	if (ACCOUNT_KINDS.has(operation.kind) && !binding.account) throw broken('ACCESS_ARGUMENT_INVALID', 'account operation requires the account binding')
	if (ROUTE_KINDS.has(operation.kind) && (!binding.route || !binding.device)) throw broken('ACCESS_ARGUMENT_INVALID', 'route operation requires the route binding')
	if (ROUTE_KINDS.has(operation.kind) && binding.expectedEpoch !== operation.expectedEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'route expectedEpoch does not match the prepared operation')
	assertRevisionCurrent(state, operation)
	assertAccountCurrent(state, operation)
	if (ROUTE_KINDS.has(operation.kind)) assertRouteCurrent(state, operation)
	const next = structuredClone(state)
	const receipt = { operationId, requestHash: operation.requestHash, committedAt: binding.committedAt ?? Date.now(),
		account: null, route: null, routeDecision: operation.routeDecision ?? null }
	if (ACCOUNT_KINDS.has(operation.kind)) bindAccount(next, operation, binding.account, receipt)
	if (ROUTE_KINDS.has(operation.kind)) bindRoute(next, operation, binding, receipt)
	next.pendingOps = next.pendingOps.filter(item => item.operationId !== operationId)
	next.receipts = [receipt, ...next.receipts].slice(0, RECEIPTS_LIMIT)
	const expected = operation.expectedRevision > 0 ? { devices: { [operation.subject.pairId]: operation.expectedRevision } } : undefined
	applyRevisionBumps(state, next)
	return { state: next, expected }
}

function assertRevisionCurrent(state, operation) {
	const pairId = operation.subject.pairId
	if (pairId === undefined) return
	const revision = state.devices[pairId]?.revision
	if (operation.expectedRevision === 0 ? revision !== undefined : revision !== operation.expectedRevision) {
		throw new RelayAccessError('ACCESS_REVISION_CONFLICT', 'device revision changed since preparation', { pairId })
	}
}

/** 兑换/恢复在已有账户时也必须核对桌面代际；轮换核对两项旧代际。 */
function assertAccountCurrent(state, operation) {
	const account = accountAt(state, operation.opOrigin)
	if (!account) {
		if (operation.expectedAccountEpoch !== 0 || operation.expectedDesktopEpoch !== 0) throw broken('ACCESS_EPOCH_CONFLICT', 'account appeared since preparation')
		return
	}
	if (account.accountEpoch !== operation.expectedAccountEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'account epoch changed since preparation')
	if (account.desktopEpoch !== operation.expectedDesktopEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'desktop epoch changed since preparation')
}

function assertRouteCurrent(state, operation) {
	const route = state.accessRoutes?.[operation.routeId]
	const current = route?.routeEpoch ?? 0
	if (current !== operation.expectedRouteEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'route epoch changed since preparation')
	if (operation.expectedRouteEpoch !== operation.expectedEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'route expectedEpoch does not match the prepared operation')
}

/** 账户绑定：核对 origin/owner 主体与预期代际，旧 epoch 已变或回执回退即拒绝。 */
function bindAccount(state, operation, account, receipt) {
	const origin = canonicalOrigin(account.origin)
	if (origin !== operation.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'account origin does not match the operation')
	if (operation.subject.ownerId !== undefined && operation.subject.ownerId !== account.ownerId) throw broken('ACCESS_SUBJECT_MISMATCH', 'account owner does not match the operation subject')
	const previous = accountAt(state, origin)
	const rotate = ROTATE_KINDS.has(operation.kind)
	if (rotate) {
		if (!previous) throw broken('ACCESS_EPOCH_CONFLICT', 'rotation requires an existing account')
		const field = operation.kind === 'rotate-desktop' ? 'desktopEpoch' : 'accountEpoch'
		const unchanged = field === 'desktopEpoch' ? 'accountEpoch' : 'desktopEpoch'
		if (account[field] !== previous[field] + 1) throw broken('ACCESS_EPOCH_CONFLICT', `rotation must advance ${field} by exactly one`)
		if (account[unchanged] !== previous[unchanged]) throw broken('ACCESS_EPOCH_CONFLICT', `rotation may not change ${unchanged}`)
	} else if (previous) {
		// 恢复/兑换回执必须仍属于当前账户代际；较旧回执不得回写授权材料。
		if (account.accountEpoch !== previous.accountEpoch || account.desktopEpoch !== previous.desktopEpoch) {
			throw broken('ACCESS_EPOCH_CONFLICT', 'account receipt does not match the current binding')
		}
	} else if (!Number.isSafeInteger(account.accountEpoch) || !Number.isSafeInteger(account.desktopEpoch)
		|| account.accountEpoch < 1 || account.desktopEpoch < 1) {
		throw broken('ACCESS_ARGUMENT_INVALID', 'account receipt is missing its epochs')
	}
	const accountToken = rotate && operation.kind === 'rotate-desktop' ? previous.accountToken : operation.candidates.accountToken
	const desktopToken = rotate && operation.kind === 'rotate-account' ? previous.desktopToken : operation.candidates.desktopToken
	const merged = {
		ownerId: account.ownerId ?? previous?.ownerId, relayDesktopId: account.relayDesktopId ?? previous?.relayDesktopId,
		accountEpoch: account.accountEpoch, desktopEpoch: account.desktopEpoch,
		accountToken: accountToken ?? account.accountToken ?? previous?.accountToken,
		desktopToken: desktopToken ?? account.desktopToken ?? previous?.desktopToken,
		verificationState: account.verificationState ?? 'verified',
	}
	if (typeof merged.ownerId !== 'string' || typeof merged.relayDesktopId !== 'string') throw broken('ACCESS_ARGUMENT_INVALID', 'account receipt is missing its identity')
	state.accountsByOrigin[origin] = defined(merged)
	if (state.targetOrigin === null) state.targetOrigin = origin
	receipt.account = { origin, ownerId: merged.ownerId, relayDesktopId: merged.relayDesktopId }
}

/** 策略闸门：迟到回包不得把已关闭的路由重新打开（或把刚开启的路由暂停）。 */
function assertRouteIntentAllowed(state, device, desiredState) {
	if (desiredState === 'revoked') return
	const open = state.policy.enabled === true && device.allowRelay === true
	if (desiredState === 'active' && !open) throw closed('relay was disabled before the route response arrived')
	if (desiredState === 'paused' && open) throw closed('relay was re-enabled before the paused response arrived')
	if (!ROUTE_STATE_SET.has(desiredState)) throw broken('ACCESS_ARGUMENT_INVALID', 'route state is not allowed')
}

/** 路由绑定：归属、请求状态、回执代际、期限与同代际材料变更全部核对。 */
function bindRoute(state, operation, binding, receipt) {
	const route = binding.route
	const device = state.devices[binding.device]
	if (!device) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'route binding requires a known device')
	if (operation.subject.pairId !== undefined && operation.subject.pairId !== binding.device) throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'route device does not match the operation subject')
	if (operation.subject.phoneKey !== undefined && operation.subject.phoneKey !== device.phoneKey) throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'phoneKey does not match the operation subject')
	const origin = canonicalOrigin(route.origin)
	if (origin !== operation.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the operation')
	const owner = accountAt(state, origin)
	if (!owner) throw broken('ACCESS_ORIGIN_MISMATCH', 'route origin has no bound account')
	if (operation.subject.ownerId !== undefined && owner.ownerId !== operation.subject.ownerId) throw broken('ACCESS_SUBJECT_MISMATCH', 'account owner changed since preparation')
	if (owner.accountEpoch !== operation.expectedAccountEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'account epoch changed since preparation')
	if (owner.desktopEpoch !== operation.expectedDesktopEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'desktop epoch changed since preparation')
	if (operation.routeId !== undefined && operation.routeId !== route.routeId) throw broken('ACCESS_OPERATION_CONFLICT', 'route binding id does not match the operation')
	// 一个 routeId 只能属于一个 pairId：跨设备复用会在撤销/换密时串房。
	const other = Object.entries(state.devices).find(([pairId, item]) => pairId !== binding.device
		&& item.selectedRoute?.kind === 'access' && item.selectedRoute.routeId === operation.routeId)
	if (other) throw broken('ACCESS_SUBJECT_MISMATCH', 'routeId is already owned by another device')
	if (state.pendingOps.some(op => op.operationId !== operation.operationId && op.routeId === operation.routeId
		&& op.subject?.pairId !== binding.device)) {
		throw broken('ACCESS_SUBJECT_MISMATCH', 'routeId is already pending for another device')
	}
	const previous = state.accessRoutes[operation.routeId]
	if (previous && previous.origin !== origin) throw broken('ACCESS_ORIGIN_MISMATCH', 'route entity origin does not match the operation')
	if (previous && (previous.ownerId !== owner.ownerId || previous.relayDesktopId !== owner.relayDesktopId
		|| (previous.pairId !== undefined && previous.pairId !== binding.device))) {
		throw broken('ACCESS_SUBJECT_MISMATCH', 'route ownership changed since preparation')
	}
	const previousEpoch = previous?.routeEpoch ?? 0
	if (operation.expectedRouteEpoch !== previousEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'route epoch changed since preparation')
	const returnedEpoch = route.routeEpoch
	if (!Number.isSafeInteger(returnedEpoch) || returnedEpoch < 0) throw broken('ACCESS_EPOCH_CONFLICT', 'route result has no epoch')
	const desiredState = operation.kind === 'route-create' ? 'active' : operation.state
	// 回执状态必须与请求意图一致，不能用另一状态覆盖已准备的 route-state。
	if (route.state !== desiredState) throw broken('ACCESS_EPOCH_CONFLICT', 'route receipt state does not match the requested state')
	const samePrevious = previous !== undefined && previous.remoteState === desiredState
	const sameState = operation.kind === 'route-state' && samePrevious && returnedEpoch === previousEpoch
	if (operation.kind === 'route-create') {
		if (returnedEpoch !== previousEpoch + 1) throw broken('ACCESS_EPOCH_CONFLICT', 'route result does not advance the route epoch')
	} else if (samePrevious) {
		// 同态响应只允许原代际复述；状态未变但代际增加是歧义回执。
		if (returnedEpoch !== previousEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'same-state route receipt may not change the route epoch')
	} else if (previous) {
		if (returnedEpoch !== previousEpoch + 1) throw broken('ACCESS_EPOCH_CONFLICT', 'route state change must advance the route epoch by exactly one')
	} else if (returnedEpoch !== 1) {
		throw broken('ACCESS_EPOCH_CONFLICT', 'new route must start at epoch one')
	}
	assertRouteIntentAllowed(state, device, desiredState)
	// 期限必须由本次回执显式给出，绝不用旧实体补齐。
	const rawExpiry = route.expiresAt
	// 兼容直接提交 R3 原始秒级回执；控制器的 routeBinding 通常已转毫秒。
	const expiresAt = Number.isSafeInteger(rawExpiry) && rawExpiry > 0 && rawExpiry < 100_000_000_000 ? rawExpiry * 1_000 : rawExpiry
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw broken('ACCESS_ARGUMENT_INVALID', 'route binding requires an expiry')
	const now = Number.isSafeInteger(binding.now) ? binding.now : Date.now()
	if (desiredState === 'active' && expiresAt <= now) throw new RelayAccessError('ACCESS_EXPIRED_RECEIPT', 'expired route receipt cannot become active')
	if (sameState) {
		// 同代际回执只能复述原值：不得借它延长有效期或替换手机凭据。
		if (expiresAt !== previous.expiresAt) throw broken('ACCESS_EPOCH_CONFLICT', 'same-epoch receipt may not extend the route expiry')
		if (route.phoneToken !== undefined && route.phoneToken !== previous.phoneToken) throw broken('ACCESS_EPOCH_CONFLICT', 'same-epoch receipt may not replace the phone token')
		if (route.resume !== undefined && route.resume !== previous.resume) throw broken('ACCESS_EPOCH_CONFLICT', 'same-epoch receipt may not replace the resume token')
	}
	const entity = routeEntity({
		routeId: operation.routeId, origin, ownerId: owner.ownerId, relayDesktopId: owner.relayDesktopId,
		routeEpoch: sameState ? previousEpoch : returnedEpoch, expiresAt,
		remoteState: desiredState === 'active' ? 'active' : desiredState === 'paused' ? 'paused' : desiredState === 'revoked' ? 'revoked' : 'unknown',
		// route-create（含换密）发布候选材料；route-state 只能沿用原实体。
		phoneToken: operation.kind === 'route-create' ? route.phoneToken ?? operation.candidates.phoneToken : previous?.phoneToken,
		resume: operation.kind === 'route-create' ? route.resume ?? operation.candidates.resume : previous?.resume,
		pairId: binding.device,
	})
	state.accessRoutes[operation.routeId] = entity
	const authorityState = entity.remoteState === 'active' ? 'granted' : entity.remoteState === 'revoked' ? 'revoked' : 'paused'
	state.devices[binding.device] = defined({
		...device, allowRelay: device.allowRelay, authorityState,
		selectedRoute: { kind: 'access', origin, routeId: operation.routeId },
		...(operation.routeDecision ? { routeDecision: operation.routeDecision } : {}),
		revision: (device.revision ?? 1) + 1,
	})
	receipt.route = { device: binding.device, origin, routeId: operation.routeId }
}

/** 兼容旧调用：以空状态为基线准备（store 内部用自己的基线）。 */
export function prepareFrom(state, operation) {
	return prepareOperation({ ...state, format: ACCESS_FORMAT }, operation)
}

/** 调试/测试用的候选白名单（与 schema 同源，避免两处漂移）。 */
export const candidateNames = kind => OPERATION_CANDIDATES[kind] ?? []
