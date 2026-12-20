// 桌面端 Relay 业务计量（#10 D）：权益快照、匿名用量预约/结算与商业门禁。
// 只出网匿名路由/方向/窗口/操作 ID/字节数，按 (routeId, connectionGen) 隔离快照与预约。
import {
	BILLING_CODES, BillingError, OPERATION_ID, RESERVATION_ID, billingActivation, billingUnavailable,
	billingUpdateRequired, businessQuotaExhausted, cloneSnapshot, entitlementActive, isCount, isText,
	localWebProRequired, newOperationId, readEntitlement, readTimestamp, usageThreshold,
} from './relay-billing-snapshot.js'
import { isRevisionMismatch, rateLimitRetryDelayMs, translateBillingError } from './relay-billing-http.js'

export * from './relay-billing-snapshot.js'

const DIRECTIONS = new Set(['up', 'down'])
const SETTLED_LIMIT = 4_096
const REFRESH_MS = 60_000
const PAUSED_REFRESH_MS = 5_000
const RETRY_MS = 2_000

const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** 按 pairId 保存当前路由与历史连接代际；以「操作 ID + 累计水位」幂等结算。 */
export class RelayBilling {
	constructor({ http, credentials, now = Date.now, onChange, refreshMs = REFRESH_MS, pausedRefreshMs = PAUSED_REFRESH_MS } = {}) {
		this.http = http; this.credentials = typeof credentials === 'function' ? credentials : () => null
		this.now = now; this.refreshMs = refreshMs
		this.pausedRefreshMs = refreshMs > 0 ? Math.min(pausedRefreshMs, refreshMs) : 0
		this.listeners = new Set(); if (typeof onChange === 'function') this.listeners.add(onChange)
		this.records = new Map(); this.settled = new Map(); this.refreshTimers = new Map(); this.syncing = new Map()
	}

	subscribe(listener) {
		if (typeof listener !== 'function') return () => {}
		this.listeners.add(listener); return () => this.listeners.delete(listener)
	}

	#emit(event) { for (const listener of this.listeners) { try { listener(event) } catch { /* ignore */ } } }

	#credential(pairId) {
		let value
		try { value = this.credentials(pairId) } catch { value = null }
		if (!value || !isText(value.origin, 512) || !isText(value.desktopToken, 512) ||
			!OPERATION_ID.test(value.routeId ?? '')) {
			throw billingUnavailable('route-credential-missing')
		}
		return value
	}

	#credentialSafe(pairId) {
		try { return this.#credential(pairId) } catch { return null }
	}

	#current(pairId) {
		return this.records.get(pairId)?.current ?? null
	}

	#rotate(record, { routeId, connectionGen }) {
		const previous = record.current
		const next = {
			pairId: record.pairId,
			routeId: routeId ?? previous?.routeId ?? null,
			connectionGen,
			snapshot: cloneSnapshot(previous?.snapshot),
			reservations: new Map(),
		}
		// 旧预约不能被换路/重连清空：保留独立上下文直到 final 结算完成。
		if (previous?.reservations.size) record.retired.push(previous)
		record.current = next
		return next
	}

	/** 新连接激活时先登记代际；更旧的代际永远不能覆盖当前上下文。 */
	beginConnection(pairId, { routeId, connectionGen } = {}) {
		const credential = this.#credentialSafe(pairId)
		const route = routeId ?? credential?.routeId ?? null
		const requested = Number.isSafeInteger(connectionGen) && connectionGen > 0 ? connectionGen : null
		let record = this.records.get(pairId)
		if (!record) {
			record = {
				pairId, attached: new Set(), retired: [],
				current: { pairId, routeId: route, connectionGen: requested ?? 1, snapshot: null, reservations: new Map() },
			}
			this.records.set(pairId, record)
		} else {
			const generation = requested ?? record.current.connectionGen + 1
			if (generation < record.current.connectionGen) return record.current
			if (generation !== record.current.connectionGen || (route && route !== record.current.routeId)) {
				const previousRouteId = record.current.routeId, previousConnectionGen = record.current.connectionGen
				this.#rotate(record, { routeId: route, connectionGen: generation })
				this.#emit({ type: 'rotation', pairId, routeId: record.current.routeId, connectionGen: generation,
					current: true, snapshot: record.current.snapshot, routeChanged: previousRouteId !== route, previousRouteId, previousConnectionGen })
			}
		}
		this.#arm(pairId, record.current.connectionGen)
		return record.current
	}

	#refreshDelay(pairId) {
		if (this.refreshMs <= 0) return 0
		return this.#current(pairId)?.snapshot?.canRelay !== true && this.#credentialSafe(pairId) ? this.pausedRefreshMs : this.refreshMs
	}
	#arm(pairId, connectionGen, delay = this.#refreshDelay(pairId)) {
		this.#disarm(pairId)
		if (!Number.isSafeInteger(delay) || delay <= 0) return
		const timer = setTimeout(() => {
			this.refreshTimers.delete(pairId)
			const current = this.#current(pairId)
			if (!current || current.connectionGen !== connectionGen) return
			void this.sync(pairId, { connectionGen }).catch(() => {}).finally(() => {
				const latest = this.#current(pairId)
				if (latest?.connectionGen === connectionGen) this.#arm(pairId, connectionGen)
			})
		}, delay)
		timer.unref?.(); this.refreshTimers.set(pairId, timer)
	}

	#disarm(pairId) {
		const timer = this.refreshTimers.get(pairId)
		if (timer) clearTimeout(timer)
		this.refreshTimers.delete(pairId)
	}

	/** 独立的刷新入口：降级、到期、换窗与账本恢复都走同一条幂等快照路径。 */
	async refresh(pairId, options = {}) {
		return this.sync(pairId, options)
	}

	/** 应用服务端快照；旧连接/旧 revision 一律拒绝，调用方保留上一份已验证快照。 */
	bind(pairId, payload, { routeId, connectionGen } = {}) {
		const snapshot = readEntitlement(payload)
		let record = this.records.get(pairId)
		const credential = this.#credentialSafe(pairId)
		const targetRoute = routeId ?? record?.current.routeId ?? credential?.routeId ?? null
		const requested = Number.isSafeInteger(connectionGen) && connectionGen > 0 ? connectionGen : null
		const targetGen = requested ?? record?.current.connectionGen ?? 1
		let routeChanged = false
		let previousRouteId = null
		let previousConnectionGen = null
		if (!record) {
			record = {
				pairId, attached: new Set(), retired: [],
				current: { pairId, routeId: targetRoute, connectionGen: targetGen, snapshot: null, reservations: new Map() },
			}
			this.records.set(pairId, record)
		} else {
			const same = record.current.connectionGen === targetGen && record.current.routeId === targetRoute
			if (!same) {
				if (targetGen < record.current.connectionGen) {
					throw new BillingError(BILLING_CODES.STALE, 'relay entitlement arrived for an older connection', {
						current: record.current.connectionGen, received: targetGen,
					})
				}
				previousRouteId = record.current.routeId
				previousConnectionGen = record.current.connectionGen
				routeChanged = record.current.routeId !== targetRoute
				this.#rotate(record, { routeId: targetRoute, connectionGen: targetGen })
			} else if (record.current.snapshot) {
				const sameUser = !record.current.snapshot.userId || !snapshot.userId
					|| record.current.snapshot.userId === snapshot.userId
				if (sameUser && snapshot.entitlementRevision < record.current.snapshot.entitlementRevision) {
					throw new BillingError(BILLING_CODES.STALE, 'relay entitlement revision is older than the active snapshot', {
						current: record.current.snapshot.entitlementRevision, received: snapshot.entitlementRevision,
					})
				}
			}
		}
		const context = record.current
		const previous = context.snapshot
		const userChanged = Boolean(previous?.userId && snapshot.userId && previous.userId !== snapshot.userId)
		const capabilityChanged = Boolean(previous && (userChanged || previous.canRelay !== snapshot.canRelay ||
			previous.canRelayLocalWeb !== snapshot.canRelayLocalWeb || previous.usage.threshold !== snapshot.usage.threshold ||
			previous.usage.windowId !== snapshot.usage.windowId || (snapshot.usage.threshold >= 80 && previous.usage.usedBytes !== snapshot.usage.usedBytes)))
		context.snapshot = snapshot
		context.legacy = false
		if (routeId) context.routeId = routeId
		if (!previous || previous.entitlementRevision !== snapshot.entitlementRevision || routeChanged || capabilityChanged) {
			this.#emit({ type: 'entitlement', pairId, routeId: context.routeId, connectionGen: context.connectionGen,
				current: context === record.current, snapshot, routeChanged, previousRouteId, previousConnectionGen })
		}
		if (context === record.current && (!this.refreshTimers.has(pairId) || previous?.canRelay !== snapshot.canRelay)) this.#arm(pairId, context.connectionGen)
		return snapshot
	}

	async #call(pairId, task, { refresh = true, refreshContext, rateLimitRetries = 0 } = {}) {
		try { return await task() } catch (error) {
			const retryMs = rateLimitRetryDelayMs(error, rateLimitRetries)
			if (retryMs !== null) { await new Promise(r => setTimeout(r, retryMs)); return this.#call(pairId, task, { refresh, refreshContext, rateLimitRetries: rateLimitRetries + 1 }) }
			if (isRevisionMismatch(error) && refresh) {
				const current = this.#current(pairId), before = current?.snapshot?.entitlementRevision ?? 0
				try {
					if (error.entitlement) this.bind(pairId, error.entitlement, { routeId: current?.routeId, connectionGen: current?.connectionGen })
					else await this.sync(pairId, { connectionGen: current?.connectionGen })
				} catch { /* keep the previous verified snapshot */ }
				const latest = this.#current(pairId)
				if ((latest?.snapshot?.entitlementRevision ?? 0) > before) {
					refreshContext?.(latest); return this.#call(pairId, task, { refresh: false, rateLimitRetries })
				}
				throw translateBillingError(error, latest?.snapshot)
			}
			throw translateBillingError(error, this.#current(pairId)?.snapshot)
		}
	}

	async sync(pairId, { attach = false, connectionGen } = {}) {
		const task = this.#sync(pairId, { attach, connectionGen })
		this.syncing.set(pairId, task)
		try { return await task } finally { if (this.syncing.get(pairId) === task) this.syncing.delete(pairId) }
	}
	async waitSync(pairId) { const t = this.syncing.get(pairId); if (t) { try { await t } catch { /* ignore */ } } }
	async #sync(pairId, { attach = false, connectionGen } = {}) {
		const credential = this.#credential(pairId)
		const existing = this.records.get(pairId)
		const generation = Number.isSafeInteger(connectionGen) && connectionGen > 0
			? connectionGen : existing?.current.connectionGen ?? 1
		if (existing && generation < existing.current.connectionGen) return existing.current.snapshot
		if (!existing) this.beginConnection(pairId, { routeId: credential.routeId, connectionGen: generation })
		const record = this.records.get(pairId)
		if (attach && !record.attached.has(credential.routeId)) {
			try {
				const attached = await this.#call(pairId, () => this.http.billingAttach({
					origin: credential.origin, desktopToken: credential.desktopToken, routeId: credential.routeId,
				}), { refresh: false })
				record.attached.add(credential.routeId)
				const direct = attached?.entitlement ?? (attached?.plan && attached?.usage ? attached : null)
				if (direct) {
					try { return this.bind(pairId, direct, { routeId: credential.routeId, connectionGen: generation }) }
					catch (error) { if (error?.code !== BILLING_CODES.STALE) throw error }
				}
			} catch (error) { if (error?.status !== 401 && error?.code !== BILLING_CODES.UNAVAILABLE) throw error }
		}
		let payload
		try {
			payload = await this.http.billingEntitlement({
				origin: credential.origin, desktopToken: credential.desktopToken, routeId: credential.routeId,
			})
		} catch (error) {
			const current = this.#current(pairId)
			const unattached = error?.status === 404 && (error?.code === 'billing_route_unattached' || error?.payload?.error === 'billing_route_unattached')
			if (current && current.routeId === credential.routeId) current.legacy = unattached
			if (unattached) return null
			throw translateBillingError(error, current?.snapshot)
		}
		try {
			return this.bind(pairId, payload, { routeId: credential.routeId, connectionGen: generation })
		} catch (error) {
			if (error?.code !== BILLING_CODES.STALE) throw error
			return this.#current(pairId)?.snapshot ?? null
		}
	}

	#available(pairId) {
		const record = this.records.get(pairId)
		if (!record?.current?.snapshot) throw billingUnavailable('entitlement-missing')
		if (!entitlementActive(record.current.snapshot, this.now())) throw billingUnavailable('entitlement-expired')
		return record.current
	}

	/** 商业大文件/原图/远程预览的共同前置；文字与直连不经过这里。 */
	assertBusiness(pairId) {
		const context = this.#available(pairId)
		if (context.snapshot.canRelay !== true) throw billingUnavailable('relay-not-entitled')
		return context
	}

	/** Pro 专属 Relay localWeb：先于 grant/上游端口判定，Plus/Free 直接结构化拒绝。 */
	assertLocalWeb(pairId) {
		const context = this.#available(pairId)
		if (context.snapshot.canRelayLocalWeb !== true) throw localWebProRequired()
		if (context.snapshot.canRelay !== true) throw billingUnavailable('relay-not-entitled')
		const usage = context.snapshot.usage
		if (usage.limitBytes !== null && usage.usedBytes >= usage.limitBytes) {
			throw businessQuotaExhausted(context.snapshot)
		}
		return context
	}

	/** 旧原图入口没有长度声明：先确认仍有余量，再按实际回包结算。 */
	assertQuota(pairId, bytes = 1) {
		this.#assertQuota(this.assertBusiness(pairId), bytes)
	}

	activation(pairId) {
		const context = this.#current(pairId)
		if (!context?.routeId) return null
		if (!context.snapshot) return { routeId: context.routeId, connectionGen: context.connectionGen }
		return {
			routeId: context.routeId, connectionGen: context.connectionGen,
			...billingActivation(context.snapshot, { available: entitlementActive(context.snapshot, this.now()) }),
		}
	}

	connection(pairId) {
		const context = this.#current(pairId)
		return context ? { routeId: context.routeId, connectionGen: context.connectionGen } : null
	}

	isLegacy(pairId) { const c = this.#current(pairId); return Boolean(c?.legacy && !c?.snapshot) }
	snapshot(pairId) { return this.#current(pairId)?.snapshot ?? null }

	usage(pairId) {
		const context = this.#current(pairId)
		if (!context?.snapshot) return null
		return { ...context.snapshot.usage, plan: context.snapshot.plan, effectiveUsedBytes: this.#effective(context) }
	}

	#effective(context) {
		let outstanding = 0
		for (const reservation of context.reservations.values()) {
			outstanding += Math.max(0, reservation.limitBytes - reservation.watermark)
		}
		return context.snapshot.usage.usedBytes + outstanding
	}

	#assertQuota(context, bytes) {
		const limit = context.snapshot.usage.limitBytes
		if (limit === null) return
		// 只按服务端已确认的永久用量拦截；在途预约占满交给 Relay 返回 billing_reservation_busy。
		if (context.snapshot.usage.usedBytes + bytes > limit) {
			throw businessQuotaExhausted(context.snapshot, context.snapshot.usage.usedBytes)
		}
	}

	#applyUsage(context, reply) {
		const usage = plain(reply?.usage) ? reply.usage : reply
		if (!plain(usage) || !context.snapshot) return
		const current = context.snapshot.usage
		let resetsAt
		try { resetsAt = readTimestamp(usage.resetsAt, 'usage.resetsAt', { nullable: true }) } catch { resetsAt = null }
		const windowChanged = (isText(usage.windowId) && usage.windowId !== current.windowId) ||
			(resetsAt !== null && resetsAt !== current.resetsAt)
		if (windowChanged && isCount(usage.usedBytes)) current.usedBytes = usage.usedBytes
		else if (isCount(usage.usedBytes) && usage.usedBytes > current.usedBytes) current.usedBytes = usage.usedBytes
		if (isCount(usage.limitBytes) || usage.limitBytes === null) current.limitBytes = usage.limitBytes
		if (resetsAt !== null) current.resetsAt = resetsAt
		if (isText(usage.windowId)) current.windowId = usage.windowId
		current.threshold = usageThreshold(current)
	}

	#emitUsage(context, before) {
		const usage = context.snapshot?.usage
		if (!usage || !before) return
		if (usage.usedBytes === before.usedBytes && usage.limitBytes === before.limitBytes &&
			usage.threshold === before.threshold && usage.windowId === before.windowId &&
			usage.resetsAt === before.resetsAt) return
		const record = this.records.get(context.pairId)
		this.#emit({ type: 'usage', pairId: context.pairId, routeId: context.routeId,
			connectionGen: context.connectionGen, current: record?.current === context, snapshot: context.snapshot })
	}

	async reserve({ pairId, direction, bytes, operationId: requested, kind = 'file' }) {
		if (!DIRECTIONS.has(direction)) {
			throw new BillingError(BILLING_CODES.UPDATE_REQUIRED, 'relay usage direction is invalid', { direction })
		}
		if (!isCount(bytes)) throw new BillingError(BILLING_CODES.UPDATE_REQUIRED, 'relay usage bytes are invalid', { bytes })
		const context = this.assertBusiness(pairId)
		this.#assertQuota(context, bytes)
		const id = requested ?? newOperationId()
		if (!OPERATION_ID.test(id)) throw new BillingError(BILLING_CODES.UPDATE_REQUIRED, 'relay usage operation id is invalid')
		const existing = this.#findReservation(pairId, id)
		if (existing) return existing.reservation
		const credential = this.#credential(pairId)
		const reservation = {
			operationId: id, pairId, routeId: context.routeId ?? credential.routeId,
			origin: credential.origin, desktopToken: credential.desktopToken,
			direction, kind, limitBytes: 0, grantedBytes: 0, watermark: 0, serverWatermark: 0,
			windowId: context.snapshot.usage.windowId, entitlementRevision: context.snapshot.entitlementRevision,
			reservationId: null, final: false, createdAt: this.now(),
		}
		context.reservations.set(id, reservation)
		try {
			const before = context.snapshot?.usage ? { ...context.snapshot.usage } : null
			const reply = await this.#call(pairId, () => this.http.billingReserve({
				origin: credential.origin, desktopToken: credential.desktopToken, routeId: reservation.routeId,
				opId: id, kind, direction, bytes, windowId: reservation.windowId,
				entitlementRevision: reservation.entitlementRevision,
			}), {
				// 刷新后重试必须使用服务端刚下发的新版本，绝不再发旧的 entitlementRevision。
				refreshContext: latest => {
					const revision = latest?.snapshot?.entitlementRevision
					if (Number.isSafeInteger(revision)) reservation.entitlementRevision = revision
					if (latest?.routeId) reservation.routeId = latest.routeId
				},
			})
			this.#applyUsage(context, reply)
			this.#emitUsage(context, before)
			if (reply?.quotaExhausted === true) throw businessQuotaExhausted(context.snapshot)
			if (typeof reply?.reservationId !== 'string' || !RESERVATION_ID.test(reply.reservationId)) {
				throw billingUpdateRequired('reservation-receipt')
			}
			if (!isCount(reply.grantedBytes)) throw billingUpdateRequired('granted-bytes')
			reservation.reservationId = reply.reservationId
			// 只放行服务端实际授予的字节；调用方必须读取 limitBytes 而不是请求值。
			reservation.limitBytes = Math.min(reply.grantedBytes, bytes)
			reservation.grantedBytes = reservation.limitBytes
			if (reservation.limitBytes === 0) throw businessQuotaExhausted(context.snapshot)
			return reservation
		} catch (error) {
			const found = this.#findReservation(pairId, id)
			if (found?.reservation === reservation) this.#dropReservation(found.context, id)
			throw error
		}
	}

	#findReservation(pairId, id) {
		const record = this.records.get(pairId)
		if (!record) return null
		for (const context of [record.current, ...record.retired]) {
			const reservation = context?.reservations.get(id)
			if (reservation) return { context, reservation }
		}
		return null
	}

	#dropReservation(context, id) {
		context.reservations.delete(id)
		const record = this.records.get(context.pairId)
		if (!record || record.current === context) return
		if (context.reservations.size === 0) record.retired = record.retired.filter(item => item !== context)
	}

	async #settleRecord(context, reservation, target, { final = false } = {}) {
		const watermark = Math.min(target, reservation.limitBytes)
		const before = context.snapshot?.usage ? { ...context.snapshot.usage } : null
		const release = final && (!reservation.final || reservation.serverWatermark < watermark)
		if (watermark > reservation.serverWatermark || release) {
			const reply = await this.#call(reservation.pairId, () => this.http.billingSettle({
				origin: reservation.origin, desktopToken: reservation.desktopToken, routeId: reservation.routeId,
				opId: reservation.operationId, reservationId: reservation.reservationId,
				watermark, final, windowId: reservation.windowId,
			}))
			const delta = Math.max(0, watermark - reservation.watermark)
			reservation.watermark = Math.max(reservation.watermark, watermark)
			reservation.serverWatermark = Math.max(reservation.serverWatermark, watermark)
			reservation.final = final
			if (delta > 0 && context.snapshot?.usage) {
				context.snapshot.usage.usedBytes += delta
				context.snapshot.usage.threshold = usageThreshold(context.snapshot.usage)
			}
			this.#applyUsage(context, reply)
		} else if (watermark > reservation.watermark) {
			context.snapshot.usage.usedBytes += watermark - reservation.watermark
			reservation.watermark = watermark
			context.snapshot.usage.threshold = usageThreshold(context.snapshot.usage)
		}
		const done = { pairId: reservation.pairId, windowId: reservation.windowId, watermark: reservation.watermark }
		this.settled.set(reservation.operationId, done)
		if (this.settled.size > SETTLED_LIMIT) this.settled.delete(this.settled.keys().next().value)
		// 到达上限但尚未 final 的预约必须保留：后续 release 才能再发出 final: true。
		if (final) this.#dropReservation(context, reservation.operationId)
		this.#emitUsage(context, before)
		const usage = context.snapshot.usage
		if (Number.isSafeInteger(usage.limitBytes) && usage.usedBytes >= usage.limitBytes) {
			const record = this.records.get(reservation.pairId)
			this.#emit({ type: 'exhausted', pairId: reservation.pairId, routeId: context.routeId,
				connectionGen: context.connectionGen, current: record?.current === context, snapshot: context.snapshot })
			if (record?.current === context) this.#arm(reservation.pairId, context.connectionGen, RETRY_MS)
		}
		return done.watermark
	}

	/** `bytes` 是该操作累计确认水位，不是本次增量；重复/乱序上报只前进不回退。 */
	async settle({ pairId, operationId: id, bytes, final = false }) {
		if (!isCount(bytes)) throw new BillingError(BILLING_CODES.UPDATE_REQUIRED, 'relay settle watermark is invalid')
		if (!this.records.get(pairId)) throw billingUnavailable('entitlement-missing')
		const found = this.#findReservation(pairId, id)
		if (!found) {
			const done = this.settled.get(id)
			if (isCount(done?.watermark) && bytes <= done.watermark) return done.watermark
			throw new BillingError(BILLING_CODES.UPDATE_REQUIRED, 'relay usage reservation is unknown', { operationId: id })
		}
		return this.#settleRecord(found.context, found.reservation, bytes, { final })
	}

	async release({ pairId, operationId: id }) {
		const found = this.#findReservation(pairId, id)
		if (!found) return null
		return this.#settleRecord(found.context, found.reservation, found.reservation.watermark, { final: true })
	}

	async charge({ pairId, direction, bytes, kind = 'preview', operationId: requested, isCancelled = null }) {
		if (!isCount(bytes) || bytes === 0) return null
		if (isCancelled?.()) return null
		const reservation = await this.reserve({ pairId, direction, bytes, kind, operationId: requested })
		if (isCancelled?.()) {
			await this.release({ pairId, operationId: reservation.operationId }).catch(() => {})
			return null
		}
		if (reservation.limitBytes < bytes) {
			await this.release({ pairId, operationId: reservation.operationId }).catch(() => {})
			throw businessQuotaExhausted(this.#current(pairId)?.snapshot)
		}
		try {
			await this.settle({ pairId, operationId: reservation.operationId, bytes, final: true })
			return reservation
		} catch (error) {
			// 未确认的预约必须保留可归还水位；一次失败的 final 由 release 重试。
			await this.release({ pairId, operationId: reservation.operationId }).catch(() => {})
			throw error
		}
	}

	close() {
		for (const pairId of this.refreshTimers.keys()) this.#disarm(pairId)
		this.listeners.clear(); this.records.clear(); this.settled.clear(); this.syncing.clear()
	}
}
