// 未确认撤销的目标枚举、持久化与对账（#9 D2-B）。
import { RelayHttpError } from './relay-access-http.js'
import { RelayAccessError, ROUTE_KINDS } from './relay-access-schema.js'

const keyOf = target => `${target.origin}\u0000${target.routeId}`

/** 锁内枚举该配对全部撤销目标：未选中实体、选中实体和全部路由待办。 */
export function revocationTargets(state, pairId) {
	const targets = new Map(), routes = new Map()
	const add = raw => {
		const target = { ...raw, pairId }
		const key = keyOf(target)
		const routeIdOwner = routes.get(target.routeId)
		if (routeIdOwner !== undefined && routeIdOwner !== target.origin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'one routeId has conflicting origins')
		routes.set(target.routeId, target.origin)
		const current = targets.get(key)
		if (!current) { targets.set(key, target); return }
		const merged = { ...current, ...target, expectedRouteEpoch: current.expectedRouteEpoch,
			pendingIds: [...new Set([...(current.pendingIds ?? []), ...(target.pendingIds ?? [])])] }
		// 首个非空 pendingId 固定为撤销 ID 来源，后续目标不得覆盖。
		merged.pendingId = current.pendingId || target.pendingId
		merged.createPendingId = current.createPendingId || target.createPendingId
		targets.set(key, merged)
	}
	for (const route of Object.values(state.accessRoutes ?? {})) {
		if (route.pairId === pairId) add({ origin: route.origin, routeId: route.routeId, expectedRouteEpoch: route.routeEpoch })
	}
	const selected = state.devices?.[pairId]?.selectedRoute
	if (selected?.kind === 'access') {
		const route = state.accessRoutes?.[selected.routeId]
		if (route) add({ origin: route.origin, routeId: route.routeId, expectedRouteEpoch: route.routeEpoch })
	}
	for (const op of state.pendingOps ?? []) {
		if (op.subject?.pairId !== pairId || !ROUTE_KINDS.has(op.kind) || !op.routeId) continue
		// 已保留的异源非撤销 route-state 异常待办不得阻塞对真实路由的本地拒绝与解绑撤销。
		const existingOrigin = routes.get(op.routeId)
		if (existingOrigin !== undefined && existingOrigin !== op.opOrigin && op.kind === 'route-state' && op.state !== 'revoked') {
			continue
		}
		add({ origin: op.opOrigin, routeId: op.routeId, expectedRouteEpoch: op.expectedRouteEpoch ?? 0,
			pendingId: op.kind === 'route-state' && op.state === 'revoked' ? op.operationId : undefined,
			pendingIds: [op.operationId], createPendingId: op.kind === 'route-create' && op.expectedRouteEpoch === 0 ? op.operationId : undefined })
	}
	return [...targets.values()]
}

/** 先把撤销目标持久化；已有撤销记录复用原 operationId，绝不重造。 */
export function persistRevocations(state, targets, { now = Date.now(), newId } = {}) {
	const revocations = [...(state.revocations ?? [])], owners = new Map()
	const claim = (id, target) => {
		if (!id) return
		const owner = owners.get(id)
		if (owner && (owner.routeId !== target.routeId || owner.origin !== target.origin)) {
			throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'pending id is already frozen to another route')
		}
		owners.set(id, { routeId: target.routeId, origin: target.origin })
	}
	for (const record of revocations) {
		for (const id of record.pendingIds ?? []) claim(id, record)
		claim(record.createPendingId, record)
	}
	for (const target of targets) {
		for (const id of target.pendingIds ?? []) claim(id, target)
		claim(target.pendingId, target)
		claim(target.createPendingId, target)
		let record = revocations.find(item => item.origin === target.origin && item.routeId === target.routeId)
		if (!record) {
			record = { origin: target.origin, routeId: target.routeId,
				operationId: target.pendingId ?? newId(), expectedRouteEpoch: target.expectedRouteEpoch,
				state: 'revoked', createdAt: now, pairId: target.pairId,
				pendingIds: target.pendingIds ?? [], ...(target.createPendingId ? { createPendingId: target.createPendingId } : {}) }
			revocations.push(record)
		}
		target.operationId = record.operationId
		target.expectedRouteEpoch = record.expectedRouteEpoch
	}
	return { ...state, revocations }
}

function shouldClearTargetOrigin(current, devices, routes) {
	if (current.targetOrigin === null) return false
	const hasActiveDevice = Object.values(devices ?? {}).some(
		device => device && device.authorityState !== 'revoked' && Boolean(device.selectedRoute && device.selectedRoute !== 'none'),
	)
	if (hasActiveDevice) return false
	const hasActiveOriginRoute = Object.values(routes ?? {}).some(
		route => route && route.origin === current.targetOrigin && route.remoteState !== 'revoked',
	)
	return !hasActiveOriginRoute
}

export async function reconcileRevocation({ store, http, tx, assertConverged = () => {} }, revocation, { keepRevocation = false, cleanupPair = false } = {}) {
	assertConverged()
	const state = store.verify()
	const route = state.accessRoutes?.[revocation.routeId]
	if (route && route.origin !== revocation.origin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'revocation origin does not match the route entity')
	const account = state.accountsByOrigin?.[revocation.origin]
	if (!account?.desktopToken) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'no desktop credential for revocation')
	const allowed = new Set(revocation.pendingIds ?? [])
	const createOp = revocation.createPendingId
		? state.pendingOps.find(op => op.operationId === revocation.createPendingId)
		: undefined
	if (createOp && (createOp.opOrigin !== revocation.origin || createOp.routeId !== revocation.routeId || !allowed.has(createOp.operationId))) {
		throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'frozen create operation does not match the revocation target')
	}
	let expected = Math.max(revocation.expectedRouteEpoch ?? 0, route?.routeEpoch ?? 0)
	if (expected === 0 && createOp) {
		try {
			const created = await tx.recoverPending(createOp)
			if (created?.routeId !== revocation.routeId || created.routeEpoch !== 1) throw new RelayAccessError('ACCESS_RECOVER_PENDING', 'route creation did not confirm the target at epoch one')
			expected = 1
		} catch (error) {
			if (error?.code === 'ACCESS_RECOVER_PENDING' || (error instanceof RelayHttpError && [401, 404].includes(error.status))) {
				throw new RelayAccessError('ACCESS_RECOVER_PENDING', 'route creation is not confirmed yet')
			}
			throw error
		}
	}
	if (expected === 0) throw new RelayAccessError('ACCESS_RECOVER_PENDING', 'revocation has no confirmed route epoch yet')
	let receipt
	try {
		receipt = await http.recoverOperation({ origin: revocation.origin, credential: account.desktopToken,
			credentialRole: 'desktop', operationId: revocation.operationId })
	} catch (error) {
		if (!(error instanceof RelayHttpError) || ![401, 404].includes(error.status)) throw error
		try {
			receipt = await http.setRouteState({ origin: revocation.origin, desktopToken: account.desktopToken,
				routeId: revocation.routeId, operationId: revocation.operationId, expectedRouteEpoch: expected, state: 'revoked' })
		} catch (stateError) {
			const info = stateError?.payload ?? stateError?.details ?? null
			const serverEpoch = Number(info?.routeEpoch ?? info?.details?.routeEpoch ?? info?.route?.routeEpoch ?? info?.currentEpoch)
			if (stateError instanceof RelayHttpError && stateError.status === 409 && Number.isSafeInteger(serverEpoch) && serverEpoch > expected) {
				receipt = await http.setRouteState({ origin: revocation.origin, desktopToken: account.desktopToken,
					routeId: revocation.routeId, operationId: revocation.operationId, expectedRouteEpoch: serverEpoch, state: 'revoked' })
			} else {
				throw stateError
			}
		}
	}
	if (receipt?.state !== 'revoked' || receipt.routeId !== revocation.routeId) {
		throw new RelayAccessError('ACCESS_RECOVER_PENDING', 'remote revocation is not confirmed yet')
	}
	// 删除流程只做远端确认；待办/设备/路线/撤销记录全部留给最终同一事务。
	if (keepRevocation) return
	await store.update(() => store.load(), current => {
		// 持锁后、落盘前复查冻结闸门；只清理冻结快照中且 origin/身份匹配的待办。
		assertConverged()
		const pendingOps = current.pendingOps.filter(op => {
			if (!allowed.has(op.operationId)) return true
			if (op.opOrigin !== revocation.origin || op.routeId !== revocation.routeId) {
				throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'frozen pending operation does not match the revocation target')
			}
			return false
		})
		let devices = current.devices, accessRoutes = current.accessRoutes
		if (cleanupPair && revocation.pairId) {
			const routes = { ...current.accessRoutes }, device = current.devices[revocation.pairId]
			const entity = routes[revocation.routeId]
			if (entity && entity.origin !== revocation.origin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the frozen revocation target')
			if (entity && (entity.pairId === revocation.pairId || device?.selectedRoute?.routeId === revocation.routeId)) delete routes[revocation.routeId]
			accessRoutes = routes
			const { [revocation.pairId]: _removed, ...rest } = current.devices
			devices = rest
		}
		return { state: { ...current, devices, accessRoutes, pendingOps,
			...(shouldClearTargetOrigin(current, devices, accessRoutes) ? { targetOrigin: null } : {}),
			revocations: keepRevocation ? current.revocations : (current.revocations ?? []).filter(item => item.operationId !== revocation.operationId) } }
	})
}

/** 删除配对最终事务：核对冻结快照 origin 后一次性移除设备、路由与已确认撤销/待办。 */
export function finalizeRevokedPairingState(current, pairId, snapshot, confirmed) {
	const item = current.devices[pairId], routes = { ...current.accessRoutes }
	for (const target of snapshot.targets) {
		const route = routes[target.routeId]; if (!route) continue
		if (route.origin !== target.origin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the frozen revocation target')
		if (route.pairId === pairId || item?.selectedRoute?.routeId === target.routeId) delete routes[target.routeId]
	}
	if (item?.selectedRoute?.kind === 'access') {
		const route = routes[item.selectedRoute.routeId], target = snapshot.targets.find(value => value.routeId === item.selectedRoute.routeId)
		if (route && (!target || target.origin !== route.origin || route.origin !== item.selectedRoute.origin)) {
			throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'selected route origin does not match the frozen revocation target')
		}
		if (target) delete routes[item.selectedRoute.routeId]
	}
	const { [pairId]: _removed, ...devices } = current.devices, frozen = new Map(), confirmedPending = new Set()
	for (const record of snapshot.records) {
		const ids = record.pendingIds ?? (record.createPendingId ? [record.createPendingId] : [])
		for (const id of ids) {
			const owner = frozen.get(id)
			if (owner && (owner.routeId !== record.routeId || owner.origin !== record.origin)) {
				throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'frozen pending id maps to conflicting targets')
			}
			frozen.set(id, { routeId: record.routeId, origin: record.origin })
		}
		if (confirmed.has(record.operationId)) for (const id of ids) confirmedPending.add(id)
	}
	const pendingOps = current.pendingOps.filter(op => {
		const target = frozen.get(op.operationId)
		if (!target) {
			// 解绑后清理该设备遗留的未冻结非撤销 route-state（含异源异常待办），保留真实冻结撤销记录。
			if (op.subject?.pairId === pairId && op.kind === 'route-state' && op.state !== 'revoked') return false
			return true
		}
		if (op.routeId !== target.routeId || op.opOrigin !== target.origin) {
			throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'pending origin does not match its frozen revocation target')
		}
		if (confirmedPending.has(op.operationId)) return false
		return op.kind === 'route-create' || (op.kind === 'route-state' && op.state === 'revoked')
	})
	return {
		...current,
		...(shouldClearTargetOrigin(current, devices, routes) ? { targetOrigin: null } : {}),
		devices,
		accessRoutes: routes,
		pendingOps,
		revocations: (current.revocations ?? []).filter(entry => !confirmed.has(entry.operationId)),
	}
}

/** 执行完整配对撤销流程：冻结目标 -> 停拨断连 -> 远端确认 -> 原子清理本地状态。 */
export async function executeRevokePairing({ store, http, tx, now, newId, assertConverged, readState, stopDialer, terminate }, pairId) {
	assertConverged()
	let snapshot
	await store.update(() => store.load(), current => {
		const targets = revocationTargets(current, pairId), next = persistRevocations(current, targets, { now: now(), newId })
		snapshot = { targets, records: (next.revocations ?? []).filter(record => record.pairId === pairId || targets.some(target => target.routeId === record.routeId && target.origin === record.origin)) }
		const device = current.devices[pairId]
		return { state: device ? { ...next, devices: { ...next.devices, [pairId]: { ...device, allowRelay: false, authorityState: 'revoked' } } } : next }
	})
	stopDialer(pairId)
	try { terminate?.(pairId) } catch { /* best effort */ }
	const confirmed = new Set()
	for (const target of snapshot.targets) {
		const record = readState().revocations.find(item => item.origin === target.origin && item.routeId === target.routeId)
		if (!record) continue
		try {
			await reconcileRevocation({ store, http, tx, assertConverged }, record, { keepRevocation: true })
			confirmed.add(record.operationId)
		} catch (error) {
			if (error?.code === 'ACCESS_READONLY' || error?.code === 'ACCESS_ORIGIN_MISMATCH') throw error
		}
	}
	await store.update(() => store.load(), current => {
		assertConverged()
		return { state: finalizeRevokedPairingState(current, pairId, snapshot, confirmed) }
	})
}
