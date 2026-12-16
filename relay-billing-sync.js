// Relay 计费与 relay-access 的接线（#10 D）。
//
// 这里做四件事：从 access 状态取该路由的桌面凭据、把权益变化收敛到 localWeb grant、
// 在 Noise 激活后拉取快照，并把首份与后续权益事件封装成标准 Noise 业务帧下发。
// 控制器/传输层不直接持有 HTTP 细节。activated 之后的任何账单事件都必须带业务帧标志。
import { RelayBilling } from './relay-billing.js'
import { repairStuckCommercialAccessState, selectedRoute } from './relay-access-session.js'
import { revokeLocalWeb } from './local-web.js?websocket-preview'

export const BILLING_NOTIFICATION = 'narwal.billing.entitlement'
const DAY = 86_400_000

async function syncAccessRouteLifecycle(relay, event) {
	if (typeof relay?.access?.update !== 'function' || typeof relay?.access?.load !== 'function') return
	const snapshot = event?.snapshot
	const routeId = event?.routeId
	if (!snapshot || !routeId) return
	const nextRemoteState = snapshot.canRelay === true ? 'active' : 'paused'
	const nextExpiresAt = snapshot.canRelay === true
		? (snapshot.entitlementEndsAt ?? Date.now() + 3650 * DAY)
		: null
	const repairedPairs = []
	await relay.access.update(() => relay.access.load(), current => {
		const route = current?.accessRoutes?.[routeId]
		if (!route) return current
		const effectiveExpiresAt = nextExpiresAt !== null ? nextExpiresAt : route.expiresAt
		const routeChanged = route.remoteState !== nextRemoteState || route.expiresAt !== effectiveExpiresAt
		const devices = current?.devices ? { ...current.devices } : {}
		if (routeChanged) {
			for (const [pairId, device] of Object.entries(devices)) {
				if (device?.selectedRoute?.kind === 'access' && device.selectedRoute.routeId === routeId) {
					devices[pairId] = { ...device, revision: (Number.isSafeInteger(device.revision) ? device.revision : 0) + 1 }
				}
			}
		}
		const base = routeChanged ? {
			...current, devices,
			accessRoutes: { ...current.accessRoutes, [routeId]: { ...route, remoteState: nextRemoteState, expiresAt: effectiveExpiresAt } },
		} : current
		const repaired = snapshot.canRelay === true ? repairStuckCommercialAccessState(base) : null
		if (!routeChanged && !repaired) return current
		if (repaired) {
			for (const [pairId, dev] of Object.entries(repaired.devices)) {
				if (dev.allowRelay === true && base.devices?.[pairId]?.allowRelay !== true && dev.selectedRoute?.routeId === routeId) {
					repairedPairs.push(pairId)
				}
			}
		}
		return repaired ?? base
	})
	for (const pairId of repairedPairs) {
		try { relay.startDialer?.(relay.pairings?.paired?.(pairId)) } catch { /* best-effort */ }
	}
}

function credentialsFor(relay, pairId) {
	try {
		const { route, account } = selectedRoute(relay.access.verify(), pairId)
		if (!route || !account?.desktopToken) return null
		if (account.ownerId !== route.ownerId || account.relayDesktopId !== route.relayDesktopId) return null
		return { origin: route.origin, routeId: route.routeId, desktopToken: account.desktopToken }
	} catch {
		return null
	}
}

/** 权益降级/额度耗尽/换路时，立即关闭该路由下已打开的预览与在途流。 */
function shouldRevoke(event) {
	if (event?.type === 'exhausted' || event?.type === 'rotation' || event?.routeChanged === true) return true
	if (event?.previousConnectionGen != null && event.previousConnectionGen !== event.connectionGen) return true
	const snapshot = event?.snapshot
	if (!snapshot) return false
	if (snapshot.canRelayLocalWeb !== true || snapshot.canRelay !== true) return true
	return snapshot.usage.limitBytes !== null && snapshot.usage.usedBytes >= snapshot.usage.limitBytes
}

/** 撤销只命中受影响的 `(routeId, connectionGen)`；已切到直连的预览不被误关。 */
function revocationTarget(event) {
	if (event?.routeChanged === true || event?.type === 'rotation' ||
		(event?.previousConnectionGen != null && event.previousConnectionGen !== event.connectionGen)) {
		return { routeId: event.previousRouteId ?? event.routeId,
			connectionGen: event.previousConnectionGen ?? event.connectionGen, current: false }
	}
	return { routeId: event.routeId, connectionGen: event.connectionGen, current: event.current !== false }
}

/** JSON-RPC 通知：首帧与实时事件都走这里，由 RelaySecureSocket 加业务帧标志。 */
export function billingNotification(billing, pairId) {
	const activation = billing?.activation?.(pairId)
	const connection = billing?.connection?.(pairId)
	if (!activation?.entitlement || !connection) return null
	return {
		jsonrpc: '2.0',
		method: BILLING_NOTIFICATION,
		params: { routeId: connection.routeId, connectionGen: connection.connectionGen, entitlement: activation.entitlement },
	}
}

/** 只发标准业务帧；绝不在这里用 sendControl 发裸 JSON，否则手机会把首字节当成分段标志。 */
export function notifyBilling(billing, pairId, adapter) {
	if (!billing || !adapter || adapter.closed || adapter.transport !== 'relay') return false
	const notification = billingNotification(billing, pairId)
	if (!notification) return false
	try { adapter.send(JSON.stringify(notification), undefined, false, undefined, { compress: false }); return true } catch { return false }
}

export function createRelayBilling(relay) {
	const lifecycleChains = new Map()
	const runRouteSync = (pairId, task) => {
		const prev = lifecycleChains.get(pairId) ?? Promise.resolve()
		const next = prev.catch(() => {}).then(task).finally(() => {
			if (lifecycleChains.get(pairId) === next) lifecycleChains.delete(pairId)
		})
		lifecycleChains.set(pairId, next)
		return next
	}
	const billing = new RelayBilling({
		http: relay.http,
		credentials: pairId => credentialsFor(relay, pairId),
		onChange: event => {
			if (shouldRevoke(event)) {
				try { revokeLocalWeb(relay.bridge, event.pairId, revocationTarget(event)) } catch { /* bridge may be tearing down */ }
			}
			if (event.type === 'entitlement' && event.current !== false) {
				const applyDialerLifecycle = () => {
					try {
						if (event.snapshot?.canRelay === true) {
							const record = relay.pairings?.paired?.(event.pairId)
							if (record) relay.startDialer?.(record)
						} else relay.dialer?.stop?.(event.pairId)
					} catch { /* dialing is best-effort */ }
				}
				if (event.snapshot?.canRelay !== true) {
					try { relay.dialer?.stop?.(event.pairId) } catch { /* dialing is best-effort */ }
				}
				if (typeof relay?.access?.update === 'function' && typeof relay?.access?.load === 'function') {
					void runRouteSync(event.pairId, async () => {
						await syncAccessRouteLifecycle(relay, event)
						applyDialerLifecycle()
					}).catch(() => { /* best-effort */ })
				} else {
					applyDialerLifecycle()
				}
			}
			// 仅在 activated 后的权益/用量事件推送业务帧；rotation 只做旧代际撤销，绝不抢在 activated 之前发帧。
			if (event.current !== false && event.type !== 'rotation') {
				notifyBilling(billing, event.pairId, relay.active?.get(event.pairId))
			}
		},
	})
	// 传输入口只认 `bridge.billing`：未装配时为 null，既有直连行为不变。
	billing.flushLifecycle = pairId => lifecycleChains.get(pairId) ?? Promise.resolve()
	if (relay.bridge) relay.bridge.billing = billing
	return billing
}

/**
 * 激活后异步刷新该路由的归属与权益；只有手机回显了 `relayBillingV1` 才下发快照。
 * 失败按 `narwal/billing-unavailable` 语义处理：下次传输入口会拒绝新的商业字节，
 * 但文字聊天与直连不受影响。
 */
export function pushBillingActivation(billing, pairId, adapter, echoed = false, transport = 'relay', connectionGen) {
	if (!billing || typeof billing.sync !== 'function' || transport !== 'relay') return
	const generation = Number.isSafeInteger(connectionGen) && connectionGen > 0 ? connectionGen : undefined
	if (generation) billing.beginConnection(pairId, { connectionGen: generation })
	void billing.sync(pairId, { attach: true, ...(generation ? { connectionGen: generation } : {}) }).then(() => {
		if (!echoed || !adapter || adapter.closed) return
		notifyBilling(billing, pairId, adapter)
	}).catch(() => {})
}
