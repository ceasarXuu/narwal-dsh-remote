// 首次路由准备与 Claim 交付（#10 D / addendum §1）。
//
// 手机在已认证的 LAN/Tailscale 通道上把一次性 `claimToken` 交给桌面；桌面直接调用
// Relay `POST /v3/billing/routes/attach`，把全新 Free 路由（或既有路由的幂等重挂）
// 归属到 `(user, hostId)`，保存 `routeId` + `desktopToken`，再把手机需要的
// `{ routeId, mobileToken, relayUrl, entitlement }` 原路返回。
import { configuredRelayUrl, DEFAULT_RELAY_URL, strictRelayOrigin } from './relay-origin.js'
import { emptyAccessState } from './relay-access-schema.js'
import { isLegacyDefaultOffPolicy, isStuckCommercialDevice, relayAccessActivation, selectedRoute } from './relay-access-session.js'
import { translateBillingError } from './relay-billing-http.js'
import {
	BILLING_CODES, billingUnavailable, billingUpdateRequired, businessQuotaExhausted, readEntitlement,
} from './relay-billing-snapshot.js'

// Relay 发放 `UUID.64hex`；旧服务端纯 64hex 仍兼容。
const CLAIM = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.)?[0-9a-f]{64}$/i
const TOKEN = /^[0-9a-f]{64}$/
const ROUTE = /^[0-9a-f]{32}$/
const HOST = /^(?=.{1,128}$)(?:desktop:)?[A-Za-z0-9._~-]+$/
const DAY = 86_400_000
const APPROVED_RELAY_SUFFIXES = ['.astropath.work', '.xuyutech.com']
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function isApprovedRelayOrigin(relay, origin) {
	const configured = configuredRelayUrl(relay?.bridge)
	if (origin === configured || origin === DEFAULT_RELAY_URL) return true
	let parsed
	try { parsed = new URL(origin) } catch { return false }
	const host = parsed.hostname.toLowerCase()
	if (parsed.protocol === 'https:' && (host === 'astropath.work' || host === 'xuyutech.com' || APPROVED_RELAY_SUFFIXES.some(s => host.endsWith(s)))) return true
	return relay?.http?.originOptions?.allowLoopbackPlaintext !== false && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host)
}

function routeRecord(state, pairId, { origin, routeId, ownerId, relayDesktopId, desktopToken, mobileToken, entitlement, now }) {
	const existing = state.accessRoutes?.[routeId]
	const phoneToken = mobileToken ?? existing?.phoneToken
	if (!TOKEN.test(phoneToken ?? '')) throw billingUpdateRequired('mobile-token')
	const account = state.accountsByOrigin?.[origin]
	return {
		account: {
			...(account ?? {}),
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

function canSwitchTargetOrigin(state, pairId, origin) {
	if (!state?.targetOrigin || state.targetOrigin === origin) return true
	if (Object.entries(state.devices ?? {}).some(([id, dev]) => dev && dev.authorityState !== 'revoked'
		&& !(id === pairId && (!dev.selectedRoute || dev.selectedRoute === 'none')))) return false
	return !Object.values(state.accessRoutes ?? {}).some(r => r && r.origin === state.targetOrigin && r.remoteState !== 'revoked')
}

/** 锁内把新路由归属到设备；不依赖旧邀请账户或旧邀请额度，同时保留既有策略并锁内复查 origin/配对。 */
async function persistRoute(relay, pairId, material) {
	const desktopId = relay.bridge?.store?.getDesktopId?.() ?? material.relayDesktopId
	const relayDesktopId = typeof desktopId === 'string' && HOST.test(desktopId) ? desktopId : material.relayDesktopId
	const { record } = selectedRoute(relay.access.verify() ?? emptyAccessState(), pairId)
	const now = Date.now()
	await relay.access.update(() => relay.access.load(), current => {
		if (!canSwitchTargetOrigin(current, pairId, material.origin)) {
			throw billingUnavailable('route-origin-mismatch', undefined, { targetOrigin: current.targetOrigin })
		}
		const pairing = relay.pairings?.paired?.(pairId)
		if (relay.pairings && !pairing) throw billingUnavailable('pairing-removed')
		if (material.expectedPhoneKey && pairing?.phoneKey && pairing.phoneKey !== material.expectedPhoneKey) {
			throw billingUnavailable('pairing-changed')
		}
		const currentDevice = current.devices?.[pairId]
		if (currentDevice?.authorityState === 'revoked') throw billingUnavailable('device-revoked')
		if (material.hadDevice !== undefined && Boolean(currentDevice) !== material.hadDevice) {
			throw billingUnavailable('device-state-changed')
		}
		if (material.expectedRevision !== null && currentDevice && currentDevice.revision !== material.expectedRevision) {
			throw billingUnavailable('device-revision-changed')
		}
		const existing = current.accountsByOrigin?.[material.origin]
		if (material.hadAccount === false && existing) {
			throw billingUnavailable('account-created-concurrently')
		}
		if (existing && material.expectedAccountEpoch !== null && existing.accountEpoch !== material.expectedAccountEpoch) {
			throw billingUnavailable('account-rotated')
		}
		if (existing && material.expectedDesktopEpoch !== null && existing.desktopEpoch !== material.expectedDesktopEpoch) {
			throw billingUnavailable('desktop-rotated')
		}
		// 第二台独立付费手机共享同一桌面时保留已有 Relay 桌面归属 `existing.ownerId`，各自路由在服务端按 routeId 独立计费。
		const effectiveOwnerId = existing?.ownerId || material.ownerId
		const effectiveRelayDesktopId = existing?.relayDesktopId ?? relayDesktopId
		const built = routeRecord(current, pairId, {
			...material, ownerId: effectiveOwnerId, relayDesktopId: effectiveRelayDesktopId, desktopToken: material.desktopToken,
			mobileToken: material.mobileToken ?? record?.phoneToken, now,
		})
		const devices = { ...current.devices }
		const nextPolicy = !current.policy || isLegacyDefaultOffPolicy(current) ? { enabled: true, defaultAllowRelay: true } : current.policy
		const defaultAllow = nextPolicy.defaultAllowRelay === true
		const adoptMigratedDefault = Boolean(
			defaultAllow && currentDevice && (isStuckCommercialDevice(current, currentDevice)
				|| (currentDevice.allowRelay !== true && currentDevice.allowRelayExplicit !== true
					&& currentDevice.revision === 1 && currentDevice.selectedRoute?.kind !== 'access')),
		)
		const device = currentDevice ?? {
			...(pairing?.phoneKey ? { phoneKey: pairing.phoneKey } : {}),
			allowRelay: defaultAllow,
			authorityState: 'unconfigured',
			revision: 1,
		}
		const effectiveAllow = adoptMigratedDefault ? defaultAllow : device.allowRelay === true
		const preserveExplicitOptOut = Boolean(currentDevice && !effectiveAllow && currentDevice.allowRelayExplicit !== true && (defaultAllow || (currentDevice.revision ?? 1) >= 2))
		devices[pairId] = {
			...device,
			...(pairing?.phoneKey && !device.phoneKey ? { phoneKey: pairing.phoneKey } : {}),
			...(adoptMigratedDefault ? { allowRelay: defaultAllow } : {}),
			...(preserveExplicitOptOut ? { allowRelayExplicit: true } : {}),
			authorityState: material.entitlement.canRelay === true && effectiveAllow
				? 'granted'
				: (device.authorityState === 'revoked' ? 'revoked' : 'paused'),
			selectedRoute: { kind: 'access', origin: material.origin, routeId: material.routeId },
		}
		return {
			state: {
				...current,
				policy: nextPolicy,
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
	const run = fn => (relay?.controller?.runSerialized ? relay.controller.runSerialized(fn) : fn())
	return run(async () => {
		let state
		try { state = relay.access.verify() } catch { throw billingUnavailable('route-access-unreadable') }
		// 必须在任何带 desktopToken 的出网请求前完成 origin 校验，防止配对客户端把现有桌面凭据导向陌生域名；
		// 仅当桌面已无其它活跃配对/路由时允许切换区域（R7-03）。
		if (!canSwitchTargetOrigin(state, pairId, origin)) {
			throw billingUnavailable('route-origin-mismatch', undefined, { targetOrigin: state?.targetOrigin })
		}
		if (!isApprovedRelayOrigin(relay, origin)) {
			throw billingUnavailable('route-origin-unapproved')
		}
		// 全新安装从未发布过 access 时 verify() 返回 null：首次 Free 路由仍必须能登记。
		const { route } = selectedRoute(state ?? emptyAccessState(), pairId)
		if (route && route.origin !== origin) {
			throw billingUnavailable('route-origin-mismatch', undefined, { targetOrigin: route.origin })
		}
		// 只使用同源账户的桌面凭据，绝不把其它 origin 的 desktopToken 发送给本次请求的 origin。
		const originAccount = state?.accountsByOrigin?.[origin] ?? null
		const hadAccount = Boolean(originAccount)
		const expectedPhoneKey = relay.pairings?.paired?.(pairId)?.phoneKey ?? null
		const hadDevice = Boolean(state?.devices?.[pairId])
		const connection = relay.billing?.connection(pairId)
		let attached
		try {
			attached = await relay.http.billingAttach({
				origin, claimToken: args.claimToken, hostId,
				...(route ? { routeId: route.routeId } : {}),
				...(originAccount?.desktopToken ? { desktopToken: originAccount.desktopToken } : {}),
			})
		} catch (error) {
			throw translateBillingError(error, null)
		}
		const routeId = attached?.routeId ?? route?.routeId
		if (!ROUTE.test(routeId ?? '')) throw billingUpdateRequired('route-id')
		const desktopToken = attached?.desktopToken ?? originAccount?.desktopToken
		if (!TOKEN.test(desktopToken ?? '')) throw billingUpdateRequired('desktop-token')
		const mobileToken = attached?.mobileToken ?? route?.phoneToken
		if (!TOKEN.test(mobileToken ?? '')) throw billingUpdateRequired('mobile-token')
		let entitlement
		try { entitlement = readEntitlement(attached?.entitlement ?? attached) } catch (error) {
			if (error?.code) throw error
			throw billingUpdateRequired('entitlement-missing')
		}
		const ownerId = typeof attached?.userId === 'string' && attached.userId ? attached.userId : entitlement.userId
		const updatedState = await persistRoute(relay, pairId, {
			origin, routeId, ownerId, desktopToken, mobileToken, entitlement,
			expectedRevision: state?.devices?.[pairId]?.revision ?? null,
			expectedAccountEpoch: originAccount?.accountEpoch ?? null,
			expectedDesktopEpoch: originAccount?.desktopEpoch ?? null,
			expectedPhoneKey,
			hadAccount,
			hadDevice,
			relayDesktopId: attached?.relayDesktopId ?? relay.bridge?.store?.getDesktopId?.() ?? 'desktop',
		})
		const generation = connection?.connectionGen ?? 1
		relay.billing.beginConnection(pairId, { routeId, connectionGen: generation })
		relay.billing.bind(pairId, entitlement, { routeId, connectionGen: generation })
		// Free 首次落盘的路由先保持 paused；购买解锁后由权益刷新重新拉起这条拨号链。
		try { relay.startDialer?.(relay.pairings?.paired?.(pairId)) } catch { /* dialing is best-effort */ }
		const relayAccess = relay.authorization?.(pairId, expectedPhoneKey)
			?? relayAccessActivation(updatedState, pairId, { now: Date.now(), phoneKey: expectedPhoneKey })
		return { routeId, mobileToken, relayUrl: origin, entitlement, ...(relayAccess ? { relayAccess } : {}) }
	})
}

const MAX_RELAY_TERMINAL_COALESCE_BYTES = 32 * 1024
const MAX_RELAY_TERMINAL_OVERFLOW_BYTES = 256 * 1024
const MAX_RELAY_TERMINAL_QUEUE = 64
const RELAY_SOCKET_BACKPRESSURE_BYTES = 1_048_576
const RELAY_SOCKET_BACKPRESSURE_MSGS = 64
const RELAY_BACKPRESSURE_POLL_MS = 25
const TERMINAL_OUTPUT_LEASE_BYTES = 256 * 1024
const TERMINAL_INPUT_HEADROOM_BYTES = 16 * 1024
const TERMINAL_OUTPUT_SETTLE_MS = 500
const TERMINAL_OUTPUT_IDLE_MS = 2_000

function cleanupLeaseEntry(store, id, entry) {
	if (!entry.lease && entry.pending === 0 && store.get(id) === entry) store.delete(id)
}

async function finalizeOutputLease(billing, pairId, lease) {
	if (!lease) return
	if (lease.timer) { clearTimeout(lease.timer); lease.timer = null }
	if (lease.used > 0) {
		await billing.settle({ pairId, operationId: lease.operationId, bytes: lease.used, final: true })
			.catch(async () => { await billing.release({ pairId, operationId: lease.operationId }).catch(() => {}) })
	} else {
		await billing.release({ pairId, operationId: lease.operationId }).catch(() => {})
	}
}

export async function flushTerminalOutputLeases(bridge, pairId = null) {
	const store = bridge?._terminalOutputLeases
	if (!store) return
	for (const [id, entry] of [...store.entries()]) {
		if (pairId !== null && id !== pairId) continue
		entry.pending += 1
		const next = entry.chain.then(async () => {
			if (!entry.lease) return
			const lease = entry.lease
			entry.lease = null
			await finalizeOutputLease(bridge.billing, id, lease)
		}).finally(() => {
			entry.pending -= 1
			cleanupLeaseEntry(store, id, entry)
		})
		entry.chain = next.catch(() => {})
		await next.catch(() => {})
	}
}

export async function reclaimOutputLeaseForAccount(bridge, billing, pairId, { includeSelf = true } = {}) {
	const store = bridge?._terminalOutputLeases
	if (!store?.size) return false
	const owner = billing?.snapshot?.(pairId)?.userId ?? null
	let flushed = false
	for (const id of [...store.keys()]) {
		const peer = store.get(id)
		if ((!includeSelf && id === pairId) || !peer || (!peer.lease && peer.pending === 0)) continue
		const other = billing?.snapshot?.(id)?.userId ?? null
		if (id === pairId || !owner || !other || other === owner) {
			await flushTerminalOutputLeases(bridge, id)
			flushed = true
		}
	}
	return flushed
}

export function shouldReclaimAndRetryCharge(err, billing, pairId, bytes) {
	if (err?.code === BILLING_CODES.UNAVAILABLE && err?.details?.reason === 'reservation-busy') return true
	if (err?.code !== BILLING_CODES.BUSINESS_QUOTA_EXHAUSTED) return false
	const usage = billing?.usage?.(pairId)
	return Boolean(usage && usage.limitBytes !== null && usage.usedBytes + bytes <= usage.limitBytes)
}

export async function reclaimOutputLeaseIfTight(bridge, billing, pairId, neededBytes) {
	const usage = billing?.usage?.(pairId)
	if (!usage || usage.limitBytes === null || usage.effectiveUsedBytes + neededBytes <= usage.limitBytes) return false
	return reclaimOutputLeaseForAccount(bridge, billing, pairId)
}

function rearmLeaseTimer(bridge, pairId, lease) {
	if (lease.timer) clearTimeout(lease.timer)
	lease.timer = setTimeout(() => { void flushTerminalOutputLeases(bridge, pairId) }, TERMINAL_OUTPUT_IDLE_MS)
	lease.timer.unref?.()
}

async function tryChargeOutputLeaseOnce(bridge, device, bytes, { assertAccess, allowReclaimSignal }) {
	const billing = bridge?.billing, pairId = device.tokenId
	if (assertAccess) await assertAccess(bridge, device, { requireCommercial: true })
	else billing.assertBusiness?.(pairId)
	billing.assertQuota?.(pairId, bytes)
	const leases = bridge._terminalOutputLeases ??= new Map()
	const entry = leases.get(pairId) ?? (() => { const e = { chain: Promise.resolve(), lease: null, pending: 0 }; leases.set(pairId, e); return e })()
	entry.pending += 1
	const run = entry.chain.then(async () => {
		billing.assertQuota?.(pairId, bytes)
		const conn = billing.connection?.(pairId)
		if (entry.lease && (entry.lease.routeId !== conn?.routeId || entry.lease.connectionGen !== conn?.connectionGen || entry.lease.limitBytes - entry.lease.used < bytes)) {
			const old = entry.lease; entry.lease = null
			await finalizeOutputLease(billing, pairId, old)
		}
		if (!entry.lease) {
			const usage = billing.usage?.(pairId)
			const remaining = usage && Number.isSafeInteger(usage.limitBytes)
				? Math.max(0, usage.limitBytes - (usage.effectiveUsedBytes ?? usage.usedBytes ?? 0)) : null
			const budget = remaining !== null
				? (remaining > bytes + TERMINAL_INPUT_HEADROOM_BYTES ? remaining - TERMINAL_INPUT_HEADROOM_BYTES : bytes)
				: TERMINAL_OUTPUT_LEASE_BYTES
			const want = Math.min(Math.max(TERMINAL_OUTPUT_LEASE_BYTES, bytes), Math.max(bytes, budget))
			let res, reserveErr = null
			try { res = await billing.reserve({ pairId, direction: 'down', bytes: want, kind: 'remoteTerminal' }) } catch (err) { reserveErr = err }
			if (reserveErr) {
				if (allowReclaimSignal && reserveErr?.code === BILLING_CODES.UNAVAILABLE && reserveErr?.details?.reason === 'reservation-busy') {
					throw { _reclaimPeerLeases: true, originalError: reserveErr }
				}
				throw reserveErr
			}
			if (!res || res.limitBytes < bytes) {
				if (res?.operationId) await billing.release({ pairId, operationId: res.operationId }).catch(() => {})
				const exhausted = businessQuotaExhausted(billing.snapshot?.(pairId))
				if (allowReclaimSignal && (remaining === null || remaining >= bytes)) throw { _reclaimPeerLeases: true, originalError: exhausted }
				throw exhausted
			}
			entry.lease = { operationId: res.operationId, limitBytes: res.limitBytes, used: 0, settled: 0, routeId: conn?.routeId, connectionGen: conn?.connectionGen, lastSettleAt: Date.now(), timer: null }
		}
		const lease = entry.lease, nextUsed = lease.used + bytes, exhaustedLease = nextUsed >= lease.limitBytes
		if (exhaustedLease || (Date.now() - lease.lastSettleAt >= TERMINAL_OUTPUT_SETTLE_MS && nextUsed > lease.settled)) {
			await billing.settle({ pairId, operationId: lease.operationId, bytes: nextUsed, final: exhaustedLease })
			lease.used = nextUsed; lease.settled = nextUsed; lease.lastSettleAt = Date.now()
			if (exhaustedLease) { if (lease.timer) { clearTimeout(lease.timer); lease.timer = null }; entry.lease = null }
			else rearmLeaseTimer(bridge, pairId, lease)
		} else {
			lease.used = nextUsed
			rearmLeaseTimer(bridge, pairId, lease)
		}
	}).finally(() => { entry.pending -= 1; cleanupLeaseEntry(leases, pairId, entry) })
	entry.chain = run.catch(() => {})
	return run
}

function withOwnerLeaseLock(bridge, billing, pairId, fn) {
	const locks = bridge._ownerLeaseAcquireLocks ??= new Map()
	const key = billing?.snapshot?.(pairId)?.userId ?? '__default__'
	const prev = locks.get(key) ?? Promise.resolve()
	const run = prev.then(fn, fn)
	const tail = run.catch(() => {})
	locks.set(key, tail)
	tail.finally(() => { if (locks.get(key) === tail) locks.delete(key) })
	return run
}

async function chargePooledOutputLease(bridge, device, bytes, opts) {
	const billing = bridge?.billing, pairId = device.tokenId
	const limit = Math.max(3, (bridge?._terminalOutputLeases?.size ?? 1) + 2)
	const runOnce = (allowReclaimSignal, insideLock) => tryChargeOutputLeaseOnce(bridge, device, bytes, { ...opts, allowReclaimSignal }).catch(async err => {
		if (!err?._reclaimPeerLeases) throw err
		if (!insideLock) return { _retryLocked: err.originalError }
		if (!await reclaimOutputLeaseForAccount(bridge, billing, pairId, { includeSelf: false })) throw err.originalError
		return { _retryLocked: err.originalError }
	})
	const conn = billing?.connection?.(pairId)
	const lease = bridge?._terminalOutputLeases?.get(pairId)?.lease
	const warm = Boolean(lease && lease.routeId === conn?.routeId && lease.connectionGen === conn?.connectionGen && lease.limitBytes - lease.used >= bytes)
	if (warm) {
		const first = await runOnce(true, false)
		if (!first?._retryLocked) return first
	}
	return withOwnerLeaseLock(bridge, billing, pairId, async () => {
		for (let attempt = 0; ; attempt += 1) {
			const res = await runOnce(attempt < limit, true)
			if (!res?._retryLocked) return res
		}
	})
}

function sameTerminalFrameMeta(a, b) {
	return a?.state === b?.state && a?.exitCode === b?.exitCode && a?.cols === b?.cols && a?.rows === b?.rows
}

function socketHasBackpressure(socket, nextBytes) {
	return Boolean(socket && typeof socket.outboundBytes === 'number' && Array.isArray(socket.outgoing) &&
		(socket.outboundBytes + nextBytes + 512 > RELAY_SOCKET_BACKPRESSURE_BYTES || socket.outgoing.length >= RELAY_SOCKET_BACKPRESSURE_MSGS))
}

function appendCoalescedTerminalChunk(state, payload, chunkBytes) {
	const last = state.items[state.items.length - 1]
	const canCoalesce = Boolean(
		last && sameTerminalFrameMeta(last.payload, payload) &&
		typeof last.payload?.data === 'string' && typeof payload?.data === 'string' &&
		(last.bytes + chunkBytes <= MAX_RELAY_TERMINAL_COALESCE_BYTES ||
			(state.items.length >= MAX_RELAY_TERMINAL_QUEUE && last.bytes + chunkBytes <= MAX_RELAY_TERMINAL_OVERFLOW_BYTES)),
	)
	if (canCoalesce) {
		const seqStart = typeof last.payload.seqStart === 'number' ? last.payload.seqStart
			: (typeof last.payload.seq === 'number' ? last.payload.seq : undefined)
		last.payload = { ...payload, data: last.payload.data + payload.data, ...(seqStart !== undefined ? { seqStart } : {}) }
		last.bytes += chunkBytes
		return
	}
	if (state.items.length >= MAX_RELAY_TERMINAL_QUEUE && state.items.length > 1) {
		const dropped = state.items.shift()
		if (dropped && sameTerminalFrameMeta(dropped.payload, state.items[0]?.payload) &&
			state.items[0].bytes + dropped.bytes <= MAX_RELAY_TERMINAL_OVERFLOW_BYTES) {
			const seqStart = typeof dropped.payload.seqStart === 'number' ? dropped.payload.seqStart
				: (typeof dropped.payload.seq === 'number' ? dropped.payload.seq
					: (typeof state.items[0].payload.seq === 'number' ? state.items[0].payload.seq : undefined))
			state.items[0].payload = { ...state.items[0].payload, data: dropped.payload.data + state.items[0].payload.data, ...(seqStart !== undefined ? { seqStart } : {}) }
			state.items[0].bytes += dropped.bytes
		}
	}
	state.items.push({ payload, bytes: chunkBytes })
}

/** 实时 PTY 输出走 Relay 时先合并小分片并检测共享 Socket 水位背压，避免丢帧或撑爆 2MB 断连。 */
export function deliverTerminalOutputWithPump({ bridge, device, payload, bytes, chargeStrict, assertAccess }) {
	const termId = payload?.terminalId ?? '__default__'
	const queues = device._terminalRelayQueues ??= new Map()
	const state = queues.get(termId) ?? (() => { const entry = { items: [], running: false }; queues.set(termId, entry); return entry })()
	const chunkBytes = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : Buffer.byteLength(String(payload?.data ?? ''), 'utf8')
	appendCoalescedTerminalChunk(state, payload, chunkBytes)
	if (state.running) return
	state.running = true
	const startConn = bridge.billing?.connection?.(device.tokenId) ?? null
	const startSubEpoch = device.terminalUnsubEpochs?.get(termId) ?? 0
	const subAlive = () => (device.terminalUnsubEpochs?.get(termId) ?? 0) === startSubEpoch &&
		(!(device.terminalSubscriptions instanceof Map || device.terminalSubscriptions instanceof Set) || device.terminalSubscriptions.has(termId))
	const isAlive = () => !bridge.stopping && !device.disposed && device.active && subAlive() &&
		(!startConn || ((c => Boolean(c && c.routeId === startConn.routeId && c.connectionGen === startConn.connectionGen))(bridge.billing?.connection?.(device.tokenId) ?? null)))
	const usePooledLease = Boolean(bridge?.billing && typeof bridge.billing.reserve === 'function'
		&& typeof bridge.billing.settle === 'function' && typeof bridge.billing.release === 'function'
		&& bridge.billing.isLegacy?.(device.tokenId) !== true)
	const pump = async () => {
		let retries = 0
		try {
			while (state.items.length > 0 && isAlive()) {
				const item = state.items[0]
				while (isAlive() && socketHasBackpressure(device.socket, item.bytes)) {
					await new Promise(resolve => { const t = setTimeout(resolve, RELAY_BACKPRESSURE_POLL_MS); t.unref?.() })
				}
				if (!isAlive()) break
				state.items.shift()
				try {
					if (item.bytes > 0) {
						if (usePooledLease) await chargePooledOutputLease(bridge, device, item.bytes, { assertAccess })
						else await chargeStrict(bridge, device, 'down', item.bytes, { kind: 'remoteTerminal', requireCommercial: true, isCancelled: () => !isAlive() })
					} else {
						await assertAccess(bridge, device, { requireCommercial: true })
					}
					retries = 0
				} catch (error) {
					if (error?.details?.retryable === true && retries < 1 && isAlive()) {
						retries += 1
						state.items.unshift(item)
						await new Promise(resolve => { const t = setTimeout(resolve, 1_050); t.unref?.() })
						continue
					}
					throw error
				}
				if (!isAlive()) break
				bridge.send(device, { event: 'narwal/remoteTerminalOutput', payload: item.payload })
			}
		} catch {
			state.items.length = 0
		} finally {
			state.running = false
			if (state.items.length > 0 && isAlive()) void pump()
			else if (queues.get(termId) === state) queues.delete(termId)
		}
	}
	void pump()
}
