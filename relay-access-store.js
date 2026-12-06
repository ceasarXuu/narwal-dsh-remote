// 中继访问材料（access-v1.json）与发布水位（access-watermark-v1.json），见 §3.1：
// durable 候选 → durable 水位 → rename → fsync 目录，摘要吻合才发布；重启只前滚精确匹配的候选。
import { randomBytes } from 'node:crypto'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
	anchorProfile, assertPrivateDirectory, readPrivateFile, readdirNames, sha256Hex, syncDirectory,
	withStateLock, writeFileDurableSync,
} from './relay-pairing-store.js'

export * from './relay-access-schema.js'
import {
	ACCESS_DIR, ACCESS_FILE, CANDIDATE, RECEIPTS_LIMIT, ROTATE_KINDS, ROUTE_KINDS, WATERMARK_FILE, RelayAccessError,
	assertExpected, assertSameAs, assertSameEpochs, applyRevisionBumps, bindingsFrom, broken, defined,
	canonicalOrigin, emptyAccessState, emptyWatermark, isAuthority, newAuthorityId, operationFrom, operationRule,
	validateAccessState, validateWatermark,
} from './relay-access-schema.js'

export class RelayAccessStore {
	constructor(profileDir, options = {}) {
		this.profile = anchorProfile(profileDir)
		this.dir = join(this.profile, ACCESS_DIR)
		this.file = join(this.dir, ACCESS_FILE)
		this.watermarkFile = join(this.dir, WATERMARK_FILE)
		this.lockPath = join(this.dir, 'state.lock')
		this.hooks = options.hooks ?? {}
		this.waitMs = options.waitMs ?? 2_000
	}
	#read(file) {
		try { return readPrivateFile(file) } catch (error) {
			if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
			throw new RelayAccessError('ACCESS_UNSAFE', `access state file is not safe: ${error.message}`, { cause: error })
		}
	}
	#parse(raw, watermark = false) {
		let state
		try { state = JSON.parse(raw.toString('utf8')) } catch {
			throw new RelayAccessError(watermark ? 'ACCESS_RESET_REQUIRED' : 'ACCESS_INVALID', 'access state is not valid JSON')
		}
		return watermark ? validateWatermark(state) : validateAccessState(state)
	}

	/** 读取并校验 access；不存在返回 null，损坏/越权抛错（调用方不得静默覆盖）。 */
	load() {
		const raw = this.#read(this.file)
		return raw === null ? null : this.#parse(raw)
	}

	loadWatermark() {
		const raw = this.#read(this.watermarkFile)
		return raw === null ? emptyWatermark() : this.#parse(raw, true)
	}

	#candidatePath(transactionId) { return transactionId ? join(this.dir, `${ACCESS_FILE}.${transactionId}.candidate`) : null }

	/** access 必须与水位属于同一次发布；前滚（读校验 + rename）只能在 state.lock 内做，故公开的
	 * verify() 不 adopt，持锁路径（update/writeLocked/repair）才走 adopt。 */
	#verify(watermark, { adopt = false } = {}) {
		const reset = (message, missing = false) => new RelayAccessError('ACCESS_RESET_REQUIRED', message, { missing })
		const hasDigest = watermark.accessSha256 !== null && watermark.transactionId !== null
		let bytes = this.#read(this.file)
		if (bytes === null && !hasDigest) return null
		if (bytes === null || sha256Hex(bytes) !== watermark.accessSha256) {
			const candidate = this.#candidatePath(watermark.transactionId)
			if (!hasDigest || candidate === null || !existsSync(candidate)) {
				// 先解析现状：损坏的 JSON 报 ACCESS_INVALID，否则才是水位不匹配。
				if (bytes !== null) this.#parse(bytes)
				throw reset('access state does not match its watermark', bytes === null)
			}
			bytes = readPrivateFile(candidate)
			if (sha256Hex(bytes) !== watermark.accessSha256) throw reset('staged candidate does not match its watermark')
			if (adopt) {
				renameSync(candidate, this.file)
				syncDirectory(this.dir)
			}
		}
		const state = this.#parse(bytes)
		for (const [pairId, device] of Object.entries(state.devices)) {
			const entry = watermark.bindings[pairId]
			if (!entry || entry.authorityId !== device.authorityId || entry.phoneKey !== (device.phoneKey ?? null)) throw reset(`access binding for ${pairId} does not match its watermark`)
			if (device.revision > entry.maxRevision) throw reset(`revision for ${pairId} is ahead of its watermark`)
		}
		return state
	}

	/** 只读视图（null = 从未发布）；不 adopt，且不匹配时抛 ACCESS_RESET_REQUIRED。 */
	verify() { return this.#verify(this.loadWatermark(), { adopt: false }) }
	/**
	 * 锁内**逻辑**视图：调用方已持有 state.lock，但这里仍然**不**前滚。
	 *
	 * 前滚（`rename` + 目录 fsync）是一次真实落盘副作用，只允许发生在两种时机：
	 * 实际发布（`#publishLocked` 会先 adopt）或显式 `repair()`。否则一次「锁内拒绝」
	 * 的调用也会把候选搬上正式名字，等于在没有任何逻辑提交时改写了磁盘。
	 */
	verifyLocked() { return this.#verify(this.loadWatermark(), { adopt: false }) }
	/** 显式前滚崩溃窗口：只有这里允许把与水位精确匹配的候选 rename 成正式文件。 */
	verifyAdopting() { return this.#verify(this.loadWatermark(), { adopt: true }) }
	/** 迁移流程专用；须已持有共享 state.lock，否则请走 update()。 */
	writeLocked(state) { return this.#publishLocked(state) }
	/** 锁内前滚崩溃窗口（水位已 durable、rename 未完成）：显式恢复入口，会真的落盘。 */
	async repair() { return this.#locked(async () => this.verifyAdopting()) }

	/** 发布事务：durable 候选 → durable 水位 → rename → fsync 目录。 */
	#publishLocked(state, { reset = false } = {}) {
		const previous = this.loadWatermark()
		const next = structuredClone(state)
		for (const [pairId, device] of Object.entries(next.devices)) {
			if (!isAuthority(device.authorityId ?? '')) device.authorityId = (reset ? undefined : previous.bindings[pairId]?.authorityId) ?? newAuthorityId()
		}
		validateAccessState(next)
		if (!reset) {
			// 持锁发布：先前滚水位匹配的候选，再按同一基线校验并写下一份。
			this.#verify(previous, { adopt: true })
			for (const [pairId, device] of Object.entries(next.devices)) {
				const entry = previous.bindings[pairId]
				if (!entry) continue
				if (entry.authorityId !== device.authorityId) throw new RelayAccessError('ACCESS_AUTHORITY_CONFLICT', `authorityId for ${pairId} may not change without reset`, { pairId })
				if (device.revision < entry.maxRevision) throw new RelayAccessError('ACCESS_REVISION_REGRESSION', `revision for ${pairId} is below the watermark`, { pairId })
			}
		}
		assertPrivateDirectory(this.dir)
		for (const name of readdirNames(this.dir)) if (CANDIDATE.test(name)) rmSync(join(this.dir, name), { force: true })
		const payload = JSON.stringify(next)
		const transactionId = randomBytes(16).toString('hex')
		const candidate = this.#candidatePath(transactionId)
		writeFileDurableSync(candidate, payload, { mode: 0o600, hooks: this.hooks })
		const watermark = validateWatermark({
			format: 1, commitSeq: previous.commitSeq + 1, transactionId,
			accessSha256: sha256Hex(Buffer.from(payload, 'utf8')),
			bindings: bindingsFrom(next, previous, { reset }),
		})
		writeFileDurableSync(this.watermarkFile, JSON.stringify(watermark), { mode: 0o600, hooks: this.hooks })
		this.hooks.publishAfterWatermark?.(this.file, 'publishAfterWatermark')
		renameSync(candidate, this.file)
		this.hooks.publishAfterRename?.(this.file, 'publishAfterRename')
		syncDirectory(this.dir)
		this.hooks.publishAfterDirSync?.(this.file, 'publishAfterDirSync')
		return next
	}

	async #locked(operation) {
		assertPrivateDirectory(this.dir)
		return withStateLock(this.lockPath, operation, { waitMs: this.waitMs })
	}

	/**
	 * 串行读改写：`mutate` 返回 `{state, expected}`；基线已过水位校验/前滚，revision 不符即冲突。
	 *
	 * **不发布即不推进水位**：`mutate` 可以用 `{state, expected, publish: false}` 明确表示
	 * 「锁内复核后决定什么都不做」（例如待领材料已过期/已被绑定）。这种 no-op 必须原样返回
	 * 基线、不写盘、也不递增 `commitSeq`——否则一次被拒绝的请求也会凭空推进发布代际。
	 */
	async update(readCurrent, mutate) {
		if (typeof readCurrent !== 'function' || typeof mutate !== 'function') throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'update requires readCurrent and mutate functions')
		return this.#locked(async () => {
			// 锁内以「水位校验并已前滚」的状态为准，避免崩溃窗口里读到旧文件后按旧基线写回。
			const base = validateAccessState(this.verifyLocked() ?? (await readCurrent()) ?? emptyAccessState())
			const result = await mutate(structuredClone(base))
			if (result?.publish === false) {
				// no-op：不校验 expected（没有写入就没有 CAS 可做），也不发布。
				return base
			}
			const next = validateAccessState(result?.state ?? result)
			assertExpected(base, result?.expected)
			applyRevisionBumps(base, next)
			return this.#publishLocked(next)
		})
	}

	/** 出网前持久化 intent；未知 origin 与邀请码一律拒绝。先查已完成回执，已确认过就幂等返回不再出网。 */
	async prepareOperation(operation) {
		const buried = operationFrom(operation)
		return this.update(() => this.load(), current => {
			const receipt = current.receipts.find(item => item.operationId === buried.operationId)
			if (receipt) {
				if (receipt.requestHash !== buried.requestHash) throw broken('ACCESS_OPERATION_CONFLICT', 'operationId already completed with different content')
				return current
			}
			if (!knownOrigin(current, buried.opOrigin)) throw new RelayAccessError('ACCESS_ORIGIN_UNKNOWN', 'pending operation targets an unknown origin')
			const existing = current.pendingOps.find(item => item.operationId === buried.operationId)
			if (existing) {
				if (existing.requestHash !== buried.requestHash) throw broken('ACCESS_OPERATION_CONFLICT', 'operationId reused with different content')
				return current
			}
			const prepared = defined({
				...buried,
				expectedRevision: operation?.expectedRevision ?? current.devices[buried.subject.pairId]?.revision ?? 0,
				// 默认从当前状态推导「准备时看到的代际」；推导不到落 0 而非 undefined，否则提交端会跳过 CAS。
				expectedAccountEpoch: buried.expectedAccountEpoch ?? current.accounts[buried.opOrigin]?.accountEpoch ?? 0,
				expectedDesktopEpoch: buried.expectedDesktopEpoch ?? current.accounts[buried.opOrigin]?.desktopEpoch ?? 0,
				expectedRouteEpoch: ROUTE_KINDS.has(buried.kind) ? buried.expectedEpoch
					: buried.expectedRouteEpoch ?? current.devices[buried.subject.pairId]?.route?.routeEpoch ?? 0,
			})
			operationRule(prepared)
			return { state: { ...current, pendingOps: [...current.pendingOps, prepared] } }
		})
	}

	/** 服务确认后绑定：核对主体/代际/请求哈希/决定，按 prepare 时 revision 做 CAS 并写幂等回执。 */
	async commitOperation(operationId, binding = {}) {
		const requestHash = binding.requestHash ?? binding.hash
		return this.update(() => this.load(), current => {
			const operation = current.pendingOps.find(item => item.operationId === operationId)
			if (!operation) {
				const receipt = current.receipts.find(item => item.operationId === operationId)
				if (!receipt) throw new RelayAccessError('ACCESS_OPERATION_UNKNOWN', 'pending operation not found', { operationId })
				assertSameAs(receipt, { ...binding, requestHash }, 'replay')
				return current
			}
			// 回包须复述准备时的哈希、三代际与决定，否则无法证明「这就是那次出网的结果」。
			assertSameAs(operation, { ...binding, requestHash }, 'commitOperation')
			assertSameEpochs(operation, binding)
			if (ROTATE_KINDS.has(operation.kind) && !binding.account) throw broken('ACCESS_ARGUMENT_INVALID', 'rotation requires the account binding')
			// 路由提交必须复述请求的 expectedEpoch，且须同时等于 prepare 记下的请求值与路由代际：另一次请求的
			// epoch 不得借同一条待办落库。记录若来自旧写入方（两者分叉），同样按冲突拒绝而不是照单全收。
			if (ROUTE_KINDS.has(operation.kind) && (binding.expectedEpoch !== operation.expectedEpoch
				|| operation.expectedRouteEpoch !== operation.expectedEpoch)) throw broken('ACCESS_EPOCH_CONFLICT', 'route expectedEpoch does not match the prepared operation')
			const next = structuredClone(current)
			const receipt = { operationId, requestHash: operation.requestHash, committedAt: Date.now(), account: null, route: null,
				routeDecision: operation.routeDecision ?? null }
			if (binding.account) bindAccount(next, operation, binding.account, receipt)
			if (binding.route) bindRoute(next, operation, binding, receipt)
			next.pendingOps = next.pendingOps.filter(item => item.operationId !== operationId)
			next.receipts = [receipt, ...next.receipts].slice(0, RECEIPTS_LIMIT)
			const expected = operation.expectedRevision > 0 ? { devices: { [operation.subject.pairId]: operation.expectedRevision } } : undefined
			return { state: next, expected }
		})
	}

	/** 显式恢复入口（唯一可整体替换状态与水位的位置）；须由 Host 明确调用。 */
	async resetAccess(state, { reason } = {}) {
		if (typeof reason !== 'string' || reason.trim().length === 0) throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'resetAccess requires a reason')
		return this.#locked(async () => this.#publishLocked(validateAccessState(state), { reset: true }))
	}
}

const knownOrigin = (state, origin) => state.policy.targetOrigin === origin || Object.hasOwn(state.accounts, origin)

/** 账户绑定：核对 origin/owner 主体与预期代际，旧 epoch 已变即拒绝（晚到操作不得覆盖新授权）。 */
function bindAccount(state, operation, account, receipt) {
	if (canonicalOrigin(account.origin) !== operation.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'account origin does not match the operation')
	if (operation.subject.ownerId !== undefined && operation.subject.ownerId !== account.ownerId) throw broken('ACCESS_SUBJECT_MISMATCH', 'account owner does not match the operation subject')
	const previous = state.accounts[operation.opOrigin]
	// 轮换必须双 CAS：只比 account 代会把「同 account 代、desktop 已换代」的旧回包确认回来；无旧账户就没有可 CAS 的基线。
	if (ROTATE_KINDS.has(operation.kind)) {
		if (!previous) throw broken('ACCESS_EPOCH_CONFLICT', 'rotation requires an existing account')
		if (previous.accountEpoch !== operation.expectedAccountEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'account epoch changed since preparation')
		if (previous.desktopEpoch !== operation.expectedDesktopEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'desktop epoch changed since preparation')
		const field = operation.kind === 'rotate-desktop' ? 'desktopEpoch' : 'accountEpoch'
		if (account[field] <= previous[field]) throw broken('ACCESS_EPOCH_CONFLICT', `rotation did not advance the ${field}`)
	} else if (previous && previous.accountEpoch !== operation.expectedEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'account epoch changed since preparation')
	state.accounts[operation.opOrigin] = {
		ownerId: account.ownerId, relayDesktopId: account.relayDesktopId, accountEpoch: account.accountEpoch,
		accountToken: account.accountToken ?? operation.candidates.accountToken,
		desktopToken: account.desktopToken ?? operation.candidates.desktopToken,
		desktopEpoch: account.desktopEpoch, verificationState: account.verificationState ?? 'verified',
	}
	receipt.account = { origin: operation.opOrigin, ownerId: account.ownerId, relayDesktopId: account.relayDesktopId }
}

/** 路由绑定：核对 pairId/phoneKey 主体与 operation 的 routeId，只允许绑回原 origin。 */
function bindRoute(state, operation, binding, receipt) {
	const route = binding.route
	const device = state.devices[binding.device]
	if (!device) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'route binding requires a known device')
	if (operation.subject.pairId !== undefined && operation.subject.pairId !== binding.device) throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'route device does not match the operation subject')
	if (operation.subject.phoneKey !== undefined && operation.subject.phoneKey !== device.phoneKey) throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'phoneKey does not match the operation subject')
	if (canonicalOrigin(route.origin) !== operation.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the operation')
	// 路由必须仍属于准备时核对过的 origin/owner：A 的 route/preparedSecrets 不能被 B 接管。
	const owner = state.accounts[operation.opOrigin]
	if (operation.subject.ownerId !== undefined && owner && owner.ownerId !== operation.subject.ownerId) throw broken('ACCESS_SUBJECT_MISMATCH', 'account owner changed since preparation')
	if (owner && owner.accountEpoch !== operation.expectedAccountEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'account epoch changed since preparation')
	// 路由代际同样要 CAS：准备后 routeEpoch 已被推进（晚到回包/并发换 token）就不得再写结果。
	const previousEpoch = device.route?.routeEpoch ?? 0
	if (operation.expectedRouteEpoch !== previousEpoch) throw broken('ACCESS_EPOCH_CONFLICT', 'route epoch changed since preparation')
	if (route.routeEpoch !== previousEpoch + 1) throw broken('ACCESS_EPOCH_CONFLICT', 'route result does not advance the route epoch')
	if (operation.routeId !== undefined && operation.routeId !== route.routeId) throw broken('ACCESS_OPERATION_CONFLICT', 'route binding id does not match the operation')
	const resume = route.resume ?? operation.candidates.resume
	state.devices[binding.device] = {
		...device,
		route: {
			origin: route.origin, routeId: route.routeId, routeEpoch: route.routeEpoch,
			phoneToken: route.phoneToken ?? operation.candidates.phoneToken,
			...(resume ? { resume } : {}), phase: route.phase ?? 'ready',
		},
		...(operation.routeDecision ? { routeDecision: operation.routeDecision } : {}),
		...(route.selected !== undefined ? { selectedRoute: route.selected } : {}),
	}
	receipt.route = { device: binding.device, origin: operation.opOrigin, routeId: route.routeId }
}
