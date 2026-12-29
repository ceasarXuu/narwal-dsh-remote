// 共享状态锁（配对与 access 同用 `relay-v2/state.lock`）。
//
// 三条不变式保证硬崩安全，且**永不**破坏互斥：
// 1. 锁名**原子发布**：先写独占临时文件并 fsync，再 `link` 成锁名；锁名要么不存在，
//    要么是一份完整的 `PID\n` 记录（旧实现「wx 建空文件再写 PID」会留下无主空锁）。
// 2. 接管**本身可重入**：`.takeover-*` 协调文件同样「临时文件 + link」原子发布，并按
//    「被接管的锁记录 + 接管者自己的 token」命名；上一个接管者若在删旧锁前崩溃，下一个
//    接管者确认其进程已退出（或文件损坏）后才清掉重来。
// 3. 删掉死锁**不等于**拿到锁：接管成功后必须回到循环重新原子发布自己的记录，只有
//    `link` 成功才算进入临界区。释放时只删「仍然是自己那条记录」的锁名与自己的暂存文件。
//
// 锁年龄从不作为删除依据：活锁一律保留，等待窗口耗尽就抛 FileLockTimeoutError。
import { createHash, randomBytes } from 'node:crypto'
import {
	closeSync, constants, fsyncSync, linkSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'

import { openPrivateSync, syncDirectory } from './relay-pairing-store.js'

const LOCK_INITIAL_BACKOFF_MS = 25
const LOCK_MAX_BACKOFF_MS = 200
// 单次取锁最多尝试「接管已退出的持有者」几轮，避免病态目录把调用方钉死在循环里。
const MAX_TAKEOVERS = 8

export class FileLockTimeoutError extends Error {
	constructor(lockPath, waitMs, reason) {
		super(reason ?? `State lock timed out after ${waitMs}ms: ${lockPath}`)
		this.name = 'FileLockTimeoutError'
		this.code = 'FILE_LOCK_TIMEOUT'
		this.lockPath = lockPath
		this.waitMs = waitMs
	}
}

// 本进程持有的锁（path → 'sync' | 'async'）：同步写盘遇到本进程的异步迁移锁立即报错。
const heldLocks = new Map()

function assertNotHeldByAsync(lockPath, waitMs) {
	if (heldLocks.get(lockPath) !== 'async') return
	throw new FileLockTimeoutError(lockPath, waitMs, `State lock is already held by this process: ${lockPath}`)
}

/**
 * 一次持锁的令牌：记录字节（PID+换行）+ 随机后缀。
 *
 * 令牌让「释放」与「清理暂存」都能证明对象是自己的：别的进程可能已经接管并发布了新锁，
 * 无条件 `rm` 会删掉它的锁，直接破坏互斥。
 */
const newToken = () => ({ suffix: randomBytes(8).toString('hex') })

const recordBytes = () => Buffer.from(`${process.pid}\n`, 'utf8')
const parseRecord = bytes => (typeof bytes === 'string' ? bytes : bytes?.toString('utf8'))

/**
 * 原子创建 `file`：独占临时文件（写满 + fsync）→ `link` 到目标名 → 清理临时文件。
 *
 * `link` 是原子的且目标已存在即 `EEXIST`，因此目标名要么不存在、要么内容完整。临时名带
 * 唯一随机后缀，崩溃残留只会是本进程再也不会引用的垃圾文件，由 `sweepTemps` 清理。
 */
/**
 * 暂存文件名带发布者 PID：清理崩溃残留时只删「发布进程已退出」的文件，绝不删另一个
 * 活进程还没 `link` 的暂存文件（那会让它的发布失败，等于破坏互斥）。
 */
const tempName = file => `${file}.p${process.pid}-${randomBytes(8).toString('hex')}.tmp`
const tempOwner = name => {
	const match = /\.p(\d+)-[0-9a-f]{16}\.tmp$/.exec(name)
	return match ? Number(match[1]) : null
}
const pidAlive = pid => {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
	try { process.kill(pid, 0); return true } catch (error) { return error?.code !== 'ESRCH' }
}

function publishAtomically(file, bytes, { hooks = {}, point = 'file', mode = 0o600 } = {}) {
	const tmp = tempName(file)
	let fd
	try {
		fd = openSync(tmp, 'wx', mode)
		let offset = 0
		while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
		fsyncSync(fd)
		closeSync(fd)
		fd = undefined
		hooks[`after${point}TempReady`]?.(file, `after${point}TempReady`)
		linkSync(tmp, file)
		hooks[`after${point}Linked`]?.(file, `after${point}Linked`)
		syncDirectory(dirname(file))
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd) } catch { /* 已关闭或不可用 */ }
		}
		rmSync(tmp, { force: true })
	}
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

/** 只读定位目录里的某个文件，不跟随软链接。 */
function readPrivateText(file) {
	let opened
	try { opened = openPrivateSync(file, { kind: 'state lock' }) } catch { return undefined }
	try { return readFileSync(opened.fd, 'utf8') } catch { return undefined } finally { closeSync(opened.fd) }
}

/**
 * 接管互斥用的内核守卫（与锁名相邻派生，`path` 入参为其派生路径）。
 *
 * POSIX 用 `flock`/`O_EXLOCK`，Windows 用命名管道（见下）：两者都是**进程退出即由内核
 * 自动释放**的原语，用来串行化接管：不用「再读一次」来弥补 TOCTOU——两个接管者根本
 * 不可能同时进入接管窗口。
 */
const guardPath = lockPath => `${lockPath}.takeover-guard`

/**
 * 平台能力：只有 darwin/BSD 提供 `O_EXLOCK`，且必须同时具备 `O_NONBLOCK`。
 *
 * Node 在 macOS 上**不导出** `constants.O_EXLOCK`（值为 0x20），所以按平台补齐数值，
 * 再用一次性探测确认「同进程二次打开必然 EAGAIN」——只有实测通过才认为内核互斥可用。
 * 探测失败平台一律不做自动接管（见 `takeOverLock`），因为任何「再读一次 + rm」的路径
 * 都会重新引入 TOCTOU。
 */
const BSD_O_EXLOCK = 0x20
const O_EXLOCK = constants.O_EXLOCK ?? (['darwin', 'freebsd', 'openbsd', 'netbsd'].includes(process.platform) ? BSD_O_EXLOCK : 0)
const O_NONBLOCK = constants.O_NONBLOCK ?? 0

/** 一次性探测：同一进程二次 `O_EXLOCK|O_NONBLOCK` 打开必须被内核拒绝。 */
function kernelGuardProbe() {
	if (!O_EXLOCK || !O_NONBLOCK) return false
	let dir
	try {
		dir = mkdtempSync(join(tmpdir(), 'narwal-lock-probe-'))
		const probe = join(dir, 'guard')
		const first = openSync(probe, constants.O_CREAT | constants.O_RDWR | O_EXLOCK | O_NONBLOCK, 0o600)
		try {
			try {
				const second = openSync(probe, constants.O_CREAT | constants.O_RDWR | O_EXLOCK | O_NONBLOCK, 0o600)
				try { closeSync(second) } catch { /* 无所谓 */ }
				return false
			} catch (error) {
				return error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK'
			}
		} finally { closeSync(first) }
	} catch {
		return false
	} finally {
		if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录 */ } }
	}
}

/**
 * Windows 命名管道守卫的管道名：由守卫路径 sha256 前 32 位十六进制确定性派生。
 *
 * 管道名是内核对象名，长度固定 58 字符（小写十六进制无路径分隔符），远低于 Windows
 * 管道名限制；同一把锁在所有进程派生出同一名，不同锁互不相同。
 */
const windowsGuardPipePath = path => '\\\\.\\pipe\\narwal-takeover-' + createHash('sha256').update(path).digest('hex').slice(0, 32)

/**
 * 创建一台只用于「占名」的管道服务器并立即 `listen`：本守卫只借用绑定成功与否这一
 * 内核事实，不收发任何协议字节。连接一律立即销毁；`error` 事件必须有处理器，否则
 * 绑定失败会以未捕获 `error` 形式把宿主进程带崩（失败本身已由同步的 `listening`
 * 标志表达，事件通道随后送达的错误码不参与同步判定）。
 */
function createPipeGuardServer(pipePath) {
	const server = createServer(socket => { try { socket.destroy() } catch { /* 已关闭 */ } })
	server.on('error', () => { /* 同步判定见 .listening；异步错误只吞掉防止未捕获崩溃 */ })
	server.listen(pipePath)
	return server
}

/**
 * Windows 一次性能力探测（与 `kernelGuardProbe` 对标）：同一进程第二次绑定同一管道名
 * 必须失败，才认定命名管道互斥可用。探测管道名带 PID+随机后缀，避免与真实守卫名或
 * 其他进程的探测相撞而误判。
 *
 * 同步判定依据：`listen()` 返回时绑定结果已由内核确定（成功则 `.listening === true`，
 * 占用/非法则 `false`），不必等异步 `listening`/`error` 事件——本模块的同步取锁路径
 * （`acquireFileLockSync`）无法等待事件循环。探测失败则维持「不接管」行为。
 */
function windowsPipeGuardProbe() {
	if (process.platform !== 'win32') return false
	const probePath = `\\\\.\\pipe\\narwal-takeover-probe-${process.pid}-${randomBytes(8).toString('hex')}`
	let first
	let second
	try {
		first = createPipeGuardServer(probePath)
		if (!first.listening) return false
		second = createPipeGuardServer(probePath)
		return !second.listening
	} catch {
		return false
	} finally {
		for (const server of [first, second]) {
			if (server?.listening) { try { server.close() } catch { /* 已关闭 */ } }
		}
	}
}

/**
 * Linux 抽象 Unix 域套接字守卫名：由 UID 与守卫路径 sha256 前 32 位十六进制确定性派生。
 * 零文件系统残留、内核强制互斥、进程崩溃/SIGKILL 自动释放，长度远低于 sun_path (108 字节) 上限。
 */
export const linuxAbstractGuardSocketPath = (path, uid = typeof process.getuid === 'function' ? process.getuid() : 0) =>
	`\0narwal-takeover-${uid}-${createHash('sha256').update(path).digest('hex').slice(0, 32)}`

/**
 * Linux 一次性能力探测（与 `windowsPipeGuardProbe` 对标）：同一进程第二次绑定同一抽象
 * Unix 域套接字必须失败，才认定内核互斥可用。
 */
function linuxAbstractSocketGuardProbe() {
	if (process.platform !== 'linux') return false
	const uid = typeof process.getuid === 'function' ? process.getuid() : 0
	const probePath = `\0narwal-takeover-probe-${uid}-${process.pid}-${randomBytes(8).toString('hex')}`
	let first
	let second
	try {
		first = createPipeGuardServer(probePath)
		if (!first.listening) return false
		second = createPipeGuardServer(probePath)
		return !second.listening
	} catch {
		return false
	} finally {
		for (const server of [first, second]) {
			if (server?.listening) { try { server.close() } catch { /* 已关闭 */ } }
		}
	}
}

// POSIX `O_EXLOCK`、Windows 命名管道与 Linux 抽象 Unix 域套接字任一通过，即认定内核守卫可用。
export const KERNEL_GUARD_SUPPORTED = kernelGuardProbe() || windowsPipeGuardProbe() || linuxAbstractSocketGuardProbe()

/**
 * Windows 命名管道 / Linux 抽象 Unix 域套接字接管守卫：绑定派生内核对象名。
 *
 * 返回值与 POSIX 分支同构的三态契约：绑定成功返回 release 函数；绑定失败返回 `null`；
 * 内核对象随进程退出自动释放，与 `O_EXLOCK` 在崩溃残留上等价。
 */
function tryPipeGuard(socketPath, guardFilePath, { hooks = {} } = {}) {
	let server
	try {
		server = createPipeGuardServer(socketPath)
	} catch {
		// listen 同步抛错（如参数非法）：按未获得处理而不是让同步取锁路径崩溃。
		return null
	}
	if (!server.listening) return null
	let released = false
	const release = () => {
		if (released) return
		released = true
		try { server.close() } catch { /* 已关闭 */ }
	}
	try {
		hooks.afterGuardAcquired?.(guardFilePath, 'afterGuardAcquired')
	} catch (error) {
		release()
		throw error
	}
	return release
}

function tryWindowsPipeGuard(path, { hooks = {} } = {}) {
	return tryPipeGuard(windowsGuardPipePath(path), path, { hooks })
}

function tryLinuxAbstractSocketGuard(path, { hooks = {} } = {}) {
	return tryPipeGuard(linuxAbstractGuardSocketPath(path), path, { hooks })
}

/**
 * 尝试拿内核级独占锁，成功返回 release 函数，失败（别人持有）返回 null。
 *
 * 这把锁的作用域只有「接管那几步」：拿不到就交给外层退避重试，绝不在这里等待。
 * 平台不支持时返回 `undefined`（既不是「拿到」也不是「别人持有」），由调用方拒绝接管。
 */
function tryKernelGuard(path, { hooks = {} } = {}) {
	if (!KERNEL_GUARD_SUPPORTED) return undefined
	// Windows 无 O_EXLOCK：用退出即由内核释放的命名管道做等价内核互斥。
	if (process.platform === 'win32') return tryWindowsPipeGuard(path, { hooks })
	// Linux 无 O_EXLOCK：用退出即由内核释放的抽象 Unix 域套接字做等价内核互斥。
	if (process.platform === 'linux') return tryLinuxAbstractSocketGuard(path, { hooks })
	let fd
	try {
		fd = openSync(path, constants.O_CREAT | constants.O_RDWR | O_EXLOCK | O_NONBLOCK, 0o600)
	} catch (error) {
		// EAGAIN/EWOULDBLOCK：别人正持有内核锁。
		if (error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK') return null
		throw error
	}
	hooks.afterGuardAcquired?.(path, 'afterGuardAcquired')
	// 只关闭 fd 释放内核锁：守卫文件本身保留，删它反而会制造「路径被换掉」的窗口。
	return () => { try { closeSync(fd) } catch { /* 已关闭 */ } }
}

/**
 * 在**内核互斥**保护下接管一条已无主的锁记录。
 *
 * 顺序：拿内核守卫 → 复核仍是同一份无主记录 → 删除锁名 → 放守卫。守卫是内核级的，
 * 所以不存在「A 删掉 B 刚发布的活锁」的 TOCTOU：同一时刻只有一个进程处在接管窗口。
 *
 * 成功后调用方必须回到循环重新原子发布自己的记录——删掉死锁不等于拿到锁。
 */
function takeOverLock(lockPath, record, { hooks = {} } = {}) {
	const release = tryKernelGuard(guardPath(lockPath), { hooks })
	// null = 别人持有守卫；undefined = 平台没有非阻塞内核独占锁能力。
	// 后者一律**不**自动接管：没有任何安全的跨进程串行化手段时，删别人的锁就是在
	// 破坏互斥。宁可超时报错让人看到，也不静默制造双持。
	if (release === null || release === undefined) return false
	try {
		const again = readLockRecord(lockPath)
		if (again === undefined || again !== record || !lockOrphaned(again)) return false
		hooks.beforeLockRemove?.(lockPath, 'beforeLockRemove')
		rmSync(lockPath, { force: true })
		hooks.afterLockRemove?.(lockPath, 'afterLockRemove')
		syncDirectory(dirname(lockPath))
		return true
	} finally {
		release()
	}
}

/**
 * 锁记录是否可接管：持有进程确认退出（ESRCH），或记录本身已损坏（空/半写/非 PID）。
 *
 * `undefined` 表示「读不了」（软链接/FIFO/越权），一律不可接管——那不是崩溃残留，而是
 * 有人放了一个我们不能信任的对象。锁年龄从不作为删除依据。
 */
function lockOrphaned(record) {
	if (record === undefined) return false
	if (!/^\d+\n$/.test(record)) return true
	return holderExited(record)
}

/**
 * 清掉**发布进程已退出**的暂存残留（只碰本次锁名派生出的 `*.tmp`，绝不碰锁名本身）。
 *
 * 只有「文件名能解析出合法正整数 PID **且** 该进程确认 `ESRCH`」才删。解析不出 PID 的
 * 文件一律保留：它可能是别的版本/别人的文件，删掉就可能破坏一次进行中的发布。
 */
function sweepTemps(lockPath) {
	const dir = dirname(lockPath)
	const prefix = `${lockPath.slice(dir.length + 1)}.`
	let names
	try { names = readdirSync(dir) } catch { return }
	for (const name of names) {
		if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
		const owner = tempOwner(name)
		// 解析失败（null）→ 保留；活着的（含自己）→ 保留；只有确认退出才删。
		if (owner === null || owner === process.pid) continue
		if (!confirmedExited(owner)) continue
		try {
			rmSync(join(dir, name), { force: true })
		} catch (error) {
			if (error?.code !== 'ENOENT' && !(process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES'))) {
				throw error
			}
		}
	}
}

/** 只有 `ESRCH` 才算「确认退出」：EPERM 等其它错误一律视为仍然活着。 */
function confirmedExited(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
	try {
		process.kill(pid, 0)
		return false
	} catch (error) {
		return error?.code === 'ESRCH'
	}
}

/**
 * 一次取锁尝试：原子发布自己的记录，或接管一条已退出的持有者。
 *
 * 返回 lock token（表示**已经**进入临界区），或 undefined（没拿到，调用方继续退避）。
 * 关键点：接管成功后会继续循环重新发布，绝不把「删掉死锁」当成「拿到锁」。
 */
function tryAcquireLock(lockPath, { hooks = {} } = {}) {
	for (let attempt = 0; attempt <= MAX_TAKEOVERS; attempt++) {
		sweepTemps(lockPath)
		try {
			publishAtomically(lockPath, recordBytes(), { hooks, point: 'Lock' })
			return newToken()
		} catch (error) {
			if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
		}
		const record = readLockRecord(lockPath)
		if (!lockOrphaned(record)) return undefined
		if (!takeOverLock(lockPath, record, { hooks })) return undefined
	}
	return undefined
}

/**
 * 释放只删「仍然是自己那条记录」的锁名；别人已接管时绝不能误删。
 *
 * 同进程不会同时持有同一把锁（`assertNotHeldByAsync` 与同步路径共同保证），所以记录等于
 * 本进程 PID 即可证明是自己的；跨进程接管者会写入它自己的 PID，这里就不会误删。
 */
function releaseLock(lockPath) {
	if (readLockRecord(lockPath) !== `${process.pid}\n`) return
	try { rmSync(lockPath, { force: true }) } catch { /* 已被别人清理 */ }
}

export function acquireFileLockSync(lockPath, { waitMs = 2_000, hooks = {} } = {}) {
	assertNotHeldByAsync(lockPath, waitMs)
	const deadline = Date.now() + waitMs
	let delay = LOCK_INITIAL_BACKOFF_MS
	for (;;) {
		if (tryAcquireLock(lockPath, { hooks })) break
		const remaining = deadline - Date.now()
		if (remaining <= 0) throw new FileLockTimeoutError(lockPath, waitMs)
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(delay, remaining))
		delay = Math.min(delay * 2, LOCK_MAX_BACKOFF_MS)
	}
	heldLocks.set(lockPath, 'sync')
	return () => {
		heldLocks.delete(lockPath)
		releaseLock(lockPath)
	}
}

/** 调用方是否正持有这把锁（同一进程的异步锁）：外部事务句柄只允许从这里取得。 */
export const stateLockHeldByThisProcess = lockPath => heldLocks.get(lockPath) === 'async'

export async function withStateLock(lockPath, operation, { waitMs = 2_000, hooks = {} } = {}) {
	const deadline = Date.now() + waitMs
	let delay = LOCK_INITIAL_BACKOFF_MS
	for (;;) {
		if (tryAcquireLock(lockPath, { hooks })) break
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
		releaseLock(lockPath)
	}
}
