/**
 * 首启：从缓存发行版里挑一个能真正跑起来的，否则回落到随包的运行时。
 *
 * 单独成文件是为了能被直接测，也是为了让「失败必须传播」这件事有一个明确的归属：
 * 这是 cordis 插件入口 `apply()` 的第一段：它 throw，cordis 才不会把这份插件标成
 * active，DSH 在插件管理里安装整包时也才会看到一次真实的失败。之前这里是
 * `void enqueue(...)`，失败被吞掉、fiber 照样 active，于是「桥没监听」被报成成功——
 * 用户既没有新版本也没有旧版本。
 *
 * 这里刻意不做任何 catch-all：任一环节真的起不来就抛出去。
 */

/**
 * @param options.releases 已暂存的发行版，按优先级从高到低。
 * @param options.prepare 把发行版变成可 `start` 的模块（真实实现里是 `import()`）。
 * @param options.switchRuntime 起一个新运行时并替换旧的；失败必须抛出。
 * @param options.bundled 随包的运行时。
 * @param options.development 开发态（本地 bundle 走带 revision 的重载）。
 * @param options.hasCurrent 当前是否已经有一个在跑的运行时。
 * @param options.isStopped 插件是否已进入停止流程。
 * @returns `{ rolledBack, rejected, previous, stopped }`；没有任何运行时能起来时抛出。
 */
export async function bootRuntime(options) {
	const {
		releases = [], prepare, switchRuntime, bundled, development = false,
		hasCurrent, isStopped, log = () => {},
	} = options
	let rolledBack = false
	let rejected
	let previous
	for (const [index, release] of releases.entries()) {
		try {
			await switchRuntime(await prepare(release))
			/* 下一个缓存发行版就是回退目标。 */
			previous = releases[index + 1]
			return { rolledBack, rejected, previous, stopped: false }
		} catch (error) {
			if (isStopped()) return { rolledBack, rejected, previous, stopped: true }
			/* 第一个失败的就是被拒绝的版本；后面的只是更深一层的回退候选。 */
			rejected ??= release.version
			rolledBack = true
			log(`cached runtime ${release.version} failed`, error)
		}
	}
	if (!hasCurrent() && !isStopped()) {
		try {
			await switchRuntime(await prepare(bundled, development))
		} catch (error) {
			/* 连随包的运行时都起不来：这是真正不可恢复的启动失败，必须让宿主看到。 */
			throw new Error(`Narwal bridge did not start: ${error?.message ?? error}`, { cause: error })
		}
	}
	if (!hasCurrent()) throw new Error('Narwal bridge did not start')
	return { rolledBack, rejected, previous, stopped: false }
}
