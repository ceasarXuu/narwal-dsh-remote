// 中继访问材料（access-v1.json）与发布水位（access-watermark-v1.json），见 §3.1：
// durable 候选 → durable 水位 → rename → fsync 目录，摘要吻合才发布；重启只前滚精确匹配的候选。
//
// D2-B：磁盘状态升级为 P0 路由实体形状（`accountsByOrigin` / `accessRoutes`）。D1 旧形
// （`accounts` + 设备内嵌 `route`）只允许在 profile 锁内一次性迁移；迁移前任何 verify/写入
// 都报 `ACCESS_MIGRATION_REQUIRED`，不会让 v3 逻辑读到半旧状态。
//
// 单写入者：所有写路径都持同一把 state.lock，并接收一个锁内事务句柄；`writeLocked()` /
// `migrateLocked()` / `verifyAdopting()` 只能由本 store 在持锁时签发的句柄调用。
import { randomBytes } from 'node:crypto'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
	anchorProfile, assertPrivateDirectory, readPrivateFile, readdirNames, sha256Hex, syncDirectory,
	withStateLock, writeFileDurableSync,
} from './relay-pairing-store.js'

export * from './relay-access-schema.js'
import {
	ACCESS_DIR, ACCESS_FILE, CANDIDATE, RelayAccessError, WATERMARK_FILE, applyRevisionBumps, assertExpected,
	bindingsFrom, convertLegacyAccessState, emptyAccessState, emptyWatermark, isAuthority, isLegacyAccessShape,
	newAuthorityId, validateAccessState, validateWatermark,
} from './relay-access-schema.js'
import { commitOperation as commitState, prepareOperation as prepareState } from './relay-access-operations.js'

export class RelayAccessStore {
	#activeLease
	constructor(profileDir, options = {}) {
		this.profile = anchorProfile(profileDir)
		this.dir = join(this.profile, ACCESS_DIR)
		this.file = join(this.dir, ACCESS_FILE)
		this.watermarkFile = join(this.dir, WATERMARK_FILE)
		this.lockPath = join(this.dir, 'state.lock')
		this.hooks = options.hooks ?? {}
		this.waitMs = options.waitMs ?? 2_000
		this.#activeLease = null
		this.guard = null
	}
	#read(file) {
		try { return readPrivateFile(file) } catch (error) {
			if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
			throw new RelayAccessError('ACCESS_UNSAFE', `access state file is not safe: ${error.message}`, { cause: error })
		}
	}
	#decode(raw, watermark = false) {
		let state
		try { state = JSON.parse(raw.toString('utf8')) } catch {
			throw new RelayAccessError(watermark ? 'ACCESS_RESET_REQUIRED' : 'ACCESS_INVALID', 'access state is not valid JSON')
		}
		return watermark ? validateWatermark(state) : validateAccessState(state)
	}
	#parse(raw, watermark = false) {
		if (watermark) return this.#decode(raw, true)
		let state
		try { state = JSON.parse(raw.toString('utf8')) } catch {
			throw new RelayAccessError('ACCESS_INVALID', 'access state is not valid JSON')
		}
		if (isLegacyAccessShape(state)) throw new RelayAccessError('ACCESS_MIGRATION_REQUIRED', 'access state uses the D1 storage shape')
		return validateAccessState(state)
	}

	/** 读取并校验 access；不存在返回 null，损坏/越权/待迁移抛错（调用方不得静默覆盖）。 */
	load() {
		const raw = this.#read(this.file)
		return raw === null ? null : this.#parse(raw)
	}

	loadWatermark() {
		const raw = this.#read(this.watermarkFile)
		return raw === null ? emptyWatermark() : this.#parse(raw, true)
	}

	/** 磁盘上是否仍是 D1 旧形（迁移入口据此决定是否先迁移）。 */
	needsMigration() {
		const raw = this.#read(this.file)
		if (raw === null) return false
		try { return isLegacyAccessShape(JSON.parse(raw.toString('utf8'))) } catch { return false }
	}

	#candidatePath(transactionId) { return transactionId ? join(this.dir, `${ACCESS_FILE}.${transactionId}.candidate`) : null }

	#checkBindings(watermark, state) {
		for (const [pairId, device] of Object.entries(state.devices)) {
			const entry = watermark.bindings[pairId]
			if (!entry || entry.authorityId !== device.authorityId || entry.phoneKey !== (device.phoneKey ?? null)) throw new RelayAccessError('ACCESS_RESET_REQUIRED', `access binding for ${pairId} does not match its watermark`)
			if (device.revision > entry.maxRevision) throw new RelayAccessError('ACCESS_RESET_REQUIRED', `revision for ${pairId} is ahead of its watermark`)
		}
	}

	/** 每次加锁签发一个租约句柄；锁释放时租约失效，旧句柄不能再用。 */
	#assertTransaction(tx) {
		// 严格比较对象引用：句柄上的可变字段不可信。
		if (!tx || tx !== this.#activeLease) {
			throw new RelayAccessError('ACCESS_LOCK_REQUIRED', 'access write requires the active lock lease')
		}
	}

	/** 与配对迁移共用的锁内租约：整个回调期间持有 state.lock。 */
	async withLockedLease(operation) {
		if (typeof operation !== 'function') throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'withLockedLease requires a function')
		return this.#locked(operation)
	}

	/**
	 * 在同一把锁内解析水位指向的有效字节：正式文件优先；摘要不符时只接受与水位
	 * 精确匹配的候选（publish 后、rename 前的崩溃窗口），需要时前滚。
	 */
	#resolveBytes(watermark, { adopt = false, allowMissing = false } = {}) {
		const reset = (message, missing = false) => new RelayAccessError('ACCESS_RESET_REQUIRED', message, { missing })
		const hasDigest = watermark.accessSha256 !== null && watermark.transactionId !== null
		const formal = this.#read(this.file)
		if (formal !== null && hasDigest && sha256Hex(formal) === watermark.accessSha256) return formal
		if (hasDigest) {
			const candidate = this.#candidatePath(watermark.transactionId)
			if (candidate !== null && existsSync(candidate)) {
				const staged = readPrivateFile(candidate)
				if (sha256Hex(staged) !== watermark.accessSha256) throw reset('staged candidate does not match its watermark')
				if (adopt) {
					renameSync(candidate, this.file)
					syncDirectory(this.dir)
				}
				return staged
			}
		}
		if (formal === null) {
			if (!hasDigest || allowMissing) return null
			throw reset('access state does not match its watermark', true)
		}
		// 正式文件仍在但摘要不符：先解析现状，让损坏 JSON 报 ACCESS_INVALID / 旧形报迁移。
		this.#parse(formal)
		throw reset('access state does not match its watermark')
	}

	/** access 必须与水位属于同一次发布；前滚（读校验 + rename）只能在 state.lock 内做。 */
	#verify(watermark, { adopt = false, allowLegacy = false } = {}) {
		const bytes = this.#resolveBytes(watermark, { adopt })
		if (bytes === null) return null
		let state
		if (allowLegacy && isLegacyAccessShape(JSON.parse(bytes.toString('utf8')))) state = convertLegacyAccessState(JSON.parse(bytes.toString('utf8')))
		else state = this.#parse(bytes)
		this.#checkBindings(watermark, state)
		return state
	}

	/** 只读视图（null = 从未发布）；不 adopt，且不匹配时抛 ACCESS_RESET_REQUIRED。 */
	verify() { return this.#verify(this.loadWatermark(), { adopt: false }) }
	/** 锁内逻辑视图：不 adopt；待迁移时抛 ACCESS_MIGRATION_REQUIRED。 */
	verifyLocked() { return this.#verify(this.loadWatermark(), { adopt: false }) }
	/** 显式前滚崩溃窗口：只有持锁事务句柄允许把精确匹配的候选 rename 成正式文件。 */
	verifyAdopting(tx) {
		this.#assertTransaction(tx)
		return this.#verify(this.loadWatermark(), { adopt: true })
	}
	/** 配对迁移专用：须持有同一把 state.lock 的事务句柄。 */
	writeLocked(tx, state) {
		this.#assertTransaction(tx)
		return this.#publishLocked(state)
	}
	/** 锁内前滚崩溃窗口（水位已 durable、rename 未完成）：显式恢复入口，会真的落盘。 */
	async repair() { return this.#locked(tx => this.verifyAdopting(tx)) }

	/**
	 * 一次性把 D1 旧形迁到 P0 路由实体形状。
	 *
	 * 先在锁内解析水位指向的正式文件或精确候选（必要时前滚），只有有效状态仍是 D1
	 * 才转换；已迁移时只做只读核验，不重复写盘。
	 */
	async migrate() { return this.#locked(tx => this.#migrateLocked(tx)) }

	/** 调用方已持有共享 state.lock 时的迁移入口（配对迁移事务内使用）。 */
	migrateLocked(tx) {
		this.#assertTransaction(tx)
		return this.#migrateLocked(tx)
	}

	#migrateLocked(tx) {
		this.#assertTransaction(tx)
		const watermark = this.loadWatermark()
		const bytes = this.#resolveBytes(watermark, { adopt: true, allowMissing: true })
		if (bytes === null) return null
		let parsed
		try { parsed = JSON.parse(bytes.toString('utf8')) } catch {
			throw new RelayAccessError('ACCESS_INVALID', 'access state is not valid JSON')
		}
		const legacy = isLegacyAccessShape(parsed)
		const state = legacy ? convertLegacyAccessState(parsed) : validateAccessState(parsed)
		this.#checkBindings(watermark, state)
		return legacy ? this.#publishLocked(state, { fromLegacy: true }) : state
	}

	/** 发布事务：durable 候选 → durable 水位 → rename → fsync 目录。 */
	#publishLocked(state, { reset = false, fromLegacy = false } = {}) {
		const previous = this.loadWatermark()
		const next = structuredClone(state)
		for (const [pairId, device] of Object.entries(next.devices)) {
			if (!isAuthority(device.authorityId ?? '')) device.authorityId = (reset ? undefined : previous.bindings[pairId]?.authorityId) ?? newAuthorityId()
		}
		validateAccessState(next)
		if (!reset) {
			if (!fromLegacy) this.#verify(previous, { adopt: true })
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
		const lease = Object.freeze({ store: this })
		return withStateLock(this.lockPath, async () => {
			this.#activeLease = lease
			try {
				return await operation(lease)
			} finally {
				// 在底层释放文件锁之前失效：旧句柄不能跨锁使用。
				this.#activeLease = null
			}
		}, { waitMs: this.waitMs })
	}

	/** 锁内基线：待迁移时先在同一把锁里完成迁移，绝不把旧形交给后续写入。 */
	async #baseline(tx, readCurrent) {
		try {
			return validateAccessState(this.verifyLocked() ?? (await readCurrent()) ?? emptyAccessState())
		} catch (error) {
			if (error?.code !== 'ACCESS_MIGRATION_REQUIRED') throw error
			return (await this.#migrateLocked(tx)) ?? emptyAccessState()
		}
	}

	/**
	 * 串行读改写：`mutate` 返回 `{state, expected}`；基线已过水位校验/前滚，revision 不符即冲突。
	 * `publish:false` 表示锁内复核后决定什么都不做（不写盘、不推进水位）。
	 */
	async update(readCurrent, mutate) {
		if (typeof readCurrent !== 'function' || typeof mutate !== 'function') throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'update requires readCurrent and mutate functions')
		return this.#locked(async tx => {
			// 持锁后、任何基线前滚/发布前统一复查运行时闸门。
			if (typeof this.guard === 'function') this.guard()
			const base = await this.#baseline(tx, readCurrent)
			const result = await mutate(structuredClone(base))
			if (result?.publish === false) return base
			const next = validateAccessState(result?.state ?? result)
			assertExpected(base, result?.expected)
			applyRevisionBumps(base, next)
			// 落盘前最后一次闸门：跨过 await 后仍必须已收敛。
			if (typeof this.guard === 'function') this.guard()
			return this.#publishLocked(next)
		})
	}

	/** 出网前持久化 intent；未知 origin 与邀请码一律拒绝。先查已完成回执，已确认过就幂等返回。 */
	async prepareOperation(operation) {
		return this.update(() => this.load(), current => {
			const next = prepareState(current, operation)
			return next === current ? { state: current, publish: false } : { state: next }
		})
	}

	/** 服务确认后绑定：核对主体/代际/请求哈希/决定，按 prepare 时 revision 做 CAS 并写幂等回执。 */
	async commitOperation(operationId, binding = {}) {
		return this.update(() => this.load(), current => {
			// 时间必须在取得 state.lock 之后取：最终过期校验用锁内当前时间。
			const result = commitState(current, operationId, { ...binding, now: Date.now() })
			return result.publish === false ? { state: current, publish: false } : result
		})
	}

	/** 显式恢复入口（唯一可整体替换状态与水位的位置）；须由 Host 明确调用。 */
	async resetAccess(state, { reason } = {}) {
		if (typeof reason !== 'string' || reason.trim().length === 0) throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'resetAccess requires a reason')
		return this.#locked(async tx => {
			this.#assertTransaction(tx)
			return this.#publishLocked(validateAccessState(state), { reset: true })
		})
	}
}
