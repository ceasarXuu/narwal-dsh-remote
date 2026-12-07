// 服务回执 → store 提交绑定的纯函数（#9 D2-B）。
//
// 回执只说明服务端已提交什么。按 kind 先校验**本次变更对应的字段**；缺失或回退即抛
// `ACCESS_RECEIPT_INVALID`，由调用方保留待对账，绝不用旧值补变更项。
import { RelayAccessError, defined } from './relay-access-schema.js'

export const operationEpochs = op => ({
	expectedEpoch: op.expectedEpoch, expectedAccountEpoch: op.expectedAccountEpoch,
	expectedDesktopEpoch: op.expectedDesktopEpoch, expectedRouteEpoch: op.expectedRouteEpoch,
})

const invalid = message => new RelayAccessError('ACCESS_RECEIPT_INVALID', message)
const int = (value, label) => {
	if (!Number.isSafeInteger(value) || value < 1) throw invalid(`${label} is missing from the receipt`)
	return value
}
const text = (value, label) => {
	if (typeof value !== 'string' || !value) throw invalid(`${label} is missing from the receipt`)
	return value
}

/** R3 的 expiresAt 是 Unix 秒；到本地统一转毫秒（毫秒值原样通过）。 */
export function expiresAtMillis(value) {
	if (!Number.isSafeInteger(value) || value < 1) throw invalid('expiresAt is missing from the receipt')
	return value < 100_000_000_000 ? value * 1_000 : value
}

/** 账户回执：兑换/恢复必须完整；两种换密只要求本次变化的代际，旧字段沿用当前绑定。 */
export function accountBinding(origin, previous, receipt, tokens, kind) {
	if (kind === 'rotate-account') {
		if (!previous) throw invalid('rotation requires an existing account')
		if (text(receipt.ownerId, 'ownerId') !== previous.ownerId) throw invalid('ownerId changed during account rotation')
		if (receipt.relayDesktopId !== undefined && receipt.relayDesktopId !== previous.relayDesktopId) throw invalid('relayDesktopId changed during account rotation')
		if (receipt.desktopEpoch !== undefined && receipt.desktopEpoch !== previous.desktopEpoch) throw invalid('desktop epoch may not change during account rotation')
		const accountEpoch = int(receipt.accountEpoch, 'accountEpoch')
		if (accountEpoch !== previous.accountEpoch + 1) throw invalid('account epoch must advance by exactly one')
		return defined({
			origin, ownerId: previous.ownerId, relayDesktopId: previous.relayDesktopId,
			accountEpoch, desktopEpoch: previous.desktopEpoch,
			accountToken: tokens.accountToken, desktopToken: previous.desktopToken, verificationState: 'verified',
		})
	}
	if (kind === 'rotate-desktop') {
		if (!previous) throw invalid('rotation requires an existing account')
		if (text(receipt.relayDesktopId, 'relayDesktopId') !== previous.relayDesktopId) throw invalid('relayDesktopId changed during desktop rotation')
		if (receipt.ownerId !== undefined && receipt.ownerId !== previous.ownerId) throw invalid('ownerId changed during desktop rotation')
		if (receipt.accountEpoch !== undefined && receipt.accountEpoch !== previous.accountEpoch) throw invalid('account epoch may not change during desktop rotation')
		const desktopEpoch = int(receipt.desktopEpoch, 'desktopEpoch')
		if (desktopEpoch !== previous.desktopEpoch + 1) throw invalid('desktop epoch must advance by exactly one')
		return defined({
			origin, ownerId: previous.ownerId, relayDesktopId: previous.relayDesktopId,
			accountEpoch: previous.accountEpoch, desktopEpoch,
			accountToken: previous.accountToken, desktopToken: tokens.desktopToken, verificationState: 'verified',
		})
	}
	// redeem / recover：账户与桌面身份、两项代际都必须是本次回执明确给出的。
	return defined({
		origin,
		ownerId: text(receipt.ownerId, 'ownerId'),
		relayDesktopId: text(receipt.relayDesktopId, 'relayDesktopId'),
		accountEpoch: int(receipt.accountEpoch, 'accountEpoch'),
		desktopEpoch: int(receipt.desktopEpoch, 'desktopEpoch'),
		accountToken: tokens.accountToken, desktopToken: tokens.desktopToken, verificationState: 'verified',
	})
}

/** 路由回执：routeId/epoch/state/expiresAt 必须由服务端给出；凭据按操作类型取候选或原实体。 */
export function routeBinding(route, receipt, candidates, kind) {
	if (receipt.routeId !== route.routeId) throw invalid('routeId is missing or does not match the operation')
	if (!['active', 'paused', 'revoked'].includes(receipt.state)) throw invalid('route state is missing from the receipt')
	if (kind === 'route-state') {
		if (receipt.phoneToken !== undefined && receipt.phoneToken !== route.phoneToken) throw invalid('route-state may not replace the phone token')
		if (receipt.resume !== undefined && receipt.resume !== route.resume) throw invalid('route-state may not replace the resume token')
	}
	const phoneToken = kind === 'route-create' ? text(candidates.phoneToken, 'phoneToken') : route.phoneToken
	const resume = kind === 'route-create' ? text(candidates.resume, 'resume') : route.resume
	return defined({
		device: route.device, origin: route.origin, routeId: route.routeId,
		routeEpoch: Number.isSafeInteger(receipt.routeEpoch) && receipt.routeEpoch >= 1 ? receipt.routeEpoch : invalid('routeEpoch is missing from the receipt'),
		state: receipt.state,
		expiresAt: expiresAtMillis(receipt.expiresAt),
		phoneToken, resume,
	})
}
