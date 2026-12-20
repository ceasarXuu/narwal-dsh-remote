// 桌面中继设置与 v3 路由控制器（#9 D2-B）：串行变更、先持久化意图再出网。
import { randomBytes } from 'node:crypto'

import {
	ROUTE_KINDS, RelayAccessError, canonicalOrigin, digestOf, emptyAccessState, isPairId, isToken,
} from './relay-access-schema.js'
import { routeForDevice } from './relay-access-operations.js'
import {
	applyPolicyEnabledState, isBillingPausedBlocked, isEffectiveRelayRoute, reachabilitySnapshot,
	repairStuckCommercialAccessState, seedMissingDevicesState, selectedRoute,
} from './relay-access-session.js'
import { buildStatus, knownOperationIds, quotaFromStatus } from './relay-access-status.js'
import { RelayAccessTransactions, findReusableRouteStatePending } from './relay-access-transactions.js'
import { executeRevokePairing, reconcileRevocation } from './relay-access-revocations.js'

const token = () => randomBytes(32).toString('hex')
const operationId = () => randomBytes(16).toString('hex')

export class RelayAccessController {
	constructor({ store, http, pairings, dialer, defaultOrigin, bridge, now = Date.now, terminate, converged = () => true, reconcileDelayMs = 30_000 }) {
		Object.assign(this, {
			store, http, pairings, dialer, defaultOrigin, bridge, now, terminate, isConverged: converged,
			tx: new RelayAccessTransactions({ store, http, now, id: operationId }),
			quota: null, reachability: new Map(), chain: Promise.resolve(),
			reconcileDelayMs, reconcileBackoffMs: reconcileDelayMs, reconcileTimer: null, stopped: false,
		})
		this.store.guard = () => { if (this.stopped) throw new RelayAccessError('ACCESS_STOPPED', 'relay access controller is stopped'); this.#assertConverged() }
	}
	stop() { this.stopped = true; if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); this.reconcileTimer = null } try { this.bridge?.watchCompanion?.stopAll?.() } catch { /* best effort */ } return this.chain }
	#run(task) { const exec = () => (this.stopped ? undefined : task()); const next = this.chain.then(exec, exec); this.chain = next.catch(() => {}); return next }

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

	/** 启动入口：先把 D1 旧形一次性迁到 P0 路由实体形状，再默认启用桌面中继协作并恢复路由。 */
	async boot() {
		return this.#run(async () => {
			await this.store.migrate()
			if (!this.#converged()) return this.status()
			const pairedRecords = (this.pairings()?.list?.() ?? []).filter(record => record.phoneKey)
			const missingDevices = pairedRecords.filter(record => !this.#state().devices[record.id])
			if (missingDevices.length > 0 || repairStuckCommercialAccessState(this.#state())) {
				try {
					await this.store.update(() => this.store.load(), current => {
						const seeded = missingDevices.length > 0 ? seedMissingDevicesState(current, missingDevices) : current
						return { state: repairStuckCommercialAccessState(seeded) ?? seeded }
					})
				} catch (error) {
					if (error?.code === 'ACCESS_READONLY') throw error
					this.#log('relay auto-enable failed: %s', error?.message)
				}
			}
			if (this.stopped) return this.status()
			try { await this.#reconcilePendingRouteStates() } catch (error) {
				if (error?.code === 'ACCESS_READONLY') throw error
				this.#log('relay pending route-state reconcile failed: %s', error?.message)
			}
			if (this.stopped) return this.status()
			for (const [pairId, device] of Object.entries(this.#state().devices)) {
				if (this.stopped) break
				if (!device.phoneKey || device.allowRelay !== true) continue
				try { await this.#ensureRoute(pairId) } catch (error) { if (error?.code === 'ACCESS_READONLY') throw error; this.#log('relay route restore failed for %s: %s', pairId, error?.message) }
			}
			if (!this.stopped && this.tx.hasPendingRouteStates(this.#state())) this.#scheduleRouteStateReconcile()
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
			const state = await this.store.update(() => this.store.load(), current => ({
				state: applyPolicyEnabledState(current, value, this.now()),
			}))
			if (!value) {
				try { this.bridge?.watchCompanion?.stopAll?.() } catch { /* best effort */ }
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
				state: { ...current, policy: { ...current.policy, defaultAllowRelay: value === true, explicit: true } },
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
			if (!value) { try { this.bridge?.watchCompanion?.stopCompanionSocket?.(pairId) } catch { /* best effort */ } this.#dialer()?.stop(pairId) }
			const state = await this.store.update(() => this.store.load(), current => {
				const device = current.devices[pairId]
				if (!device) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'device not found')
				return { state: { ...current, devices: { ...current.devices, [pairId]: { ...device, allowRelay: value, allowRelayExplicit: true } } } }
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
			const receipt = await this.tx.recoverExplicit(operation)
			await this.#applyRecovered(operation, receipt)
			return this.status()
		})
	}

	/** 删除配对：锁内先持久化撤销目标，再停拨/断连/清理；重试复用原撤销 ID。 */
	async revokePairing(pairId) {
		return this.#run(async () => {
			this.#assertConverged()
			if (!isPairId(pairId)) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'pairing id is invalid')
			try { this.bridge?.watchCompanion?.stopCompanionSocket?.(pairId) } catch { /* best effort */ }
			await executeRevokePairing({
				store: this.store, http: this.http, tx: this.tx, now: this.now, newId: operationId,
				assertConverged: () => this.#assertConverged(), readState: () => this.#state(),
				stopDialer: id => this.#dialer()?.stop(id), terminate: this.terminate,
			}, pairId)
			this.reachability.delete(pairId)
			return this.status()
		})
	}
	/** 静默后台对账并清理遗留的非撤销 route-state 待办，无需人工干预。 */
	async reconcilePendingRouteStates() {
		return this.#run(() => this.#reconcilePendingRouteStates())
	}

	async #reconcilePendingRouteStates(options = {}) {
		if (this.stopped) return { reconciled: 0, pruned: 0, remaining: 0 }
		const result = await this.tx.reconcilePendingRouteStates({
			...options,
			converged: () => !this.stopped && this.#converged(),
			stopped: () => this.stopped,
			applyRecovered: (operation, receipt) => this.#applyRecovered(operation, receipt),
			log: (message, ...args) => this.#log(message, ...args),
		})
		if (this.stopped) return result
		if (result.remaining > 0) this.#scheduleRouteStateReconcile()
		else this.reconcileBackoffMs = this.reconcileDelayMs
		return result
	}

	#scheduleRouteStateReconcile() {
		if (this.stopped || this.reconcileTimer || !(this.reconcileDelayMs > 0)) return
		const delay = this.reconcileBackoffMs
		this.reconcileBackoffMs = Math.min(delay * 2, 300_000)
		this.reconcileTimer = setTimeout(() => {
			this.reconcileTimer = null
			if (this.stopped) return
			void this.reconcilePendingRouteStates().catch(error => this.#log('relay background reconcile failed: %s', error?.message))
		}, delay)
		this.reconcileTimer.unref?.()
	}

	/** 刷新配额与期限；只投影本地白名单，availableBytes:null 原样保留。 */
	async refreshQuota() {
		const state = this.#state(), origin = this.#origin(state)
		const account = origin ? state.accountsByOrigin[origin] : null
		if (!account?.desktopToken) { this.quota = null; return null }
		try {
			this.quota = quotaFromStatus(await this.http.desktopStatus({ origin, desktopToken: account.desktopToken }), this.now())
			if (this.stopped) return this.quota
			this.#markReachability(this.quota.state)
			if (!this.stopped && this.tx.hasPendingRouteStates(this.#state())) void this.reconcilePendingRouteStates().catch(() => {})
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
	#effective(state, pairId) { return isEffectiveRelayRoute(state, pairId, this.now()) }

	/** 按最新策略启停单台 dialer；Wi-Fi 直连不受影响。 */
	#syncDialer(pairId) {
		if (this.stopped) return false
		const state = this.#state(), record = this.#pairing(pairId)
		const active = Boolean(record) && this.#converged() && this.#effective(state, pairId)
		if (active) this.#dialer()?.start(record)
		else this.#dialer()?.stop(pairId)
		return active
	}

	async #applyLocalDeviceRegistration(record) {
		if (!record?.id || !isToken(record.phoneKey ?? '')) return null
		await this.store.update(() => this.store.load(), current => {
			const device = current.devices[record.id]
			if (device) {
				if (device.phoneKey !== undefined && device.phoneKey !== record.phoneKey) throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'device is bound to another phoneKey')
				return { state: current, publish: false }
			}
			return { state: { ...current, devices: { ...current.devices, [record.id]: {
				phoneKey: record.phoneKey, allowRelay: current.policy?.defaultAllowRelay === true,
				authorityState: 'unconfigured', revision: 1, selectedRoute: 'none',
			} } } }
		})
		return this.#state().devices[record.id] ?? null
	}
	async #registerDevice(record, { ensureRoute = true } = {}) {
		const device = await this.#applyLocalDeviceRegistration(record)
		if (!device) return null
		const latest = this.#state()
		if (ensureRoute && this.#converged() && latest.policy.enabled === true && latest.devices[record.id]?.allowRelay === true) await this.#ensureRoute(record.id)
		return this.#state().devices[record.id] ?? device
	}
	/** 仅在本地持久化新扫码设备（只拿本地文件锁，绕过队列中的慢云端撤销请求 R7-01）。 */
	registerLocalDevice(record) { return this.stopped ? Promise.resolve(null) : this.#applyLocalDeviceRegistration(record) }
	/** 与控制器共享串行链的外部入口（如 prepareBillingRoute R7-02），避免和后台建路并发改同一设备。 */
	runSerialized(task) {
		if (this.stopped) return Promise.reject(new RelayAccessError('ACCESS_STOPPED', 'relay access controller is stopped'))
		return this.#run(() => { if (this.stopped) throw new RelayAccessError('ACCESS_STOPPED', 'relay access controller is stopped'); return task() })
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
		if (this.stopped) return
		if (!this.#converged()) { this.#dialer()?.stop(pairId); return }
		const state = this.#state(), device = state.devices[pairId]
		if (!device || state.policy.enabled !== true || device.allowRelay !== true) { this.#syncDialer(pairId); return }
		if (!this.#pairing(pairId)) return
		let route = routeForDevice(state, pairId)
		if (route) {
			if (route.remoteState === 'revoked' || isBillingPausedBlocked(this.bridge, pairId, route)) { this.#syncDialer(pairId); return }
			if (route.expiresAt <= this.now() && this.bridge?.billing?.sync) {
				await this.bridge.billing.sync(pairId).catch(() => {})
				await this.bridge.billing.flushLifecycle?.(pairId).catch(() => {})
				route = routeForDevice(this.#state(), pairId)
				if (!route || route.remoteState === 'revoked' || isBillingPausedBlocked(this.bridge, pairId, route)) { this.#syncDialer(pairId); return }
				if (route.expiresAt <= this.now() && this.bridge.billing.activation?.(pairId) && !this.bridge.billing.isLegacy?.(pairId)) { this.#syncDialer(pairId); return }
			}
			if (route.expiresAt <= this.now()) await this.#createRoute(pairId, { rotate: true })
			else if (route.remoteState !== 'active') await this.#setRouteState(pairId, 'active')
			else this.#syncDialer(pairId)
			return
		}
		if (device.selectedRoute?.kind === 'legacy' && device.legacy) { this.#syncDialer(pairId); return }
		// 仅拥有旧邀请码 `accountToken` 的桌面允许自动建路；商业化桌面须由手机直连 `prepareBillingRoute` 按真实区域/账号创建路由（R8-01）。
		const origin = this.#origin(state), account = origin ? state.accountsByOrigin[origin] : null
		if (!account?.accountToken) return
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
		const state = this.#state()
		const { device, route } = selectedRoute(state, pairId)
		if (!route) return null
		const account = state.accountsByOrigin[route.origin]
		const existing = findReusableRouteStatePending(state, pairId, stateValue, route, device, account)
		const preparedOp = existing
			? { account, routeId: route.routeId, prepared: existing }
			: await this.#prepareRoute(pairId, 'route-state', { state: stateValue })
		try {
			await this.#commitRouteState(preparedOp.prepared, route, preparedOp.account, stateValue)
		} catch (error) {
			if (stateValue !== 'revoked' && this.tx.hasPendingRouteStates(this.#state())) this.#scheduleRouteStateReconcile()
			throw error
		}
		if (stateValue === 'active') this.#dialer()?.stop(pairId)
		this.#syncDialer(pairId)
		return this.#state().accessRoutes[preparedOp.routeId] ?? null
	}
	async #commitRouteState(prepared, route, account, stateValue) {
		this.#assertConverged()
		const receipt = await this.tx.recoverable(prepared, () => this.http.setRouteState({ origin: route.origin,
			desktopToken: account.desktopToken, routeId: route.routeId, operationId: prepared.operationId,
			expectedRouteEpoch: prepared.expectedEpoch, state: stateValue }), () => this.tx.recoverWith(prepared, [account.desktopToken], 'desktop'))
		this.#assertConverged(); return this.tx.commitRoute(prepared, prepared.subject.pairId, receipt)
	}
	async #prepareRoute(pairId, kind, extra = {}) {
		const state = this.#state(), device = state.devices[pairId], route = routeForDevice(state, pairId)
		const origin = route?.origin ?? this.#origin(state), account = origin ? state.accountsByOrigin[origin] : null
		if (!device || !account) throw new RelayAccessError('ACCESS_ACCOUNT_UNKNOWN', 'device has no relay account')
		const routeId = extra.routeId ?? route?.routeId ?? operationId()
		const prepared = await this.tx.prepare({ kind, opOrigin: origin, expectedEpoch: extra.expectedEpoch ?? (route?.routeEpoch ?? 0),
			routeId, state: extra.state, subject: { pairId, phoneKey: device.phoneKey, ownerId: account.ownerId }, candidates: extra.candidates ?? {} })
		return { state, device, account, route, routeId, prepared }
	}
	async #applyRecovered(operation, receipt) {
		if (this.stopped || !receipt) return
		this.#assertConverged()
		if (operation.kind === 'redeem' || operation.kind === 'recover') {
			await this.tx.commitAccount(operation, receipt, operation.candidates); await this.#afterAccountBound(); return
		}
		if (operation.kind === 'rotate-account' || operation.kind === 'rotate-desktop') {
			const account = this.#state().accountsByOrigin[operation.opOrigin]
			await this.tx.commitAccount(operation, receipt, {
				accountToken: operation.kind === 'rotate-account' ? operation.candidates.accountToken : account?.accountToken,
				desktopToken: operation.kind === 'rotate-desktop' ? operation.candidates.desktopToken : account?.desktopToken,
			}); this.#rebuildDialers(operation.opOrigin); return
		}
		if (ROUTE_KINDS.has(operation.kind)) {
			await this.tx.commitRoute(operation, operation.subject.pairId, receipt, operation.candidates)
			this.#dialer()?.stop(operation.subject.pairId); await this.#ensureRoute(operation.subject.pairId)
		}
	}
	async #afterAccountBound() {
		if (!this.#converged() || this.#state().policy.enabled !== true) return
		for (const [pairId, device] of Object.entries(this.#state().devices)) {
			if (!device.phoneKey || device.allowRelay !== true) continue
			try { await this.#ensureRoute(pairId) } catch (error) { if (error?.code === 'ACCESS_READONLY') throw error; this.#log('relay route provisioning failed for %s: %s', pairId, error?.message) }
		}
	}
	async #reconcileRevocation(revocation, options = {}) {
		return reconcileRevocation({ store: this.store, http: this.http, tx: this.tx, assertConverged: () => this.#assertConverged() }, revocation, options)
	}
}
