import { createHash, randomBytes } from 'node:crypto'
import {
	closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
	readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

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
		if ((entry.mode & 0o077) !== 0) throw unsafe(`${kind} permissions`, path)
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

/** 目录 fsync；错误原样上抛，调用方必须视为写入未完成。 */
export function syncDirectory(dir) {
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

export class FileLockTimeoutError extends Error {
	constructor(lockPath, waitMs, reason) {
		super(reason ?? `State lock timed out after ${waitMs}ms: ${lockPath}`)
		this.name = 'FileLockTimeoutError'
		this.code = 'FILE_LOCK_TIMEOUT'
		this.lockPath = lockPath
		this.waitMs = waitMs
	}
}

/** 配对/access 写入实例已过期（磁盘被别的 writer 推进）。 */
export class StaleWriterError extends Error {
	constructor(message) {
		super(message)
		this.name = 'StaleWriterError'
		this.code = 'PAIRING_WRITER_STALE'
	}
}

// 本进程锁持有者（path → 'sync' | 'async'）：同步写盘遇到本进程的异步迁移锁立即
// 报错（迁移期间由调用方闸门保证不写配对），异步调用之间照常排队。
const heldLocks = new Map()

function assertNotHeldByAsync(lockPath, waitMs) {
	if (heldLocks.get(lockPath) !== 'async') return
	throw new FileLockTimeoutError(lockPath, waitMs, `State lock is already held by this process: ${lockPath}`)
}

function holderExited(record) {
	if (!/^\d+\n$/.test(record)) return false
	const pid = Number(record.trim())
	if (pid === 0 || pid > 0x7fffffff || pid === process.pid) return false
	try {
		process.kill(pid, 0)
		return false
	} catch (error) {
		return error?.code === 'ESRCH'
	}
}

/** 锁记录 no-follow 非阻塞读取：软链接/非普通文件一律视为「不可接管」。 */
function readLockRecord(lockPath) {
	let opened
	try { opened = openPrivateSync(lockPath, { kind: 'state lock' }) } catch { return undefined }
	try { return readFileSync(opened.fd, 'utf8') } catch { return undefined } finally { closeSync(opened.fd) }
}

/** 只有锁记录持有进程确认退出（ESRCH）才接管；锁年龄不作删除依据，超时一律报错保留。 */
function removeExitedLock(lockPath) {
	const record = readLockRecord(lockPath)
	if (record === undefined || !holderExited(record)) return false
	const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
	try { writeFileSync(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' }) } catch (error) {
		if (error?.code === 'EEXIST' || error?.code === 'EPERM') return false
		throw error
	}
	try {
		const again = readLockRecord(lockPath)
		if (again === undefined || again !== record || !holderExited(again)) return false
		rmSync(lockPath, { force: true })
		return true
	} finally {
		rmSync(claim, { force: true })
	}
}

export function acquireFileLockSync(lockPath, { waitMs = 2_000 } = {}) {
	assertNotHeldByAsync(lockPath, waitMs)
	const deadline = Date.now() + waitMs
	let delay = LOCK_INITIAL_BACKOFF_MS
	for (;;) {
		try {
			writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
			break
		} catch (error) { if (error?.code !== 'EEXIST') throw error }
		if (removeExitedLock(lockPath)) continue
		const remaining = deadline - Date.now()
		if (remaining <= 0) throw new FileLockTimeoutError(lockPath, waitMs)
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(delay, remaining))
		delay = Math.min(delay * 2, LOCK_MAX_BACKOFF_MS)
	}
	heldLocks.set(lockPath, 'sync')
	return () => {
		heldLocks.delete(lockPath)
		rmSync(lockPath, { force: true })
	}
}

export async function withStateLock(lockPath, operation, { waitMs = 2_000 } = {}) {
	const deadline = Date.now() + waitMs
	let delay = LOCK_INITIAL_BACKOFF_MS
	for (;;) {
		try {
			writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
			break
		} catch (error) { if (error?.code !== 'EEXIST') throw error }
		if (removeExitedLock(lockPath)) continue
		const remaining = deadline - Date.now()
		if (remaining <= 0) throw new FileLockTimeoutError(lockPath, waitMs)
		await wait(Math.min(delay, remaining))
		delay = Math.min(delay * 2, LOCK_MAX_BACKOFF_MS)
	}
	heldLocks.set(lockPath, 'async')
	try {
		return await operation()
	} finally {
		heldLocks.delete(lockPath)
		rmSync(lockPath, { force: true })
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
		assertPrivateDirectory(this.dir)
		const saved = this.load()
		if (saved) { this.adopt(saved); return }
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

	save(records, exclusive = false) {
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
	claim(expected, phoneKey) {
		const pending = this.pending(expected.id)
		if (!pending || pending.secret !== expected.secret || !KEY.test(phoneKey)) return null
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
		const records = this.list()
		const current = records.find(record => record.id === id)
		if (!current) return null
		const updated = { ...current, label: String(label ?? '').trim().slice(0, 80) || current.label }
		const persisted = this.save(records.map(record => record.id === id ? updated : record))
		return persisted.find(record => record.id === id) ?? updated
	}

	revoke(id) {
		this.save(this.list().filter(record => record.id !== id))
	}
}

/** 面板摘要：只暴露是否启用中继与到期时间，绝不带出 token/resume/secret/host。 */
export function publicPairing(record) {
	if (!record) return null
	return {
		id: record.id, label: record.label, createdAt: record.createdAt, expiresAt: record.expiresAt, protocol: 2,
		relayEnabled: Boolean(record.relay?.url),
		...(record.relay?.expiresAt ? { relayExpiresAt: record.relay.expiresAt } : {}),
	}
}
