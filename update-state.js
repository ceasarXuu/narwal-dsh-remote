import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 自更新状态：偏好 + 一次检查/热切换做到哪一步。
 *
 * 文件同时承载「面板/用户选择」（autoUpdate）与「上次做到哪一步」（status、
 * candidateVersion、pendingVersion…）。这样一个文件一次原子写就能同时更新两者，
 * 不会出现偏好已落盘、事务却没记下来的中间态。损坏或字段非法的记录按「无记录」
 * 处理，绝不让桥起不来。
 */
export const UPDATE_FILE = 'update.json'
/** 面板可能展示的状态；未知值在读取时归零为 idle。 */
const STATUSES = [
	'idle', 'checking', 'up-to-date', 'available', 'manual', 'updating',
	'updated', 'restart-required', 'refresh-ui', 'failed', 'rolled-back', 'restore-failed',
]
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const ERROR = /^[a-z][a-z0-9-]{0,62}$/

const version = value => (typeof value === 'string' && VERSION.test(value) ? value : undefined)
const timestamp = value => (Number.isFinite(value) && value > 0 ? value : undefined)

/*
 * Windows 的 rename 覆盖不了正被任何句柄打开的目标文件（哪怕只是并发 readFile），
 * 会抛 EPERM；POSIX 上覆盖已打开文件永远成功。只对这组瞬时锁错误在 win32 上
 * 同步有限重试：保持 persist() 的全同步契约（4 次重试，退避共 185ms）。
 */
const RENAME_RETRY_DELAYS = [5, 20, 60, 100]
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const sleepTarget = new Int32Array(new SharedArrayBuffer(4))
function renameWithRetry(from, to) {
	for (let attempt = 0; ; attempt += 1) {
		try {
			renameSync(from, to)
			return
		} catch (error) {
			if (process.platform !== 'win32' || attempt >= RENAME_RETRY_DELAYS.length || !RENAME_RETRY_CODES.has(error?.code)) throw error
			Atomics.wait(sleepTarget, 0, 0, RENAME_RETRY_DELAYS[attempt])
		}
	}
}

/** 只保留已知字段与合法值：文件是可编辑的，读取必须容错。 */
export function normalizeState(value) {
	const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
	const status = STATUSES.includes(source.status) ? source.status : 'idle'
	const errorCode = typeof source.errorCode === 'string' && ERROR.test(source.errorCode) ? source.errorCode : undefined
	return {
		candidateVersion: version(source.candidateVersion),
		/* 判为整包的候选：插件不安装，只留给面板提示去 DSH 插件管理更新。 */
		manualVersion: version(source.manualVersion),
		stagedVersion: version(source.stagedVersion),
		autoUpdate: source.autoUpdate === false ? false : source.autoUpdate === true ? true : undefined,
		status,
		lastCheckedAt: timestamp(source.lastCheckedAt),
		errorCode,
		/* 启动失败、已放弃的版本：下次检查不要再试同一个。 */
		rejectedVersion: version(source.rejectedVersion),
		/* 事务字段：热切换落盘后即使进程被杀也能对账。 */
		pendingVersion: version(source.pendingVersion),
		updatedAt: timestamp(source.updatedAt),
	}
}

export function createUpdateStore(directory, log = () => {}) {
	const file = join(directory, UPDATE_FILE)

	const read = () => {
		try {
			const stat = statSync(file)
			/* 只接受 0600 自己的文件：别的权限说明被改过，按无记录处理。Windows 无 POSIX 权限位，跳过位检查。 */
			if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) return normalizeState(null)
			return normalizeState(JSON.parse(readFileSync(file, 'utf8')))
		} catch {
			return normalizeState(null)
		}
	}

	return {
		file,
		read,
		/**
		 * 原子写（临时文件 + rename，0600）。
		 *
		 * 返回 `{ ok, state }`：调用方要靠 `ok` 区分「已落盘」与「只是内存里算出来了」。
		 * 面板开关与热切换的受理都依赖这份持久化，写失败时绝不能对外宣称已生效。
		 */
		persist(patch) {
			const next = normalizeState({ ...read(), ...patch, updatedAt: Date.now() })
			const temp = join(directory, `.update-${randomUUID()}.json`)
			try {
				mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
				writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' })
				renameWithRetry(temp, file)
			} catch (error) {
				log(`cannot save the Narwal update state: ${error?.message ?? error}`)
				return { ok: false, state: next, error: 'state-unwritable' }
			} finally {
				/* 临时文件可能根本没建出来（父目录不是目录）：清理失败不能盖住原始结果。 */
				try { rmSync(temp, { force: true }) } catch { /* nothing to clean */ }
			}
			return { ok: true, state: next }
		},
		/** 兼容旧调用：只要状态值，忽略持久化结果（仅供诊断/测试）。 */
		write(patch) {
			return this.persist(patch).state
		},
	}
}
