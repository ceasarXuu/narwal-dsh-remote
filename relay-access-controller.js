// 桌面中继设置与 v3 路由控制器（#9 D2-B）：串行变更、先持久化意图再出网。
import { randomBytes } from 'node:crypto'

import { RelayHttpError } from './relay-access-http.js'
import {
	ROUTE_KINDS, RelayAccessError, canonicalOrigin, digestOf, emptyAccessState, isPairId, isToken,
} from './relay-access-schema.js'
import { routeForDevice } from './relay-access-operations.js'
import { reachabilitySnapshot, readRelayAuthority, selectedRoute } from './relay-access-session.js'
import { buildStatus, knownOperationIds, quotaFromStatus } from './relay-access-status.js'
import { RelayAccessTransactions } from './relay-access-transactions.js'
import { persistRevocations, reconcileRevocation, revocationTargets } from './relay-access-revocations.js'

const token = () => randomBytes(32).toString('hex')
const operationId = () => randomBytes(16).toString('hex')

export class RelayAccessController {
	constructor({ store, http, pairings, dialer, defaultOrigin, bridge, now = Date.now, terminate, converged = () => true }) {
		this.store = store
		this.http = http
		this.pairings = pairings
		this.dialer = dialer
		this.defaultOrigin = defaultOrigin
		this.bridge = bridge
		this.now = now
		this.terminate = terminate
		this.isConverged = converged
		this.tx = new RelayAccessTransactions({ store, http, now, id: operationId })
		this.store.guard = () => this.#assertConverged()
		this.quota = null
		this.reachability = new Map()
		this.chain = Promise.resolve()
	}

	#run(task) {
		const next = this.chain.then(task, task)
		this.chain = next.catch(() => {})
		return next
	}

	#log(message, ...args) { try { this.bridge?.log?.warn?.(message, ...args) } catch { /* logger optional */ } }
	#converged() { try { return this.isConverged() === true } catch { return false } }
	#assertConverged() {
		if (!this.#converged()) throw new RelayAccessError('ACCESS_READONLY', 'relay access is frozen until migration converges')
	}
	#pairing(pairId) { return this.pairings()?.paired?.(pairId) ?? null }
	#dialer() { return typeof this.dialer === 'function' ? this.dialer() : this.dialer }
	#origin(state) { return state.targetOrigin ?? null }

	#state() {
		try { return this.store.verify() ?? emptyAccessState() } catch (error) {
			throw new RelayAccessError(error?.code ?? 'ACCESS_UNREADABLE', 'relay access state is unavailable', { cause: error })
		}
	}

	/** 启动入口：先把 D1 旧形一次性迁到 P0 路由实体形状，再恢复策略。 */
	async boot() {
		return this.#run(async () => {
			await this.store.migrate()
			if (!this.#converged() || this.#state().policy.enabled !== true) return this.status()
			for (const [pairId, device] of Object.entries(this.#state().devices)) {
				if (!device.phoneKey || device.allowRelay !== true) continue
				try { await this.#ensureRoute(pairId) } catch (error) { if (error?.code === 'ACCESS_READONLY') throw error; this.#log('relay route restore failed for %s: %s', pairId, error?.message) }
			}
			return this.status()
		})
	}

	status() {
		let state
		try { state = this.store.verify() ?? emptyAccessState() } catch {
			return { ok: false, error: 'relay-unavailable', enabled: false, devices: [] }
		}
		return buildStatus(state, { records: (this.pairings()?.list?.() ?? []).filter(record => record.phoneKey),
			quota: this.quota, reachability: this.reachability })
	}

	/** 兑换邀请码：一次绑定 canonical origin 的账户与桌面；邀请码本身永不落盘。 */
	async redeem(invite, { origin } = {}) {
		return this.#run(async () => {
			if (!isToken(invite)) throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'invite is invalid')
			const state = this.#state()
			const canonical = canonicalOrigin(origin ?? this.#origin(state) ?? this.#defaultOrigin())
			if (state.targetOrigin !== null && state.targetOrigin !== canonical) {
				throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'this desktop is already bound to another relay origin')
			}
			const accountToken = token(), desktopToken = token(), desktopDigest = digestOf('desktop', desktopToken)
			if (!desktopDigest) throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'desktop digest is unavailable')
			const prepared = await this.tx.prepare({ kind: 'redeem', opOrigin: canonical, expectedEpoch: 0,
				subject: {}, candidates: { accountToken, desktopToken }, desktopDigest })
			const receipt = await this.tx.recoverable(prepared, () => this.http.redeem({ origin: canonical, invite,
				operationId: prepared.operationId, accountDigest: digestOf('account', accountToken), desktopDigest }),
			() => this.http.recoverAccount({ origin: canonical, accountToken, operationId: prepared.operationId, desktopDigest }))
			await this.tx.commitAccount(prepared, receipt, { accountToken, desktopToken })
			await this.#afterAccountBound()
			await this.refreshQuota()
			return this.status()
		})
	}

	/** 总开关：原子推进受影响设备的 revision，再按最新策略启停。 */
	async setEnabled(enabled) {
		return this.#run(async () => {
			const value = enabled === true
			const state = await this.store.update(() => this.store.load(), current => {
				const nextPolicy = { ...current.policy, enabled: value }
				const devices = { ...current.devices }
				if (current.policy.enabled !== value) {
					// 实际授权投影前后对比：覆盖 v3 paused + 旧 v2 granted 的切换。
					const afterState = { ...current, policy: nextPolicy }, at = this.now()
					for (const [pairId, device] of Object.entries(devices)) {
						const before = readRelayAuthority(current, pairId, { now: at })?.authority
						const after = readRelayAuthority(afterState, pairId, { now: at })?.authority
						if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) devices[pairId] = { ...device, revision: (device.revision ?? 1) + 1 }
					}
				}
				return { state: { ...current, policy: nextPolicy, devices } }
			})
			if (!value) {
				for (const pairId of Object.keys(state.devices)) this.#dialer()?.stop(pairId)
				for (const pairId of Object.keys(state.devices)) await this.#pauseRoute(pairId).catch(error => { if (error?.code === 'ACCESS_READONLY') throw error; this.#log('relay pause failed: %s', error?.message) })
				return this.status()
			}
			for (const [pairId, device] of Object.entries(state.devices)) {
				if (!device.phoneKey || device.allowRelay !== true) continue
				try { await this.#ensureRoute(pairId) } catch (error) { if (error?.code === 'ACCESS_READONLY') throw error; this.#log('relay route enable failed for %s: %s', pairId, error?.message) }
			}
			return this.status()
		})
	}

	async setDefaultAllowRelay(value) {
		return this.#run(async () => {
			await this.store.update(() => this.store.load(), current => ({
				state: { ...current, policy: { ...current.policy, defaultAllowRelay: value === true } },
			}))
			return this.status()
		})
	}

	/** 单设备开关：关闭时先停本地连接，再提交 paused；只影响这台配对。 */
	async setDeviceRelay(pairId, allow) {
		return this.#run(async () => {
			if (!isPairId(pairId) || !this.#pairing(pairId)) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'pairing not found')
			await this.#register(pairId, { ensureRoute: false })
			const value = allow === true
			if (!value) this.#dialer()?.stop(pairId)
			const state = await this.store.update(() => this.store.load(), current => {
				const device = current.devices[pairId]
				if (!device) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'device not found')
				return { state: { ...current, devices: { ...current.devices, [pairId]: { ...device, allowRelay: value } } } }
			})
			if (!value) {
				await this.#pauseRoute(pairId).catch(error => { if (error?.code === 'ACCESS_READONLY') throw error; this.#log('relay pause failed: %s', error?.message) })
				return this.status()
			}
			if (state.policy.enabled !== true) return this.status()
			await this.#ensureRoute(pairId)
			return this.status()
		})
	}

	/** 账户换密：旧 accountToken 发起，使用 prepare 持久化的 account expectedEpoch。 */
	async rotateAccount() {
		return this.#run(async () => {
			const state = this.#state(), origin = this.#requireOrigin(state)
			const account = state.accountsByOrigin[origin]
			if (!account) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'no relay account is bound')
			const nextAccountToken = token()
			const prepared = await this.tx.prepare({ kind: 'rotate-account', opOrigin: origin, expectedEpoch: account.accountEpoch,
				subject: { ownerId: account.ownerId }, candidates: { accountToken: nextAccountToken } })
			const receipt = await this.tx.recoverable(prepared, () => this.http.rotateAccount({ origin,
				accountToken: account.accountToken, operationId: prepared.operationId, expectedEpoch: prepared.expectedAccountEpoch,
				nextDigest: digestOf('account', nextAccountToken) }),
			() => this.tx.recoverWith(prepared, [account.accountToken, nextAccountToken], 'account'))
			await this.tx.commitAccount(prepared, receipt, { accountToken: nextAccountToken, desktopToken: account.desktopToken })
			this.#rebuildDialers(origin)
			return this.status()
		})
	}

	/** 桌面换密：仍由 accountToken 发起；HTTP 代际来自持久化待办，不用当前账户代际顶替。 */
	async rotateDesktop() {
		return this.#run(async () => {
			const state = this.#state(), origin = this.#requireOrigin(state)
			const account = state.accountsByOrigin[origin]
			if (!account) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'no relay account is bound')
			const nextDesktopToken = token()
			const prepared = await this.tx.prepare({ kind: 'rotate-desktop', opOrigin: origin, expectedEpoch: account.accountEpoch,
				subject: { ownerId: account.ownerId }, candidates: { desktopToken: nextDesktopToken } })
			const receipt = await this.tx.recoverable(prepared, () => this.http.rotateDesktop({ origin,
				accountToken: account.accountToken, operationId: prepared.operationId, expectedEpoch: prepared.expectedDesktopEpoch,
				nextDigest: digestOf('desktop', nextDesktopToken) }),
			() => this.http.rotateDesktop({ origin, accountToken: account.accountToken, operationId: prepared.operationId,
				expectedEpoch: prepared.expectedDesktopEpoch, nextDigest: digestOf('desktop', nextDesktopToken) }))
			await this.tx.commitAccount(prepared, receipt, { accountToken: account.accountToken, desktopToken: nextDesktopToken })
			this.#rebuildDialers(origin)
			return this.status()
		})
	}

	/** 手机路由换密：原 routeId + 当前 epoch 执行 PUT，成功后按最新策略重拨。 */
	async rotateRoute(pairId) {
		return this.#run(async () => {
			this.#assertConverged()
			const { device, route } = selectedRoute(this.#state(), pairId)
			if (!device || !route) throw new RelayAccessError('ACCESS_ROUTE_UNKNOWN', 'device has no access route')
			await this.#createRoute(pairId, { rotate: true })
			return this.status()
		})
	}

	/** 显式对账：待办或未确认撤销意图；成功后才清理。 */
	async reconcile(operationIdValue) {
		return this.#run(async () => {
			this.#assertConverged()
			const state = this.#state()
			const revocation = (state.revocations ?? []).find(item => item.operationId === operationIdValue)
			if (revocation) { await this.#reconcileRevocation(revocation, { cleanupPair: true }); return this.status() }
			const operation = state.pendingOps.find(op => op.operationId === operationIdValue)
			if (!operation) throw new RelayAccessError('ACCESS_OPERATION_UNKNOWN', 'pending operation not found')
			let receipt
			try { receipt = await this.tx.recoverPending(operation) } catch (error) {
				const tombstone = operation.kind === 'route-state' && operation.state === 'revoked'
					&& error instanceof RelayHttpError && error.status === 401
				if (!tombstone) throw error
				const account = this.#state().accountsByOrigin[operation.opOrigin]
				if (!account?.desktopToken) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'no desktop credential for revocation')
				receipt = await this.http.setRouteState({ origin: operation.opOrigin, desktopToken: account.desktopToken,
					routeId: operation.routeId, operationId: operation.operationId,
					expectedRouteEpoch: operation.expectedRouteEpoch, state: 'revoked' })
			}
			await this.#applyRecovered(operation, receipt)
			return this.status()
		})
	}

	/** 删除配对：锁内先持久化撤销目标，再停拨/断连/清理；重试复用原撤销 ID。 */
	async revokePairing(pairId) {
		return this.#run(async () => {
			this.#assertConverged()
			if (!isPairId(pairId)) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'pairing id is invalid')
			let snapshot
			await this.store.update(() => this.store.load(), current => {
				const targets = revocationTargets(current, pairId), next = persistRevocations(current, targets, { now: this.now(), newId: operationId })
				snapshot = { targets, records: (next.revocations ?? []).filter(record => record.pairId === pairId || targets.some(target => target.routeId === record.routeId && target.origin === record.origin)) }
				const device = current.devices[pairId]
				return { state: device ? { ...next, devices: { ...next.devices, [pairId]: { ...device, allowRelay: false, authorityState: 'revoked' } } } : next }
			})
			this.#dialer()?.stop(pairId); try { this.terminate?.(pairId) } catch { /* best effort */ }
			const confirmed = new Set()
			for (const target of snapshot.targets) {
				const record = this.#state().revocations.find(item => item.origin === target.origin && item.routeId === target.routeId)
				if (!record) continue
				try { await this.#reconcileRevocation(record, { keepRevocation: true }); confirmed.add(record.operationId) } catch (error) {
					if (error?.code === 'ACCESS_READONLY' || error?.code === 'ACCESS_ORIGIN_MISMATCH') throw error
				}
			}
			await this.store.update(() => this.store.load(), current => {
				this.#assertConverged()
				const item = current.devices[pairId], routes = { ...current.accessRoutes }
				for (const target of snapshot.targets) {
					const route = routes[target.routeId]; if (!route) continue
					if (route.origin !== target.origin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the frozen revocation target')
					if (route.pairId === pairId || item?.selectedRoute?.routeId === target.routeId) delete routes[target.routeId]
				}
				if (item?.selectedRoute?.kind === 'access') {
					const route = routes[item.selectedRoute.routeId], target = snapshot.targets.find(value => value.routeId === item.selectedRoute.routeId)
					if (route && (!target || target.origin !== route.origin || route.origin !== item.selectedRoute.origin)) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'selected route origin does not match the frozen revocation target')
					if (target) delete routes[item.selectedRoute.routeId]
				}
				const { [pairId]: _removed, ...devices } = current.devices, frozen = new Map(), confirmedPending = new Set()
				for (const record of snapshot.records) {
					const ids = record.pendingIds ?? (record.createPendingId ? [record.createPendingId] : [])
					for (const id of ids) { const owner = frozen.get(id); if (owner && (owner.routeId !== record.routeId || owner.origin !== record.origin)) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'frozen pending id maps to conflicting targets'); frozen.set(id, { routeId: record.routeId, origin: record.origin }) }
					if (confirmed.has(record.operationId)) for (const id of ids) confirmedPending.add(id)
				}
				const pendingOps = current.pendingOps.filter(op => {
					const target = frozen.get(op.operationId)
					if (!target) return true
					if (op.routeId !== target.routeId || op.opOrigin !== target.origin) throw new RelayAccessError('ACCESS_ORIGIN_MISMATCH', 'pending origin does not match its frozen revocation target')
					if (confirmedPending.has(op.operationId)) return false
					return op.kind === 'route-create' || (op.kind === 'route-state' && op.state === 'revoked')
				})
				return { state: { ...current, devices, accessRoutes: routes, pendingOps,
					revocations: (current.revocations ?? []).filter(item => !confirmed.has(item.operationId)) } }
			})
			this.reachability.delete(pairId); return this.status()
		})
	}
	/** 刷新配额与期限；只投影本地白名单，availableBytes:null 原样保留。 */
	async refreshQuota() {
		const state = this.#state(), origin = this.#origin(state)
		const account = origin ? state.accountsByOrigin[origin] : null
		if (!account?.desktopToken) { this.quota = null; return null }
		try {
			this.quota = quotaFromStatus(await this.http.desktopStatus({ origin, desktopToken: account.desktopToken }), this.now())
			this.#markReachability(this.quota.state)
		} catch (error) {
			this.quota = null
			this.#markReachability(error?.status === 429 ? 'rate_limited' : error?.status === 403 ? 'quota_exhausted' : 'unavailable')
		}
		return this.quota
	}

	#markReachability(state) {
		const sample = reachabilitySnapshot(state, this.now())
		let devices = {}
		try { devices = this.#state().devices } catch { /* keep last samples */ }
		for (const pairId of Object.keys(devices)) this.reachability.set(pairId, sample)
	}

	knownOperationIds() {
		try { return knownOperationIds(this.#state()) } catch { return new Set() }
	}

	reachabilityFor(pairId) { return this.reachability.get(pairId) ?? null }
	markReachable(pairId) { this.reachability.set(pairId, reachabilitySnapshot('reachable', this.now())) }
	markUnavailable(pairId, reason) { this.reachability.set(pairId, reachabilitySnapshot('unavailable', this.now(), reason)) }

	#requireOrigin(state) {
		const origin = this.#origin(state)
		if (!origin) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'no relay account is bound')
		return origin
	}

	#defaultOrigin() {
		const value = typeof this.defaultOrigin === 'function' ? this.defaultOrigin() : this.defaultOrigin
		if (!value) throw new RelayAccessError('ACCESS_ORIGIN_UNKNOWN', 'a relay origin is required')
		return value
	}

	/** 有效授权：总开关 + 设备开关 + 当前选中路线仍在有效期内。 */
	#effective(state, pairId) {
		const device = state.devices?.[pairId]
		if (!device?.allowRelay || state.policy.enabled !== true) return false
		const route = routeForDevice(state, pairId)
		if (route) return route.remoteState === 'active' && route.expiresAt > this.now()
		const selected = device.selectedRoute
		return selected?.kind === 'legacy' && Number.isSafeInteger(device.legacy?.expiresAt) && device.legacy.expiresAt > this.now()
	}

	/** 按最新策略启停单台 dialer；Wi-Fi 直连不受影响。 */
	#syncDialer(pairId) {
		const state = this.#state(), record = this.#pairing(pairId)
		const active = Boolean(record) && this.#converged() && this.#effective(state, pairId)
		if (active) this.#dialer()?.start(record)
		else this.#dialer()?.stop(pairId)
		return active
	}

	async #registerDevice(record, { ensureRoute = true } = {}) {
		if (!record?.id || !isToken(record.phoneKey ?? '')) return null
		await this.store.update(() => this.store.load(), current => {
			const device = current.devices[record.id]
			if (device) {
				if (device.phoneKey !== undefined && device.phoneKey !== record.phoneKey) throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'device is bound to another phoneKey')
				return { state: current, publish: false }
			}
			return { state: { ...current, devices: { ...current.devices, [record.id]: {
				phoneKey: record.phoneKey, allowRelay: current.policy.defaultAllowRelay === true,
				authorityState: 'unconfigured', revision: 1, selectedRoute: 'none',
			} } } }
		})
		const latest = this.#state(), device = latest.devices[record.id]
		if (ensureRoute && this.#converged() && latest.policy.enabled === true && device?.allowRelay === true) await this.#ensureRoute(record.id)
		return device ?? null
	}

	/** 领取入口也走串行队列；内部调用私有实现避免重入。 */
	registerDevice(record, options = {}) { return this.#run(() => this.#registerDevice(record, options)) }

	async #register(pairId, options = {}) {
		const record = this.#pairing(pairId)
		if (record?.phoneKey) await this.#registerDevice(record, options)
	}

	#rebuildDialers(origin) {
		const state = this.#state()
		for (const [pairId, device] of Object.entries(state.devices)) {
			const route = routeForDevice(state, pairId)
			if (route?.origin !== origin && device.legacy?.origin !== origin) continue
			this.#dialer()?.stop(pairId)
			this.#syncDialer(pairId)
		}
	}
	async #ensureRoute(pairId) {
		if (!this.#converged()) { this.#dialer()?.stop(pairId); return }
		const state = this.#state(), device = state.devices[pairId]
		if (!device || state.policy.enabled !== true || device.allowRelay !== true) { this.#syncDialer(pairId); return }
		if (!this.#pairing(pairId)) return
		const route = routeForDevice(state, pairId)
		if (route) {
			// revoked 是硬闸门：绝不自动恢复，也不回退旧 v2。
			if (route.remoteState === 'revoked') { this.#syncDialer(pairId); return }
			if (route.expiresAt <= this.now()) await this.#createRoute(pairId, { rotate: true })
			else if (route.remoteState !== 'active') await this.#setRouteState(pairId, 'active')
			else this.#syncDialer(pairId)
			return
		}
		if (device.selectedRoute?.kind === 'legacy' && device.legacy) { this.#syncDialer(pairId); return }
		if (!this.#origin(state) || !state.accountsByOrigin[this.#origin(state)]) return
		await this.#createRoute(pairId)
	}
	async #createRoute(pairId, { rotate = false } = {}) {
		this.#assertConverged()
		const existing = rotate ? routeForDevice(this.#state(), pairId) : null
		// R3 的 PUT 只会把路线置为 active；暂停中的路线不支持原地换密，出网前拒绝。
		if (rotate && existing?.remoteState !== 'active') throw new RelayAccessError('ACCESS_ROUTE_STATE_UNSUPPORTED', 'route credential rotation requires an active route')
		const phoneToken = token(), resume = token()
		const { account, routeId, prepared } = await this.#prepareRoute(pairId, 'route-create', {
			routeId: rotate ? routeForDevice(this.#state(), pairId)?.routeId : undefined,
			candidates: { phoneToken, resume },
		})
		const receipt = await this.tx.recoverable(prepared, () => this.http.upsertRoute({ origin: prepared.opOrigin,
			desktopToken: account.desktopToken, routeId, operationId: prepared.operationId,
			expectedRouteEpoch: prepared.expectedEpoch, phoneDigest: digestOf('phone', phoneToken), resumeDigest: digestOf('resume', resume) }),
		() => this.tx.recoverWith(prepared, [account.desktopToken], 'desktop'))
		this.#assertConverged()
		await this.tx.commitRoute(prepared, pairId, receipt, { phoneToken, resume })
		// 换代后旧链上的 token 已失效：先停旧链，再按最新策略启动新链。
		this.#dialer()?.stop(pairId)
		this.#syncDialer(pairId)
		return this.#state().accessRoutes[routeId]
	}

	async #pauseRoute(pairId) {
		const { route } = selectedRoute(this.#state(), pairId)
		if (!route || route.remoteState === 'paused' || route.remoteState === 'revoked') return null
		return this.#setRouteState(pairId, 'paused')
	}
	async #setRouteState(pairId, stateValue) {
		this.#assertConverged()
		const { route } = selectedRoute(this.#state(), pairId)
		if (!route) return null
		const { account, routeId, prepared } = await this.#prepareRoute(pairId, 'route-state', { state: stateValue })
		await this.#commitRouteState(prepared, route, account, stateValue)
		if (stateValue === 'active') this.#dialer()?.stop(pairId)
		this.#syncDialer(pairId)
		return this.#state().accessRoutes[routeId] ?? null
	}
	async #commitRouteState(prepared, route, account, stateValue) {
		this.#assertConverged()
		const receipt = await this.tx.recoverable(prepared, () => this.http.setRouteState({ origin: route.origin,
			desktopToken: account.desktopToken, routeId: route.routeId, operationId: prepared.operationId,
			expectedRouteEpoch: prepared.expectedEpoch, state: stateValue }),
		() => this.tx.recoverWith(prepared, [account.desktopToken], 'desktop'))
		this.#assertConverged()
		return this.tx.commitRoute(prepared, prepared.subject.pairId, receipt)
	}
	async #prepareRoute(pairId, kind, extra = {}) {
		const state = this.#state(), device = state.devices[pairId]
		// 既有路线一律使用实体自身 origin/归属账户；只有新建路线才用 targetOrigin。
		const route = routeForDevice(state, pairId)
		const origin = route?.origin ?? this.#origin(state)
		const account = origin ? state.accountsByOrigin[origin] : null
		if (!device || !account) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'device has no relay account')
		const routeId = extra.routeId ?? route?.routeId ?? operationId()
		const prepared = await this.tx.prepare({ kind, opOrigin: origin, expectedEpoch: extra.expectedEpoch ?? (route?.routeEpoch ?? 0),
			routeId, state: extra.state, subject: { pairId, phoneKey: device.phoneKey, ownerId: account.ownerId },
			candidates: extra.candidates ?? {} })
		return { state, device, account, route, routeId, prepared }
	}
	async #applyRecovered(operation, receipt) {
		this.#assertConverged()
		if (!receipt) return
		if (operation.kind === 'redeem' || operation.kind === 'recover') {
			await this.tx.commitAccount(operation, receipt, operation.candidates)
			await this.#afterAccountBound()
			return
		}
		if (operation.kind === 'rotate-account' || operation.kind === 'rotate-desktop') {
			const account = this.#state().accountsByOrigin[operation.opOrigin]
			await this.tx.commitAccount(operation, receipt, {
				accountToken: operation.kind === 'rotate-account' ? operation.candidates.accountToken : account?.accountToken,
				desktopToken: operation.kind === 'rotate-desktop' ? operation.candidates.desktopToken : account?.desktopToken,
			})
			this.#rebuildDialers(operation.opOrigin)
			return
		}
		if (ROUTE_KINDS.has(operation.kind)) {
			await this.tx.commitRoute(operation, operation.subject.pairId, receipt, operation.candidates)
			this.#dialer()?.stop(operation.subject.pairId)
			await this.#ensureRoute(operation.subject.pairId)
		}
	}

	/** 账户首次绑定/恢复后：总开关已开时为已允许设备补建路由。 */
	async #afterAccountBound() {
		if (!this.#converged() || this.#state().policy.enabled !== true) return
		for (const [pairId, device] of Object.entries(this.#state().devices)) {
			if (!device.phoneKey || device.allowRelay !== true) continue
			// 单台补建失败不能阻断其余设备。
			try { await this.#ensureRoute(pairId) } catch (error) { if (error?.code === 'ACCESS_READONLY') throw error; this.#log('relay route provisioning failed for %s: %s', pairId, error?.message) }
		}
	}
	async #reconcileRevocation(revocation, options = {}) {
		return reconcileRevocation({ store: this.store, http: this.http, tx: this.tx, assertConverged: () => this.#assertConverged() }, revocation, options)
	}
}
