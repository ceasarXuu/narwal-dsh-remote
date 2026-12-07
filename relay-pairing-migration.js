// 配对存储 format 2 → format 3 的迁移（设计 3.2 节）。
//
// 默认不启用：只有 Host（D2）显式调用 preparePairingUpgrade/commitPairingUpgrade
// 才会发生写入；本模块不接线、不在构造时触发迁移，也不删除任何联网记录里的旧 relay
// 凭据。format 2 的读取与拨号路径保持原样。
//
// 提交点：pairings.json 被原子替换为 format 3。备份 pairings.format2.backup.json 只
// 用于恢复/比对（0600、SHA-256 校验），从不被当作在线授权来源；换代时旧备份先持久化
// 并按摘要另存，再原子切换引用，崩溃后仍可按 journal 的 sourceSha256 找回。
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import {
	anchorProfile, assertPrivateDirectory, format3FromFormat2, readPrivateFile, sha256Hex,
	validatePairingState, writeFileDurableSync,
} from './relay-pairing-store.js'
import {
	applyRevisionBumps, emptyAccessState, RelayAccessError, RelayAccessStore, validateAccessState,
} from './relay-access-store.js'

export const BACKUP_FILE = 'pairings.format2.backup.json'
const KEY = /^[0-9a-f]{64}$/
const PAIR_ID = /^[0-9a-f]{32}$/

function statePaths(profileDir) {
	const profile = anchorProfile(profileDir)
	const dir = join(profile, 'relay-v2')
	return {
		dir, pairings: join(dir, 'pairings.json'), backup: join(dir, BACKUP_FILE),
		lock: join(dir, 'state.lock'), archive: digest => join(dir, backupArchiveName(digest)),
	}
}

const backupArchiveName = digest => `pairings.format2.backup-${digest.slice(0, 12)}.json`

function canonicalRelayOrigin(url) {
	let parsed
	try { parsed = new URL(url) } catch { return null }
	const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
	const secure = parsed.protocol === 'wss:' || parsed.protocol === 'https:'
	if (!secure && !(loopback && (parsed.protocol === 'ws:' || parsed.protocol === 'http:'))) return null
	if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') return null
	return `${secure ? 'https' : 'http'}://${parsed.host}`
}

/**
 * 校验 format 2 的 relay 分支并折算 legacy 归档。
 *
 * 真实 redeem 的 `relay.phone` 只有 token/resume，没有 url；交付入口一律以父级
 * `relay.url` 为权威，phone.url 存在时才要求同源。坏 relay 分支只隔离该记录。
 */
function archiveLegacy(record, now) {
	const relay = record?.relay
	if (!relay) return { device: null, issue: null }
	const origin = typeof relay.url === 'string' ? canonicalRelayOrigin(relay.url) : null
	const hostOk = KEY.test(relay?.host?.token) && KEY.test(relay?.host?.resume) && Number.isFinite(relay.expiresAt)
	const phoneOk = KEY.test(relay?.phone?.token) && KEY.test(relay?.phone?.resume)
	const phoneOrigin = typeof relay.phone?.url === 'string' ? canonicalRelayOrigin(relay.phone.url) : origin
	if (!origin || !hostOk || (relay.phone && (!phoneOk || phoneOrigin !== origin))) {
		return { device: null, issue: { pairId: record.id, reason: 'relay-branch-invalid', archived: false } }
	}
	const legacy = { origin, hostToken: relay.host.token, hostResume: relay.host.resume, expiresAt: relay.expiresAt }
	// 未领取的 phone 材料只留 pendingPhone，等真实领取后由 phoneKey 归属核验才交付。
	if (!record.phoneKey && phoneOk) {
		legacy.pendingPhone = { origin, token: relay.phone.token, resume: relay.phone.resume, expiresAt: relay.expiresAt }
	}
	return { device: { ...legacy, allow: Boolean(record.phoneKey) && relay.expiresAt > now }, issue: null }
}

function deviceFromRecord(record, previousDevice, now) {
	const archived = archiveLegacy(record, now)
	const legacy = archived.device
	// 领取后配对记录不再带 relay.phone，已归档的 pendingPhone 可以沿用；但**只能在同一
	// 原入口内沿用**：换了 origin 的旧 pending 属于 A，不能当作 B 的候选交付。
	const pendingPhone = legacy?.pendingPhone ?? sameOriginPending(legacy, previousDevice?.legacy, now)
	// 首次迁移必须显式落盘决定与选路：合法旧路线默认 keep_legacy 并保持原入口，
	// 没有旧路线则留空（不因默认值批量授权）。已有决定一律保留，不重写目标。
	const decision = previousDevice?.routeDecision ?? (legacy ? { kind: 'keep_legacy', sourceRef: `format2:${record.id}` } : undefined)
	// 迁移不自动选中路由；旧 v2 路线是这对设备历史上唯一明确的入口，保留 legacy 指针。
	const selected = previousDevice?.selectedRoute ?? (legacy ? { kind: 'legacy', origin: legacy.origin } : undefined)
	const device = {
		...(record.phoneKey ? { phoneKey: record.phoneKey } : {}),
		allowRelay: legacy ? legacy.allow : (previousDevice?.allowRelay ?? false),
		revision: previousDevice?.revision ?? 1,
		...(legacy ? {
			legacy: {
				origin: legacy.origin, hostToken: legacy.hostToken, hostResume: legacy.hostResume,
				expiresAt: legacy.expiresAt, ...(pendingPhone ? { pendingPhone } : {}),
			},
		} : {}),
		...(previousDevice?.authorityState ? { authorityState: previousDevice.authorityState } : { authorityState: legacy ? 'paused' : 'unconfigured' }),
		...(decision ? { routeDecision: decision } : {}),
		...(selected ? { selectedRoute: selected } : { selectedRoute: 'none' }),
	}
	return { device, issue: archived.issue }
}

/**
 * 历史 pendingPhone 的跨源保护：只有与当前 legacy.origin 完全一致时才沿用。
 * 父 origin 缺失（该记录本次没有可归档的 relay 分支）同样不沿用，避免把 A 的待领
 * 材料挂到 B（或凭空挂到一条没有 origin 的设备）上。
 */
function sameOriginPending(legacy, previousLegacy, now) {
	if (!legacy || !previousLegacy?.pendingPhone) return undefined
	const pending = previousLegacy.pendingPhone
	if (pending.origin !== legacy.origin) return undefined
	if (!Number.isFinite(pending.expiresAt) || pending.expiresAt <= now) return undefined
	return pending
}

/** 由 format 2 快照与既有 access 状态对账出新 devices（保留已有 route/策略/收据）。 */
export function reconcileAccessFromFormat2(state, previous, { now = Date.now() } = {}) {
	const devices = {}
	const issues = []
	for (const record of state.records) {
		const built = deviceFromRecord(record, previous.devices[record.id], now)
		if (built.issue) issues.push(built.issue)
		devices[record.id] = built.device
	}
	const rebuilt = {
		format: 1,
		// 由 preparePairingUpgrade 写入真实摘要/阶段；对账阶段不伪造 journal。
		migration: previous.migration ?? null,
		policy: { enabled: previous.policy.enabled === true || (virginAccess(previous) && Object.values(devices).some(device => device.allowRelay === true && device.legacy !== undefined)),
			defaultAllowRelay: previous.policy.defaultAllowRelay === true },
		targetOrigin: previous.targetOrigin ?? null,
		// 新账户为空：绝不因有 legacy 而兑换邀请或复制旧余额。
		accountsByOrigin: previous.accountsByOrigin ?? {},
		accessRoutes: previous.accessRoutes ?? {},
		devices,
		pendingOps: previous.pendingOps,
		receipts: previous.receipts,
	}
	// 归档导致的候选/偏好变化必须递增持久 revision（与 update() 同一规则）。
	applyRevisionBumps(previous, rebuilt)
	return { state: rebuilt, issues }
}
/** 严格读取（format 2 分支）：无法确认的 access 绝不按空状态继续写盘；首次迁移沿用旧路线开启效果。 */
const virginAccess = state => Object.keys(state.devices ?? {}).length === 0 && Object.keys(state.accountsByOrigin ?? {}).length === 0

function readAccessForMigration(access, tx) {
	try {
		// 迁移判定只用**逻辑视图**：读不得产生落盘副作用。待前滚的候选会在真正发布时
		// （`writeLocked` → `#publishLocked`）或显式 `repair()` 里才 adopt。
		return access.verifyLocked() ?? emptyAccessState()
	} catch (error) {
		// D1 旧形必须在同一把 profile 锁内先升级，再参与配对迁移。
		if (error?.code === 'ACCESS_MIGRATION_REQUIRED') return access.migrateLocked(tx) ?? emptyAccessState()
		throw new RelayAccessError('ACCESS_UNREADABLE', `relay access state cannot be read: ${error.message}`, { cause: error })
	}
}

/** format 3 分支：只用逻辑视图；判定阶段不前滚候选，真正前滚只在发布/repair。 */
function readAccessOrNull(access) { return access.verifyLocked() }

function readPairingSnapshot(paths) {
	let raw
	try { raw = readPrivateFile(paths.pairings) } catch (error) {
		if (error?.code === 'ENOENT') throw new RelayAccessError('PAIRING_MISSING', 'pairing store does not exist')
		throw new RelayAccessError('PAIRING_UNSAFE', `pairing store is not safe: ${error.message}`, { cause: error })
	}
	let parsed
	try { parsed = JSON.parse(raw.toString('utf8')) } catch {
		throw new RelayAccessError('PAIRING_INVALID', 'pairing store is not valid JSON')
	}
	// 严格校验失败即拒绝迁移：绝不覆写无法完整理解的 core 数据。
	return { raw, validated: validatePairingState(parsed), sourceSha256: sha256Hex(raw) }
}

function backupDigest(paths) {
	try { return sha256Hex(readPrivateFile(paths.backup)) } catch (error) {
		if (error?.code === 'ENOENT') return null
		throw error
	}
}

/**
 * 按摘要命名的归档副本：已存在即视为已归档（幂等），但必须**回读校验摘要**。
 *
 * 同名归档可能是上一次写到一半的残留或别的字节；不校验就返回会让随后的「删除正式
 * 备份」把唯一可恢复副本一起抹掉。摘要不符即视为不可恢复，抛错并保留正式备份。
 */
function keepArchivedBackup(paths, digest, raw, hooks) {
	const archive = paths.archive(digest)
	try {
		writeFileDurableSync(archive, raw, { mode: 0o600, exclusive: true, hooks })
	} catch (error) {
		if (error?.code !== 'EEXIST') throw error
	}
	// 无论新写还是 EEXIST 都回读校验：坏归档不得让后续删除成为唯一副本的丢失。
	let archived
	try { archived = sha256Hex(readPrivateFile(archive)) } catch {
		throw new RelayAccessError('ACCESS_BACKUP_UNWRITABLE', 'archived pairing backup is unreadable')
	}
	if (archived !== digest) {
		throw new RelayAccessError('ACCESS_BACKUP_UNWRITABLE', 'archived pairing backup failed verification')
	}
	return archive
}

/**
 * 备份换代：先把旧备份持久化为按摘要命名的归档并回读校验，再移除固定名字并独占
 * 创建新备份。任何写点崩溃后，journal 的 sourceSha256 仍能命中「归档或正式备份」，
 * 不会因为先删固定备份而永久拒绝迁移。
 */
function rotateBackup(paths, sourceSha256, sourceRaw, hooks) {
	const existing = backupDigest(paths)
	if (existing === sourceSha256) return
	if (existing !== null) {
		const previousRaw = readPrivateFile(paths.backup)
		// 先确认归档真的落盘且摘要吻合，才允许删除正式备份；任一步失败都保留原件。
		const archive = keepArchivedBackup(paths, existing, previousRaw, hooks)
		if (sha256Hex(readPrivateFile(archive)) !== existing) {
			throw new RelayAccessError('ACCESS_BACKUP_UNWRITABLE', 'archived pairing backup changed before rotation')
		}
		if (sha256Hex(readPrivateFile(paths.backup)) !== existing) {
			throw new RelayAccessError('ACCESS_BACKUP_UNWRITABLE', 'pairing backup changed during rotation')
		}
		rmSync(paths.backup, { force: true })
	}
	writeFileDurableSync(paths.backup, sourceRaw, { mode: 0o600, exclusive: true, hooks })
	if (!backupMatches(paths, sourceSha256)) {
		throw new RelayAccessError('ACCESS_BACKUP_UNWRITABLE', 'pairing backup failed its SHA-256 verification')
	}
}

/**
 * format 3 阶段：journal 的 sourceSha256 记录的是被替换掉的 format 2 字节。只有正式
 * 备份或按摘要命名的归档能证明它属于同一事务；两者都缺失/摘要不符即拒绝，不做猜测。
 */
function assertJournalOwnsBackup(paths, migration) {
	if (backupMatches(paths, migration.sourceSha256) || archivedMatches(paths, migration.sourceSha256)) return
	throw new RelayAccessError('ACCESS_MIGRATION_MISMATCH', 'access journal does not belong to a kept pairing backup')
}

/** journal 指向的 format 2 字节：正式备份优先，其次按摘要命名的归档；都缺失即拒绝。 */
function journalSourceBytes(paths, migration) {
	const wanted = migration.sourceSha256
	for (const file of [paths.backup, paths.archive(wanted)]) {
		try {
			const raw = readPrivateFile(file)
			if (sha256Hex(raw) === wanted) return raw
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error
		}
	}
	return null
}

/**
 * format 3 + prepared 的同一事务核对：当前 core 的身份与记录必须与 journal 指向的
 * 源快照投影完全一致，且 access 设备索引与 core 记录一一对应（同一 pairId/phoneKey）。
 * 只凭「旧备份存在」不足以证明当前 core 属于这次迁移——core 可能来自别的写入。
 */
function assertCoreMatchesJournal(paths, currentCore, access) {
	const raw = journalSourceBytes(paths, access.migration)
	if (raw === null) throw new RelayAccessError('ACCESS_MIGRATION_MISMATCH', 'access journal has no recoverable source backup')
	let source
	try { source = validatePairingState(JSON.parse(raw.toString('utf8'))) } catch {
		throw new RelayAccessError('ACCESS_MIGRATION_MISMATCH', 'access journal source backup is not a valid pairing store')
	}
	const expected = format3FromFormat2(source.state)
	const sameRecords = (a, b) => JSON.stringify(a.records) === JSON.stringify(b.records) &&
		a.identity.privateKey === b.identity.privateKey && a.identity.publicKey === b.identity.publicKey
	if (!sameRecords(currentCore, expected)) {
		throw new RelayAccessError('ACCESS_MIGRATION_MISMATCH', 'pairing core does not belong to the access journal transaction')
	}
	const indexed = new Set(Object.keys(access.devices))
	for (const record of currentCore.records) {
		if (!indexed.has(record.id)) throw new RelayAccessError('ACCESS_MIGRATION_MISMATCH', `access journal lacks the migrated device ${record.id}`)
		const device = access.devices[record.id]
		if ((device.phoneKey ?? null) !== (record.phoneKey ?? null)) {
			throw new RelayAccessError('ACCESS_MIGRATION_MISMATCH', `access journal device binding differs for ${record.id}`)
		}
	}
	for (const pairId of indexed) {
		if (!currentCore.records.some(record => record.id === pairId)) {
			throw new RelayAccessError('ACCESS_MIGRATION_MISMATCH', `access journal has a device absent from the pairing core: ${pairId}`)
		}
	}
}

function backupMatches(paths, sourceSha256) {
	return backupDigest(paths) === sourceSha256
}

/** 按摘要命名的归档是否仍在（换代中途崩溃后用来证明旧 journal 仍可恢复）。 */
function archivedMatches(paths, digest) {
	if (digest === null) return false
	try { return sha256Hex(readPrivateFile(paths.archive(digest))) === digest } catch (error) {
		if (error?.code === 'ENOENT') return false
		throw error
	}
}

/**
 * 准备阶段：备份旧文件（独占、fsync、SHA-256 校验）+ 落盘 access journal
 * `phase=prepared`。此函数不修改 pairings.json，因此旧运行时仍可回退。
 */
export async function preparePairingUpgrade(profileDir, { accessStore, hooks = {}, waitMs = 2_000, now = Date.now() } = {}) {
	const paths = statePaths(profileDir)
	assertPrivateDirectory(paths.dir)
	const access = accessStore ?? new RelayAccessStore(profileDir, { hooks, waitMs })
	return access.withLockedLease(async accessTx => {
		const snapshot = readPairingSnapshot(paths)
		if (snapshot.validated.format === 3) {
			let current
			try { current = readAccessOrNull(access) } catch {
				return { phase: 'none', sourceSha256: snapshot.sourceSha256, format: 3, reentrant: true, issues: [] }
			}
			// 全新 format 3（没发生迁移）无事可做；有 journal 时必须属于同一事务。
			if (!current?.migration) return { phase: 'none', sourceSha256: snapshot.sourceSha256, format: 3, reentrant: true, issues: [] }
			if (current.migration.phase === 'committed') {
				return { phase: 'committed', sourceSha256: current.migration.sourceSha256, format: 3, reentrant: true, issues: [] }
			}
			assertJournalOwnsBackup(paths, current.migration)
			// 与 commit 同一门禁：当前 core 必须属于这份 journal 的同一事务。
			assertCoreMatchesJournal(paths, snapshot.validated.state, current)
			access.writeLocked(accessTx, { ...current, migration: { ...current.migration, phase: 'committed' } })
			return { phase: 'committed', sourceSha256: current.migration.sourceSha256, format: 3, reentrant: true, issues: [] }
		}
		const sourceSha256 = snapshot.sourceSha256
		const previous = readAccessForMigration(access, accessTx)
		const journalSource = previous.migration?.sourceSha256 ?? null
		const reentrant = backupMatches(paths, sourceSha256)
		if (!reentrant) {
			// 源在上次准备后变化，或上次换代中途崩溃：旧快照须仍能以「正式备份或归档」
			// 形式找回，否则拒绝（坏备份绝不接管正式名字）。
			const recoverable = journalSource === null || journalSource === backupDigest(paths) || archivedMatches(paths, journalSource)
			if (!recoverable) {
				throw new RelayAccessError('ACCESS_BACKUP_MISMATCH', 'prepared journal is not recoverable from any kept backup')
			}
			rotateBackup(paths, sourceSha256, snapshot.raw, hooks)
		}
		if (!backupMatches(paths, sourceSha256)) {
			throw new RelayAccessError('ACCESS_BACKUP_UNWRITABLE', 'pairing backup failed its SHA-256 verification')
		}
		const reconciled = reconcileAccessFromFormat2(snapshot.validated.state, previous, { now })
		const journal = {
			...reconciled.state,
			migration: { sourceFormat: 2, sourceSha256, transactionId: randomBytes(16).toString('hex'), phase: 'prepared' },
		}
		for (const pairId of Object.keys(journal.devices)) {
			if (!PAIR_ID.test(pairId)) throw new RelayAccessError('ACCESS_DEVICE_INVALID', 'device index is not a pair id')
		}
		access.writeLocked(accessTx, validateAccessState(journal))
		return { phase: 'prepared', sourceSha256, format: 2, reentrant, issues: reconciled.issues.map(issue => ({ ...issue, sourceSha256 })) }
	})
}

/**
 * 提交阶段：原子替换 pairings.json 为 format 3（迁移提交点），随后补写
 * `phase=committed`。重入安全；format 3 + prepared 只补标记，不重写数据。
 */
export async function commitPairingUpgrade(profileDir, { accessStore, hooks = {}, waitMs = 2_000 } = {}) {
	const paths = statePaths(profileDir)
	assertPrivateDirectory(paths.dir)
	const access = accessStore ?? new RelayAccessStore(profileDir, { hooks, waitMs })
	return access.withLockedLease(async accessTx => {
		const snapshot = readPairingSnapshot(paths)
		if (snapshot.validated.format === 3) {
			let current
			try { current = readAccessOrNull(access) } catch { return { phase: 'none', sourceSha256: snapshot.sourceSha256, reentrant: true } }
			if (!current?.migration) return { phase: 'none', sourceSha256: snapshot.sourceSha256, reentrant: true }
			if (current.migration.phase === 'committed') return { phase: 'committed', sourceSha256: current.migration.sourceSha256, reentrant: true }
			assertJournalOwnsBackup(paths, current.migration)
			// 同一事务的另一半：当前 format 3 core 必须正好是 journal 指向的那份 format 2
			// 的投影（身份+记录逐字一致），否则说明 core 已被别的写入替换，不得补标记。
			assertCoreMatchesJournal(paths, snapshot.validated.state, current)
			access.writeLocked(accessTx, { ...current, migration: { ...current.migration, phase: 'committed' } })
			return { phase: 'committed', sourceSha256: current.migration.sourceSha256, reentrant: true }
		}
		const current = readAccessForMigration(access, accessTx)
		if (current.migration?.phase !== 'prepared' || current.migration.sourceSha256 !== snapshot.sourceSha256) {
			throw new RelayAccessError('ACCESS_MIGRATION_NOT_PREPARED', 'commit requires a prepared journal for this snapshot')
		}
		// 提交前再次确认备份可用：坏备份绝不覆写 core。
		if (!backupMatches(paths, snapshot.sourceSha256)) {
			throw new RelayAccessError('ACCESS_BACKUP_MISMATCH', 'pairing backup is missing or does not match')
		}
		const next = validatePairingState(format3FromFormat2(snapshot.validated.state))
		if (next.format !== 3) throw new RelayAccessError('PAIRING_INVALID', 'format 3 projection failed validation')
		writeFileDurableSync(paths.pairings, JSON.stringify(next.state), { mode: 0o600, hooks })
		access.writeLocked(accessTx, validateAccessState({ ...current, migration: { ...current.migration, phase: 'committed' } }))
		return { phase: 'committed', sourceSha256: snapshot.sourceSha256, reentrant: false, backup: paths.backup }
	})
}

/**
 * 只读打开桌面中继状态（D2/impl 接线路径，D1 只提供）。
 *
 * - 配对文件始终可读：format 3 且 access 缺失/损坏/水位不符时仍返回配对记录，
 *   直连不受影响，relay 暂停且**不**从备份自动复权；
 * - format 2 仍是旧行为（legacy 拨号继续用 record.relay），不因本模块改变。
 */
export function readDesktopRelayState(pairings, accessStore) {
	const format = pairings?.writeFormat ?? 2
	if (format !== 3) return { format, access: null, relay: 'legacy' }
	let access
	try { access = accessStore.verify() } catch (error) {
		// 水位还记着一次已发布 access，但文件不在：按缺失处理（仍只直连，不复权）。
		const reason = error?.missing ? 'access-missing'
			: error?.code === 'ACCESS_RESET_REQUIRED' ? 'access-watermark-mismatch' : 'access-corrupt'
		return { format, access: null, relay: 'paused', reason }
	}
	if (!access) return { format, access: null, relay: 'paused', reason: 'access-missing' }
	return { format, access, relay: 'ready' }
}

/** access 是否已经收敛到可以消费旧材料的阶段。
 *
 * `migration === null` 是全新 format 3（没有待恢复的旧快照）；`committed` 是迁移已提交。
 * `prepared`/缺失 journal 都属于「下次启动还要用原始字节复核」的中间态，此时任何消费都会
 * 破坏恢复路径，因此一律不交付、不写盘。
 */
export function isConverged(access) {
	if (!access) return false
	const migration = access.migration
	if (migration == null) return true
	return migration.phase === 'committed'
}

/**
 * 迁移前尚未扫码的旧 phone 资料：必须等 access 已持久绑定同一 phoneKey（D2 同步）
 * 且材料未过期才可交付；交付入口以 legacy.origin（父级 relay.url）为权威。
 */
export function readLegacyPendingPhone(access, pairingRecord, now = Date.now()) {
	const device = access?.devices?.[pairingRecord?.id]
	const pending = device?.legacy?.pendingPhone
	if (!pending || !KEY.test(pairingRecord?.phoneKey ?? '')) return null
	// 归属必须已持久绑定：本地索引缺失或不同一律不交付（绝不凭 pending 自身发放）。
	if (device.phoneKey !== pairingRecord.phoneKey) return null
	// 交付 origin 必须与当前 legacy 父 origin 一致：pending 自身的 origin 不能作为权威，
	// 否则跨源沿用来的旧待领会把 A 的材料交付到 B。
	if (!device.legacy?.origin || pending.origin !== device.legacy.origin) return null
	if (!Number.isFinite(pending.expiresAt) || pending.expiresAt <= now) return null
	return { url: pending.origin.replace(/^https:/, 'wss:'), token: pending.token, resume: pending.resume }
}

/**
 * 领取后把 phoneKey 持久绑定到 access，并**一次性**取出迁移保留的旧 phone 材料（D2-A）。
 *
 * - 绑定与消费在同一次发布事务里：`paired` 交付之前材料已经落盘删除，因此最多交付一次；
 *   进程在交付前崩溃时，配对码已被消费，材料不会再发给别的手机（宁可不交付也不重复发）。
 * - 已有 `phoneKey` 且与本次领取不同：返回 null，绝不覆盖别人的绑定。
 * - access 缺失/损坏/不可写：返回 null，直连配对照常完成。
 * - **迁移未收敛（prepared 未提交）时一律不消费**：此阶段配对快照仍待下次启动用原始
 *   字节复核，降级领取若把材料从磁盘删掉就再也找不回来。
 * - 过期时间在锁内用新的 `Date.now()` 复核：请求时有效、拿锁时已过期即不交付。
 *
 * 返回交付体 `{url,token,resume}` 或 null。
 */
export async function bindAndTakeLegacyPendingPhone(access, record, { now = Date.now } = {}) {
	const pairId = record?.id
	if (!access || !PAIR_ID.test(pairId ?? '') || !KEY.test(record?.phoneKey ?? '')) return null
	// 允许传入时间源（测试/长事务），默认每次取当前时间。
	const readClock = typeof now === 'function' ? now : () => now
	let readable
	try { readable = access.verify() } catch { return null }
	/*
	 * 预检只看「有没有可能交付」，**不**在这里判收敛：收敛/绑定/过期必须在锁内对着
	 * 磁盘实况重新判定（见下方 `update`），否则一次锁外读取就成了发放依据。
	 */
	const device = readable?.devices?.[pairId]
	// 未归档 legacy（新配对/直连配对）：根本没有可交付材料，连锁都不必进。
	if (!device?.legacy?.pendingPhone) return null
	let delivery = null
	await access.update(() => access.load(), base => {
		// 交付只在锁内决定一次：预检的读取只用来判断「有没有可能」，绝不作为发放依据。
		delivery = null
		// 锁内重新取值：水位前滚后的状态才是这次发布的真实基线。
		// 以下每条拒绝都返回 publish:false：不发布 → 不写盘 → **不推进 commitSeq 水位**。
		// 否则一次被拒的领取会凭空推进发布代际，让离线恢复证据与在线状态脱节。
		if (!isConverged(base)) return { publish: false }
		const current = base.devices?.[pairId]
		// 全有或全无：绑定、消费、开启中继要么一起落盘，要么一个字段都不改。
		if (!current || current.phoneKey !== undefined) return { publish: false }
		const nextDevice = { ...current, phoneKey: record.phoneKey }
		// 锁内取一次时钟：事务内只允许一个「现在」，过期与否由它定音。
		const taken = readLegacyPendingPhone({ ...base, devices: { ...base.devices, [pairId]: nextDevice } }, record, readClock())
		if (!taken) return { publish: false }
		delivery = taken
		const { pendingPhone: _consumed, ...legacy } = current.legacy
		nextDevice.legacy = legacy
		// 首次交付即恢复这条旧路线已开启的中继效果；新配对默认关闭。
		nextDevice.allowRelay = true
		return { state: { ...base, devices: { ...base.devices, [pairId]: nextDevice } }, expected: { devices: { [pairId]: current.revision } } }
	})
	return delivery
}

/** 生成一次性 operationId（16B hex），供 prepareOperation/commitOperation 使用。 */
export function newOperationId() {
	return randomBytes(16).toString('hex')
}
