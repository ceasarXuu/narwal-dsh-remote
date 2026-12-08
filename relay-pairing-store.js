import { createHash, randomBytes } from 'node:crypto'
import {
	closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
	readFileSync, realpathSync, renameSync, rmSync, writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// 锁、锁错误与「超时/可接管」判定拆到 relay-lock.js；按其原导出名原样再导出。
export { FileLockTimeoutError, acquireFileLockSync, stateLockHeldByThisProcess, withStateLock } from './relay-lock.js'
import { acquireFileLockSync } from './relay-lock.js'

export class StaleWriterError extends Error {
	constructor(message) {
		super(message)
		this.name = 'StaleWriterError'
		this.code = 'PAIRING_WRITER_STALE'
	}
}

/**
 * 迁移未收敛（format 2 待迁移、journal=prepared、access 不可读）时配对快照被冻结。
 *
 * 下一次启动要用「备份/journal 指向的原始字节」做精确快照校验；此刻任何 create/relabel/
 * revoke/claim 都会改写这份快照，让迁移永久拒绝恢复。因此只能读，不能写。
 */
export class PairingFrozenError extends Error {
	constructor(reason, message) {
		super(message ?? `pairing store is frozen until the relay upgrade converges: ${reason}`)
		this.name = 'PairingFrozenError'
		this.code = 'PAIRING_FROZEN'
		this.reason = reason
	}
}

// 本进程锁持有者（path → 'sync' | 'async'）：同步写盘遇到本进程的异步迁移锁立即
// 报错（迁移期间由调用方闸门保证不写配对），异步调用之间照常排队。
export const PAIR_ID = /^[0-9a-f]{32}$/
const KEY = /^[0-9a-f]{64}$/
const QR_TTL_MS = 10 * 60_000
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const O_DIRECTORY = constants.O_DIRECTORY ?? 0
// open 可能被指向 FIFO/设备等会阻塞读的对象：一律非阻塞打开，再按 fd 类型拒绝。
const O_NONBLOCK = constants.O_NONBLOCK ?? 0
const UID = typeof process.getuid === 'function' ? process.getuid() : undefined

// format 3 只允许身份 + 设备记录白名单字段。
const FORMAT3_IDENTITY_FIELDS = Object.freeze(['privateKey', 'publicKey'])
export const PAIRING_FORMAT3_RECORD_FIELDS = Object.freeze(['id', 'label', 'createdAt', 'expiresAt', 'secret', 'phoneKey'])

const LOCK_INITIAL_BACKOFF_MS = 25
const LOCK_MAX_BACKOFF_MS = 200

function isPlainObject(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function sha256Hex(bytes) {
	return createHash('sha256').update(bytes).digest('hex')
}

/** 锚定真实 profile 目录：软链接 profile 一律以它指向的真实目录为唯一写域根。 */
export function anchorProfile(profileDir) {
	try {
		return realpathSync(profileDir)
	} catch (error) {
		if (error?.code === 'ENOENT') return resolve(profileDir)
		throw error
	}
}

/** 只保留白名单字段，保证 format 3 配对文件不夹带中继凭据。 */
export function pickPairingRecordFields(record, fields = PAIRING_FORMAT3_RECORD_FIELDS) {
	const projected = {}
	for (const field of fields) if (Object.hasOwn(record, field)) projected[field] = record[field]
	return projected
}

/** format 2 状态（含 relay 分支）→ format 3 状态（仅 identity + records）。 */
export function format3FromFormat2(state) {
	return {
		format: 3,
		identity: { privateKey: state.identity.privateKey, publicKey: state.identity.publicKey },
		records: state.records.map(record => pickPairingRecordFields(record)),
	}
}

function validRecordFields(record) {
	return PAIR_ID.test(record?.id) && typeof record.label === 'string' &&
		(record.phoneKey ? KEY.test(record.phoneKey) : KEY.test(record.secret) && Number.isFinite(record.expiresAt))
}

/** 校验配对状态并返回格式：format 2 兼容旧字段；format 3 收紧白名单，越界即损坏。 */
export function validatePairingState(state) {
	const isV3 = state?.format === 3
	const broken = message => new Error(message)
	if (!isPlainObject(state) || (!isV3 && state.format !== 2)) throw broken('Invalid pairing store')
	const identity = state.identity
	if (!isPlainObject(identity) || !KEY.test(identity.privateKey) || !KEY.test(identity.publicKey) ||
		(isV3 && Object.keys(identity).some(key => !FORMAT3_IDENTITY_FIELDS.includes(key)))) {
		throw broken(isV3 ? 'Invalid v3 desktop key' : 'Invalid v2 pairing store')
	}
	if (!Array.isArray(state.records)) throw broken(isV3 ? 'Invalid v3 pairing store' : 'Invalid v2 pairing store')
	const ids = new Set()
	for (const record of state.records) {
		if (!isPlainObject(record) ||
			(isV3 && Object.keys(record).some(key => !PAIRING_FORMAT3_RECORD_FIELDS.includes(key))) ||
			!validRecordFields(record) || ids.has(record.id)) {
			throw broken(isV3 ? 'Invalid v3 pairing record' : 'Invalid v2 pairing record')
		}
		ids.add(record.id)
	}
	return { format: isV3 ? 3 : 2, state }
}

/* 落盘原语：wx 临时文件 → fsync → rename → fsync 目录；no-follow 打开核对 fd 的
 * type/owner/mode；目录 fsync 失败一律上抛（绝不吞掉后报成功）。 */

function unsafe(kind, path, cause) {
	const error = new Error(`Unsafe ${kind}: ${path}`)
	error.code = 'STATE_UNSAFE'
	if (cause) error.cause = cause
	return error
}

/** no-follow 非阻塞打开并核对 fd：拒软链接、非目标类型（FIFO/设备/套接字）、组或其他可读写、他人所有。 */
export function openPrivateSync(path, { kind = 'state file', directory = false } = {}) {
	/*
	 * 软链接预检（在 open 之前）：Windows 没有 `O_NOFOLLOW` 的原子等价物（Node 的
	 * `constants.O_NOFOLLOW` 在 Windows 上为 0，打开会跟随软链接，写域可能逃出锚定根），
	 * 因此这里用 `lstatSync` best-effort 拒绝软链接。须注意：预检与随后的 `open` 之间
	 * 存在 TOCTOU 窗口——攻击者可在二者之间把目标替换成软链接，这不是等价保证。
	 * POSIX 分支仍由 `O_NOFOLLOW` 在打开瞬间原子拒绝软链接，本预检只是冗余加强，不得
	 * 改变 POSIX 行为（软链接在 POSIX 上同样会被拒，只是多一道检查）。
	 * `lstatSync` 对不存在路径的 ENOENT 等错误原样上抛，与 `openSync` 的既有行为一致。
	 */
	if (lstatSync(path).isSymbolicLink()) throw unsafe(kind, path)
	let fd
	try {
		fd = openSync(path, constants.O_RDONLY | NOFOLLOW | O_NONBLOCK | (directory ? O_DIRECTORY : 0))
	} catch (error) {
		if (['ELOOP', 'ENOTDIR', 'EMLINK'].includes(error?.code)) throw unsafe(kind, path, error)
		throw error
	}
	try {
		const entry = fstatSync(fd)
		if (directory ? !entry.isDirectory() : !entry.isFile()) throw unsafe(kind, path)
		// Windows 不支持 POSIX 权限位（mode 恒为 0o666/0o777），私有性由 ACL 保证，跳过位检查。
		if (process.platform !== 'win32' && (entry.mode & 0o077) !== 0) throw unsafe(`${kind} permissions`, path)
		if (UID !== undefined && entry.uid !== UID) throw unsafe(`${kind} owner`, path)
		return { fd, entry }
	} catch (error) {
		closeSync(fd)
		throw error
	}
}

/** 逐级创建缺失目录，每级创建后同步其父目录（首次 mkdir 必须落盘）。 */
export function mkdirDurableSync(dir, { mode = 0o700 } = {}) {
	const missing = []
	for (let cursor = resolve(dir), guard = 0; guard < 64; guard++) {
		try { lstatSync(cursor); break } catch (error) { if (error?.code !== 'ENOENT') throw error }
		missing.unshift(cursor)
		const parent = dirname(cursor)
		if (parent === cursor) break
		cursor = parent
	}
	if (missing.length === 0) return false
	mkdirSync(dir, { recursive: true, mode })
	for (const created of missing) syncDirectory(dirname(created))
	return true
}

export function assertPrivateDirectory(dir, { create = true, mode = 0o700 } = {}) {
	if (create) mkdirDurableSync(dir, { mode })
	closeSync(openPrivateSync(dir, { kind: 'state directory', directory: true }).fd)
}

export function readPrivateFile(file) {
	const { fd } = openPrivateSync(file)
	try {
		return readFileSync(fd)
	} finally {
		closeSync(fd)
	}
}

/** 目录内条目名；先按 no-follow 校验目录本身，再枚举（仅用于清理暂存候选）。 */
export function readdirNames(dir) {
	closeSync(openPrivateSync(dir, { kind: 'state directory', directory: true }).fd)
	return readdirSync(dir)
}

/** 目录 fsync；错误原样上抛，调用方必须视为写入未完成。Windows 不支持对目录 fsync（EPERM），NTFS 元数据由日志保证，直接跳过。 */
export function syncDirectory(dir) {
	if (process.platform === 'win32') return
	const fd = openSync(dir, constants.O_RDONLY | O_DIRECTORY)
	try {
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
}

/** 同步耐崩溃写入：exclusive 用 link 独占创建、否则 rename；hooks 抛错即该写点崩溃。 */
export function writeFileDurableSync(file, contents, { mode = 0o600, exclusive = false, hooks = {} } = {}) {
	const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
	const buffer = Buffer.isBuffer(contents) ? contents : Buffer.from(contents, 'utf8')
	let fd
	try {
		fd = openSync(tmp, 'wx', mode)
		let offset = 0
		while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset)
		hooks.afterTempWrite?.(file, 'afterTempWrite')
		fsyncSync(fd)
		hooks.afterFileSync?.(file, 'afterFileSync')
		closeSync(fd)
		fd = undefined
		if (exclusive) linkSync(tmp, file)
		else renameSync(tmp, file)
		hooks.afterRename?.(file, 'afterRename')
		hooks.beforeDirSync?.(file, 'beforeDirSync')
		syncDirectory(dirname(file))
		hooks.afterDirSync?.(file, 'afterDirSync')
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd) } catch { /* 已关闭或不可用 */ }
		}
		rmSync(tmp, { force: true })
	}
}

/** phone.url 只在存在时校验与父级 relay.url 同源；缺失不是错误（真实 redeem 没有它）。 */
function sameRelayOrigin(url, other) {
	if (other === undefined) return true
	try {
		const first = new URL(url)
		const second = new URL(other)
		const secure = parsed => parsed.protocol === 'wss:' || parsed.protocol === 'https:'
		return first.host === second.host && secure(first) === secure(second)
	} catch {
		return false
	}
}

/** format 2 记录里是否还带着「只能靠迁移归档才能保住」的 phone 材料。 */
export function hasLegacyPhoneMaterial(record) {
	const phone = record?.relay?.phone
	return Boolean(phone) && KEY.test(phone?.token ?? '') && KEY.test(phone?.resume ?? '')
}

/**
 * 设备配对存储。默认仍是 format 2 写入（旧行为逐字不变，`record.relay` 继续可用）；
 * 既有 format 3 文件按白名单读写；`options.format` 只影响新建文件，不悄悄升级旧文件
 * （升级只能是迁移的原子提交点）。本类不主动运行迁移。
 */
export class RelayPairingStore {
	constructor(dir, noise, options = {}) {
		this.profile = anchorProfile(dir)
		this.dir = join(this.profile, 'relay-v2')
		this.file = join(this.dir, 'pairings.json')
		this.hooks = options.hooks ?? {}
		this.waitMs = options.waitMs ?? 2_000
		// 与迁移/access 共用同一把 profile 级写锁，避免两类写入互相覆盖。
		this.lockPath = join(this.dir, 'state.lock')
		this.records = []
		this.baselineSha256 = null
		// null = 可写；否则是冻结原因（装配层在迁移未收敛时设置，见 freeze()）。
		this.frozen = null
		// 只读装配（`readonly: true`）：连初始快照都不写，用于「已发布水位但配对文件丢失」。
		this.readonly = options.readonly === true
		assertPrivateDirectory(this.dir)
		const saved = this.load()
		if (saved) { this.adopt(saved); return }
		if (this.readonly) {
			/*
			 * 没有文件可读、又要求只读：绝不生成身份、也不写快照。
			 *
			 * 连 `noise.generateKeypair()` 都不调用——那会在内存里凭空造一个新的桌面身份，
			 * 一旦将来某个路径把它持久化，就等于把丢失的授权悄悄替换成另一台「新设备」。
			 * 这里保持无身份的空状态，任何写操作都会被 `frozen` 拦下。
			 */
			this.identity = null
			this.writeFormat = options.format ?? 3
			this.frozen = this.frozen ?? 'pairing-missing'
			return
		}
		this.identity = noise.generateKeypair()
		this.validateIdentity()
		this.writeFormat = options.format ?? 2
		try {
			this.save([], true)
			return
		} catch (error) {
			// 首建并发：败方看到的可能是独占创建冲突（EEXIST），也可能是 save 的磁盘代际核对
			// 抛出的 PAIRING_WRITER_STALE（基线为空、磁盘已被胜方写出）。两种都必须接管胜方文件，
			// 否则并发首建会直接让第二个实例启动失败。
			if (error?.code !== 'EEXIST' && error?.code !== 'PAIRING_WRITER_STALE') throw error
		}
		const raced = this.load()
		if (!raced) throw new Error('Invalid v2 pairing store')
		this.adopt(raced)
	}

	adopt(saved) {
		this.identity = saved.state.identity
		this.validateIdentity()
		// 已存在文件的格式一律沿用：format 2 → 3 只能由迁移流程原子提交。
		this.writeFormat = saved.format
		this.records = saved.state.records.map(record => ({ ...record }))
		this.baselineSha256 = saved.sha256
	}

	load() {
		try {
			return this.#parse(readPrivateFile(this.file))
		} catch (error) {
			if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
			throw error
		}
	}

	#parse(raw) {
		let state
		try {
			state = JSON.parse(raw.toString('utf8'))
		} catch {
			throw new Error('Invalid pairing store JSON')
		}
		return { ...validatePairingState(state), sha256: sha256Hex(raw) }
	}

	validateIdentity() {
		if (!KEY.test(this.identity?.privateKey) || !KEY.test(this.identity?.publicKey)) throw new Error('Invalid v2 desktop key')
	}

	serialize(records) {
		const projected = this.writeFormat === 3 ? records.map(record => pickPairingRecordFields(record)) : records
		const state = this.writeFormat === 3
			? { format: 3, identity: { privateKey: this.identity.privateKey, publicKey: this.identity.publicKey }, records: projected }
			: { format: 2, identity: this.identity, records: projected }
		return { payload: JSON.stringify(state), records: projected }
	}

	/** 锁内复读磁盘格式与代际：陈旧实例不得把 format 3 覆回 format 2，也不得覆盖他人写入。 */
	#diskSnapshot() {
		try {
			const parsed = this.#parse(readPrivateFile(this.file))
			return { format: parsed.format, sha256: parsed.sha256 }
		} catch (error) {
			if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
			throw error
		}
	}

	/** 冻结/解冻写入。只影响写：既有设备的 Noise 直连全程按只读路径工作。 */
	freeze(reason) {
		this.frozen = reason ?? 'migration-incomplete'
		return this
	}

	unfreeze() {
		this.frozen = null
		return this
	}

	#assertWritable() {
		if (this.frozen) throw new PairingFrozenError(this.frozen)
	}

	save(records, exclusive = false) {
		this.#assertWritable()
		const { payload, records: persisted } = this.serialize(records)
		const release = acquireFileLockSync(this.lockPath, { waitMs: this.waitMs })
		try {
			const disk = this.#diskSnapshot()
			if (!disk) {
				if (!exclusive) throw new StaleWriterError('pairing store disappeared while writing')
			} else if (disk.format !== this.writeFormat) {
				throw new StaleWriterError(`pairing writer is stale: disk format ${disk.format}, instance format ${this.writeFormat}`)
			} else if (this.baselineSha256 !== disk.sha256) {
				throw new StaleWriterError('pairing writer is stale: disk content changed')
			}
			writeFileDurableSync(this.file, payload, { mode: 0o600, exclusive, hooks: this.hooks })
			this.baselineSha256 = sha256Hex(Buffer.from(payload, 'utf8'))
		} finally {
			release()
		}
		this.records = persisted
		return persisted
	}

	list(now = Date.now()) {
		return this.records.filter(record => record.phoneKey || record.expiresAt > now)
	}

	create(label, relay) {
		this.#assertWritable()
		const records = this.list()
		const now = Date.now()
		const record = {
			id: randomBytes(16).toString('hex'), label: String(label ?? '').trim().slice(0, 80) || `device-${records.length + 1}`,
			createdAt: new Date(now).toISOString(), expiresAt: now + QR_TTL_MS,
			secret: randomBytes(32).toString('hex'), ...(relay ? { relay } : {}),
		}
		const persisted = this.save([...records, record])
		return persisted.find(item => item.id === record.id) ?? record
	}

	pending(id) {
		return this.list().find(record => record.id === id && !record.phoneKey)
	}

	paired(id) {
		return this.records.find(record => record.id === id && record.phoneKey)
	}

	/**
	 * 领取：真实 redeem 的 phone 只有 token/resume（无 url），交付入口一律以父级
	 * relay.url 为权威；phone.url 存在时只校验同源。领取后记录保留旧 dialer 所需字段。
	 */
	/**
	 * 领取配对码。
	 *
	 * format 2 的 `relay.phone` 是**未迁移前唯一的一份** phone 凭据：领取会把它们从记录里
	 * 摘掉。降级/冻结（迁移未收敛）时 access 里还没有归档副本，此时摘掉就是永久丢失——
	 * 因此这类旧码一律拒绝消费，保持 pending 原样，等迁移收敛后再领。
	 * `allowLegacyPhoneConsumption` 由装配层按收敛状态传入。
	 */
	claim(expected, phoneKey, { allowLegacyPhoneConsumption = true } = {}) {
		this.#assertWritable()
		const pending = this.pending(expected.id)
		if (!pending || pending.secret !== expected.secret || !KEY.test(phoneKey)) return null
		if (!allowLegacyPhoneConsumption && hasLegacyPhoneMaterial(pending)) return null
		const { relay, secret, expiresAt, ...metadata } = pending
		const record = {
			...metadata, phoneKey,
			...(relay ? { relay: { url: relay.url, host: relay.host, expiresAt: relay.expiresAt } } : {}),
		}
		const persisted = this.save(this.list().map(item => item.id === record.id ? record : item))
		const phone = relay?.phone
		const phoneRelay = relay && phone && KEY.test(phone.token) && KEY.test(phone.resume) && sameRelayOrigin(relay.url, phone.url)
			? { url: relay.url, token: phone.token, resume: phone.resume }
			: undefined
		return { record: persisted.find(item => item.id === record.id) ?? record, phoneRelay }
	}

	relabel(id, label) {
		this.#assertWritable()
		const records = this.list()
		const current = records.find(record => record.id === id)
		if (!current) return null
		const updated = { ...current, label: String(label ?? '').trim().slice(0, 80) || current.label }
		const persisted = this.save(records.map(record => record.id === id ? updated : record))
		return persisted.find(record => record.id === id) ?? updated
	}

	revoke(id) {
		this.#assertWritable()
		this.save(this.list().filter(record => record.id !== id))
	}
}

/**
 * 面板摘要：只暴露「是否启用中继」与到期时间，绝不带出 token/resume/secret/host。
 *
 * format 3 的配对记录没有 relay 字段；中继状态来自独立 access 存储，由调用方以
 * `relay = { url, expiresAt }` 的脱敏摘要传入。不传时只报「未启用」。
 */
export function publicPairing(record, relay = record?.relay) {
	if (!record) return null
	return {
		id: record.id, label: record.label, createdAt: record.createdAt, expiresAt: record.expiresAt, protocol: 2,
		relayEnabled: Boolean(relay?.url),
		...(relay?.expiresAt ? { relayExpiresAt: relay.expiresAt } : {}),
	}
}
