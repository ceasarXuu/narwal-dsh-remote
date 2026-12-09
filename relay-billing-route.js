// 首次路由准备与 Claim 交付（#10 D / addendum §1）。
//
// 手机在已认证的 LAN/Tailscale 通道上把一次性 `claimToken` 交给桌面；桌面直接调用
// Relay `POST /v3/billing/routes/attach`，把全新 Free 路由（或既有路由的幂等重挂）
// 归属到 `(user, hostId)`，保存 `routeId` + `desktopToken`，再把手机需要的
// `{ routeId, mobileToken, relayUrl, entitlement }` 原路返回。
import { strictRelayOrigin } from './relay-origin.js'
import { emptyAccessState } from './relay-access-schema.js'
import { selectedRoute } from './relay-access-session.js'
import { translateBillingError } from './relay-billing-http.js'
import {
	billingUnavailable, billingUpdateRequired, readEntitlement,
} from './relay-billing-snapshot.js'

// Relay 发放 `UUID.64hex`；旧服务端纯 64hex 仍兼容。
const CLAIM = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.)?[0-9a-f]{64}$/i
const TOKEN = /^[0-9a-f]{64}$/
const ROUTE = /^[0-9a-f]{32}$/
const HOST = /^(?=.{1,128}$)(?:desktop:)?[A-Za-z0-9._~-]+$/
const DAY = 86_400_000

function routeRecord(state, pairId, { origin, routeId, ownerId, relayDesktopId, desktopToken, mobileToken, entitlement, now }) {
	const existing = state.accessRoutes?.[routeId]
	const phoneToken = mobileToken ?? existing?.phoneToken
	if (!TOKEN.test(phoneToken ?? '')) throw billingUpdateRequired('mobile-token')
	const account = state.accountsByOrigin?.[origin]
	return {
		account: {
			ownerId, relayDesktopId, desktopToken,
			accountEpoch: account?.accountEpoch ?? 1, desktopEpoch: account?.desktopEpoch ?? 1,
			verificationState: 'verified',
		},
		route: {
			routeId, origin, ownerId, relayDesktopId,
			routeEpoch: existing?.routeEpoch ?? 1,
			expiresAt: entitlement.entitlementEndsAt ?? now + 3650 * DAY,
			remoteState: entitlement.canRelay === true ? 'active' : 'paused',
			phoneToken,
			...(existing?.resume ? { resume: existing.resume } : {}),
			pairId,
		},
	}
}

/** 锁内把新路由归属到设备；不依赖旧邀请账户或旧邀请额度。 */
async function persistRoute(relay, pairId, material) {
	const desktopId = relay.bridge?.store?.getDesktopId?.() ?? material.relayDesktopId
	const relayDesktopId = typeof desktopId === 'string' && HOST.test(desktopId) ? desktopId : material.relayDesktopId
	const { record } = selectedRoute(relay.access.verify() ?? emptyAccessState(), pairId)
	const now = Date.now()
	await relay.access.update(() => relay.access.load(), current => {
		const existing = current.accountsByOrigin?.[material.origin]
		if (existing && material.ownerId && existing.ownerId !== material.ownerId) {
			throw billingUnavailable('route-owner-mismatch')
		}
		const built = routeRecord(current, pairId, {
			...material, relayDesktopId, desktopToken: material.desktopToken,
			mobileToken: material.mobileToken ?? record?.phoneToken, now,
		})
		const devices = { ...current.devices }
		const device = devices[pairId] ?? {
			allowRelay: current.policy.defaultAllowRelay === true, authorityState: 'unconfigured', revision: 1,
		}
		devices[pairId] = {
			...device,
			selectedRoute: { kind: 'access', origin: material.origin, routeId: material.routeId },
		}
		return {
			state: {
				...current,
				targetOrigin: material.origin,
				accountsByOrigin: { ...current.accountsByOrigin, [material.origin]: built.account },
				accessRoutes: { ...current.accessRoutes, [material.routeId]: built.route },
				devices,
			},
		}
	})
	return relay.access.verify()
}

/**
 * 已认证直连上的 RPC 入口。返回给手机的材料只走同一 Noise 通道；不写任何明文日志。
 * `relayUrl` 必须是严格 canonical origin，避免把内嵌凭据回显给手机。
 */
export async function prepareBillingRoute(relay, pairId, args = {}) {
	if (typeof args.claimToken !== 'string' || !CLAIM.test(args.claimToken)) {
		throw billingUpdateRequired('claim-token')
	}
	const hostId = args.hostId ?? relay.bridge?.store?.getDesktopId?.()
	if (typeof hostId !== 'string' || !HOST.test(hostId)) throw billingUpdateRequired('host-id')
	const origin = strictRelayOrigin(args.relayUrl)
	if (!origin) throw billingUpdateRequired('relay-url')
	let state
	try { state = relay.access.verify() } catch { throw billingUnavailable('route-access-unreadable') }
	// 全新安装从未发布过 access 时 verify() 返回 null：首次 Free 路由仍必须能登记。
	const { route, account } = selectedRoute(state ?? emptyAccessState(), pairId)
	const connection = relay.billing?.connection(pairId)
	let attached
	try {
		attached = await relay.http.billingAttach({
			origin, claimToken: args.claimToken, hostId,
			...(route ? { routeId: route.routeId } : {}),
			...(account?.desktopToken ? { desktopToken: account.desktopToken } : {}),
		})
	} catch (error) {
		throw translateBillingError(error, null)
	}
	const routeId = attached?.routeId ?? route?.routeId
	if (!ROUTE.test(routeId ?? '')) throw billingUpdateRequired('route-id')
	const desktopToken = attached?.desktopToken ?? account?.desktopToken
	if (!TOKEN.test(desktopToken ?? '')) throw billingUpdateRequired('desktop-token')
	const mobileToken = attached?.mobileToken ?? route?.phoneToken
	if (!TOKEN.test(mobileToken ?? '')) throw billingUpdateRequired('mobile-token')
	let entitlement
	try { entitlement = readEntitlement(attached?.entitlement ?? attached) } catch (error) {
		if (error?.code) throw error
		throw billingUpdateRequired('entitlement-missing')
	}
	const ownerId = typeof attached?.userId === 'string' && attached.userId ? attached.userId : entitlement.userId
	await persistRoute(relay, pairId, {
		origin, routeId, ownerId, desktopToken, mobileToken, entitlement,
		relayDesktopId: attached?.relayDesktopId ?? relay.bridge?.store?.getDesktopId?.() ?? 'desktop',
	})
	const generation = connection?.connectionGen ?? 1
	relay.billing.beginConnection(pairId, { routeId, connectionGen: generation })
	relay.billing.bind(pairId, entitlement, { routeId, connectionGen: generation })
	// Free 首次落盘的路由先保持 paused；购买解锁后由权益刷新重新拉起这条拨号链。
	try { relay.startDialer?.(relay.pairings?.paired?.(pairId)) } catch { /* dialing is best-effort */ }
	return { routeId, mobileToken, relayUrl: origin, entitlement }
}
