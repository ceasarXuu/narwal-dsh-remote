/**
 * 一次运行时热切换的收敛事务（overlay 专用）。
 *
 * 单独成文件是为了让「失败必须收敛成一条明确结论」这件事只有一个归属：
 * 先落盘 `pendingVersion`、再动手、失败则回退并记录被拒绝的版本。`plugin-updates.js`
 * 只负责受理、并发与对外状态，不再重复这套分支。
 *
 * 这里**没有**整包安装路径：判为 bundle 的候选不会走到这里。
 */
import { setTimeout as delay } from 'node:timers/promises'

/**
 * 闸门在运行之前就放弃了（202 没能写到 wire 上）。
 *
 * 事务层靠这个错误码把「一次都没尝试」与「试了但起不来」分开：前者既不能回退旧
 * 运行时，也不能把这一版记成「被拒绝」——那会让下一轮检查与手动更新都拒绝一个
 * 从没真正跑过的版本。
 */
export const RESPONSE_NOT_SENT = 'response-not-sent'

/**
 * 终态落盘的异步重试预算（毫秒），仅 Windows 生效。
 *
 * Windows 上 `rename` 覆盖一个正被读取的文件会 EPERM。`update-state.js` 的同步重试对
 * **另一个进程**的读者有效；但同进程的异步读者要等事件循环推进才会释放句柄，同步阻塞
 * 主线程反而永远等不到它释放。这里在事务层让出事件循环再试，总预算与同步重试一致。
 * POSIX 上 `rename` 覆盖已打开文件必然成功，这里不引入额外延迟，也不重复落盘。
 */
const FINAL_STATE_RETRY_DELAYS_MS = [5, 20, 60, 100]

/** 落盘终态；失败时在 Windows 上让出事件循环重试几次，`publish` 幂等，重复调用安全。 */
async function publishFinalState(publish, patch) {
	let result = publish(patch)
	if (process.platform !== 'win32') return result
	for (const wait of FINAL_STATE_RETRY_DELAYS_MS) {
		if (result.ok) break
		await delay(wait)
		result = publish(patch)
	}
	return result
}

/** activate 入口的同步复核：放行标志不成立时抛出这个码，事务据此放弃而不是回退。 */
export const notSentError = () => Object.assign(new Error('the 202 response was not delivered'), { code: RESPONSE_NOT_SENT })

/**
 * 执行一次 overlay 切换。
 *
 * @param staged `{ version, hash, entry }`：已下载并分类为 overlay 的发行版。
 * @param options.publish 落盘 + 通知 UI；返回 `{ ok, error }`。
 * @param options.activate 应用发行版；失败必须抛出（旧运行时由它自己或 `restore` 恢复）。
 * @param options.restore 失败后恢复旧运行时并改回原端口；恢复本身失败必须抛出。
 * @param options.onApplied 切换成功后的回调（用于顶替进程内的运行版本）。
 * @param options.responseSent **同步**读取「202 是否真的写完」的函数。默认返回 true，
 *   只有直连（非 HTTP）的调用方才会省略它。
 * @returns `{ mode, version?, application, error? }`；**永不抛出**。
 */
export async function applyOverlay(staged, options) {
	const { publish, activate, restore, onApplied = () => {}, log = () => {}, responseSent = () => true } = options
	/* 先落盘再动手：中途被杀也能靠 pendingVersion 对账。写不进去就不许宣称受理。 */
	const begun = publish({ status: 'updating', pendingVersion: staged.version, errorCode: undefined })
	if (!begun.ok) return { mode: 'overlay', application: 'failed', error: 'state-unwritable' }
	try {
		/*
		 * **同步**复核放行标志，位置就在 `activate` 入口之前：这一步不能等到 await 之后，
		 * 中间任何一次让出事件循环都可能让「已经写完」的结论过期。响应没真的 finish
		 * 就不许启动——换运行时会停掉当前桥，客户端那条请求会被截断，用户什么也看不到。
		 */
		if (!responseSent()) throw notSentError()
		publish({ stagedVersion: staged.version })
		await activate(staged, { responseSent })
		onApplied(staged.version)
		const finished = await publishFinalState(publish, {
			status: 'updated', stagedVersion: staged.version, candidateVersion: undefined,
			pendingVersion: undefined, rejectedVersion: undefined, errorCode: undefined,
		})
		/*
		 * 运行时已经换好：终态没落盘也不能回退，但绝不能宣称 applied——磁盘上的
		 * update.json 还停在 updating，下次启动对账会把它收敛成 failed/interrupted。
		 * 如实报 state-unwritable（与回退的 rollback 区分开）。
		 */
		if (!finished.ok) {
			log(`Narwal runtime ${staged.version} was applied but its final state could not be saved: ${finished.error ?? 'state-unwritable'}`)
			return { mode: 'overlay', version: staged.version, application: 'failed', error: 'state-unwritable' }
		}
		return { mode: 'overlay', version: staged.version, application: 'applied' }
	} catch (error) {
		/*
		 * 闸门在运行之前就放弃了（202 没能写到 wire 上）：这次切换**一次都没尝试**，
		 * 既不该回退旧运行时（它根本没被停掉），也不该把这一版记成「被拒绝」——
		 * 那会让下一轮检查与手动更新都拒绝一个从没真正跑过的版本。
		 * 状态已经由放弃方收敛成 `failed / start-aborted`，这里只把结论传回去。
		 */
		if (error?.code === RESPONSE_NOT_SENT) {
			log(`Narwal runtime ${staged.version} was not started: ${error.message}`)
			return { mode: 'overlay', version: staged.version, application: 'aborted', error: 'start-aborted' }
		}
		log(`Narwal runtime ${staged.version} failed: ${error?.message ?? error}`)
		/* 记下被拒绝的版本：检查与手动更新都不会再拿这一版重试。 */
		const rejected = {
			status: 'rolled-back', stagedVersion: undefined, pendingVersion: undefined,
			rejectedVersion: staged.version, errorCode: 'rollback',
		}
		try {
			await restore()
		} catch (restoreError) {
			/*
			 * 回不到旧运行时：这不是 rolled-back，而是两端都不健康，
			 * 必须如实报 failed，别让用户以为已经安全回退。
			 */
			log('cannot restore the Narwal runtime', restoreError)
			publish({ ...rejected, status: 'restore-failed', errorCode: 'restore-failed' })
			return { mode: 'overlay', version: staged.version, application: 'failed', error: 'restore-failed' }
		}
		publish(rejected)
		return { mode: 'overlay', version: staged.version, application: 'failed', error: 'rollback' }
	}
}
