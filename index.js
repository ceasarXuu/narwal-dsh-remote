import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import * as ws from 'ws'

import { bootRuntime } from './bootstrap-runtime.js'
import { createPluginUpdates } from './plugin-updates.js'
import { createRuntimeUpdates } from './runtime-updates.js'
import { detectHostManagedUpdates } from './update-policy.js'
import { createUpdateScheduler } from './update-scheduler.js'

const IMPL = fileURLToPath(new URL('./impl.js', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const STATUS_DIR = join(process.env.NARWAL_PROFILE_HOME || process.env.DSH_HOME || join(homedir(), '.dsh'), 'narwal-server')
const UPDATE_DIR = join(STATUS_DIR, 'runtime')
const require = createRequire(import.meta.url)

function detectBootstrapDshVersion(ctx) {
	try {
		const ctxVersion = typeof ctx?.get === 'function' ? ctx.get('dshVersion') : ctx?.dshVersion
		for (const candidate of [ctxVersion, process.env.DSH_CLIENT_VERSION, process.env.DSH_VERSION]) {
			if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
		}
	} catch { /* ignore */ }
	try {
		const profileDir = typeof ctx?.get === 'function' ? ctx.get('profileContext')?.dir : ctx?.profileContext?.dir
		if (typeof profileDir === 'string' && profileDir.trim()) {
			const profileReq = createRequire(join(profileDir, 'package.json'))
			const pkg = profileReq('@deepseek-ai/dsh-base/package.json')
			if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim()
		}
	} catch { /* ignore */ }
	try {
		const pkg = require('@deepseek-ai/dsh-base/package.json')
		if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim()
	} catch { /* ignore */ }
	return undefined
}

async function maidDependencies() {
	try {
		const toolsMod = await import('@deepseek-ai/dsh-tools')
		if (typeof toolsMod?.defineTool !== 'function') return null
		const chromeManifest = require.resolve('chrome-devtools-mcp/package.json')
		const chromeCli = join(dirname(chromeManifest), require(chromeManifest).bin['chrome-devtools-mcp'])
		return { defineTool: toolsMod.defineTool, Client, StdioClientTransport, chromeCli }
	} catch {
		return null
	}
}

export const Config = z.object({
	port: z.union([z.number(), z.string()]).default(48317).disabled().volatile(),
	/* 显式布尔即锁定面板：undefined 表示交给面板持久值，默认开。只影响自动**检查**。 */
	autoUpdate: z.boolean().volatile().description('Check for Narwal updates automatically. It never installs anything; a set value overrides the settings panel.'),
	daemonAutoStart: z.boolean().default(false).volatile().description('Register Narwal desktop daemon for OS login auto-start. Defaults to false; toggle from the tray menu or set true to opt in.'),
	relayV2: z.object({
		requireNative: z.boolean().description('Fail startup if encrypted transport is unavailable.'),
		noiseDirectory: z.string().description('Path to the Narwal Noise Node runtime.'),
	}),
})

const LINUX_GUI_ENV_KEYS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY', 'XDG_SESSION_TYPE']

function collectLinuxGuiEnv(env = process.env) {
	if (process.platform !== 'linux') return undefined
	const guiEnv = {}
	for (const key of LINUX_GUI_ENV_KEYS) {
		const value = typeof env?.[key] === 'string' ? env[key].trim() : ''
		if (value) guiEnv[key] = value
	}
	return Object.keys(guiEnv).length > 0 ? guiEnv : undefined
}

function writeStatus(status) {
	try {
		mkdirSync(STATUS_DIR, { recursive: true, mode: 0o700 })
		const appImage = (process.platform === 'linux' && process.env.APPIMAGE) ? process.env.APPIMAGE : undefined
		const guiEnv = collectLinuxGuiEnv(process.env)
		writeFileSync(join(STATUS_DIR, 'status.json'), JSON.stringify({
			...status,
			pid: process.pid,
			execPath: process.execPath,
			...(appImage ? { appImage } : {}),
			...(guiEnv ? { guiEnv } : {}),
			at: new Date().toISOString(),
		}, null, 2))
	} catch { /* diagnostics must not stop the bridge */ }
}

function writePluginDisposeMarker(reason = 'cordis-dispose') {
	try {
		const daemonDir = process.env.NARWAL_DAEMON_HOME || join(STATUS_DIR, 'daemon')
		mkdirSync(daemonDir, { recursive: true, mode: 0o700 })
		const now = Date.now()
		writeFileSync(
			join(daemonDir, 'shutdown-marker.json'),
			JSON.stringify({ kind: 'plugin-dispose', pid: process.pid, ppid: process.ppid ?? null, reason, at: new Date(now).toISOString(), atMs: now }, null, 2),
			{ encoding: 'utf8', mode: 0o600 },
		)
	} catch { /* shutdown marker must not block plugin teardown */ }
}

export function clearPluginDisposeMarker(daemonDir = process.env.NARWAL_DAEMON_HOME || join(STATUS_DIR, 'daemon')) {
	try {
		const markerFile = join(daemonDir, 'shutdown-marker.json')
		if (!existsSync(markerFile)) return false
		const parsed = JSON.parse(readFileSync(markerFile, 'utf8'))
		if (parsed?.kind !== 'plugin-dispose') return false
		rmSync(markerFile, { force: true })
		return true
	} catch {
		return false
	}
}

export function resolveDaemonStartupPlan(config, development = false, env = process.env) {
	const explicitSetting = typeof config?.daemonAutoStart?.get === 'function'
		? config.daemonAutoStart.get()
		: config?.daemonAutoStart
	const legacySetting = config?.daemon?.autoStart
	const skipped = env.NARWAL_DISABLE_DAEMON_AUTOSTART === '1'
		|| env.CI === 'true'
		|| env.NODE_ENV === 'test'
		|| development
	const registerAutostart = !skipped && (explicitSetting === true || (explicitSetting === undefined && legacySetting === true))
	const startDaemon = !skipped
	return { skipped, registerAutostart, startDaemon }
}

/**
 * Ask the desktop daemon to release its standby LAN listener before the bridge
 * binds the same port. Fail-open so daemon issues never block plugin startup.
 */
export async function requestDaemonStandbyRelease({ daemonHome, timeoutMs = 1200, log, createClient } = {}) {
	const explicitDaemonHome = daemonHome !== undefined
	const hasTestDisable = process.env.NARWAL_DISABLE_DAEMON_AUTOSTART === '1'
		|| process.env.CI === 'true'
		|| process.env.NODE_ENV === 'test'
	if (hasTestDisable && !createClient && !explicitDaemonHome) {
		return { ok: true, skipped: 'disabled' }
	}
	const resolvedHome = explicitDaemonHome
		? daemonHome
		: (process.env.NARWAL_DAEMON_HOME || join(STATUS_DIR, 'daemon'))
	const stateFile = join(resolvedHome, 'daemon.json')
	if (!createClient && !existsSync(stateFile)) {
		return { ok: true, skipped: 'no-daemon' }
	}
	try {
		const client = createClient
			? createClient({ stateFile, timeoutMs })
			: (await import('./daemon/ipc.js')).createIpcClient({ stateFile, timeoutMs })
		const res = await client.sendAction('release-standby')
		if (res?.ok === false && res?.error === 'unknown-action') {
			const st = await client.getStatus()
			if (st?.ok && st.status?.standby?.lanActive === true) {
				await client.sendAction('quit-daemon').catch(() => {})
				const deadline = Date.now() + 1_500
				while (Date.now() < deadline) {
					await new Promise(resolve => setTimeout(resolve, 100))
					const check = await client.getStatus().catch(() => null)
					if (!check?.ok) break
				}
				return { ok: true, released: true, legacyQuit: true }
			}
			return { ok: true, skipped: 'legacy-not-standby' }
		}
		return res?.ok ? { ok: true, released: true } : { ok: false, skipped: res?.error ?? 'unreachable' }
	} catch (error) {
		log?.('daemon standby release failed', error)
		return { ok: false, skipped: String(error?.message ?? error) }
	}
}

/**
 * Ensure the detached Narwal desktop daemon + tray icon is running while DSH runs.
 * OS login auto-start (LaunchAgent / systemd user unit / XDG autostart / Task Scheduler) defaults to OFF and is only
 * registered here when explicitly opted in via `daemonAutoStart: true` or the tray menu.
 * Non-blocking and fail-open so missing OS tooling never blocks plugin startup.
 */
function ensureDaemonStartup(config, development, port, log) {
	const plan = resolveDaemonStartupPlan(config, development, process.env)
	if (plan.skipped) return

	const cliPath = fileURLToPath(new URL('./daemon/cli.js', import.meta.url))
	if (!existsSync(cliPath)) return

	const extraEnv = (process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE === '1')
		? { ELECTRON_RUN_AS_NODE: '1' }
		: {}
	const daemonHome = process.env.NARWAL_DAEMON_HOME || join(STATUS_DIR, 'daemon')
	const stateFile = join(daemonHome, 'daemon.json')

	const spawnDetachedDaemon = () => {
		const args = [cliPath, 'start', '--foreground', '--no-launch-dsh']
		if (Number.isInteger(port) && port > 0) args.push('--port', String(port))
		const child = spawn(process.execPath, args, {
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
			env: { ...process.env, NARWAL_DAEMON_HOME: daemonHome, ...extraEnv },
		})
		child.on?.('error', error => {
			log('daemon background start failed', error)
		})
		child.unref?.()
	}

	void (async () => {
		if (plan.registerAutostart) {
			try {
				const { getAutostartStatus, installAutostart } = await import('./daemon/autostart.js')
				const current = await getAutostartStatus({ daemonHome })
				if (!current?.installed && !current?.unsupported) {
					const result = await installAutostart({
						nodePath: process.execPath,
						cliPath,
						daemonHome,
						extraEnv,
						load: true,
					})
					if (!result?.ok && result?.error !== 'unsupported-platform') {
						log(`daemon auto-start registration skipped (${result?.error ?? 'unknown'})`)
					} else if (
						result?.ok
						&& (result?.platform === 'darwin' || (result?.platform === 'linux' && result?.mode === 'systemd'))
						&& result?.loaded
					) {
						return
					}
				}
			} catch (error) {
				log('daemon auto-start registration failed', error)
			}
		}

		try {
			const { createIpcClient } = await import('./daemon/ipc.js')
			const client = createIpcClient({ stateFile, timeoutMs: 800 })
			const status = await client.getStatus()
			if (status?.ok) {
				const runningVersion = typeof status.status?.version === 'string' && status.status.version.trim()
					? status.status.version.trim()
					: null
				const expectedVersion = typeof manifest?.version === 'string' && manifest.version.trim()
					? manifest.version.trim()
					: null
				if (!expectedVersion || runningVersion === expectedVersion) return
				log(`restarting outdated Narwal daemon (${runningVersion ?? 'legacy'} -> ${expectedVersion})`)
				await client.sendAction('quit-daemon').catch(() => {})
				const deadline = Date.now() + 2_500
				while (Date.now() < deadline) {
					await new Promise(resolve => setTimeout(resolve, 150))
					const check = await client.getStatus().catch(() => null)
					if (!check?.ok) break
				}
			}
		} catch { /* fall through to spawn */ }

		spawnDetachedDaemon()
	})().catch(error => {
		log('daemon startup failed', error)
	})
}

function readContextMethod(target, name) {
	if (!target) return undefined
	try {
		const fn = target[name]
		return typeof fn === 'function' ? fn : undefined
	} catch {
		// Cordis 4.x Proxy contexts throw when probing undeclared properties without inject.
		return undefined
	}
}

export function mountPlugin(target, plugin, config) {
	const hasConfig = config !== undefined
	const useFn = readContextMethod(target, 'use')
	if (useFn) return hasConfig ? useFn.call(target, plugin, config) : useFn.call(target, plugin)
	const pluginFn = readContextMethod(target, 'plugin')
	if (pluginFn) return hasConfig ? pluginFn.call(target, plugin, config) : pluginFn.call(target, plugin)
	throw new TypeError('Cordis context does not support use() or plugin()')
}

/**
 * 启动这份运行时。
 *
 * 这是 cordis 插件入口，**必须是 async 并且真的 await 首启**：cordis 在 `apply()`
 * resolve 之后才把插件 fiber 标成 active，DSH 把那样的一次安装当成成功。若这里
 * `void enqueue(...)` 把启动失败吞掉，fiber 照样 active，桥却没在监听——用户既没有
 * 新版本也没有旧版本。
 */
export async function apply(ctx, config) {
	const log = (msg, error) => {
		const line = `[narwal] ${msg}${error ? `: ${error.stack ?? error}` : ''}`
		try { process.stderr.write(`${line}\n`) } catch { /* unavailable */ }
		try { ctx.logger('narwal-server').warn('%s', line) } catch { /* unavailable */ }
	}
	// 内嵌融合 github-projects 与 agent-team 能力：采用按需动态加载，若未单独安装独立版则自动挂载，且任何加载异常都不会拖垮主服务。
	const canMountPlugin = Boolean(readContextMethod(ctx, 'use') || readContextMethod(ctx, 'plugin'))
	if (canMountPlugin && !ctx.get?.('githubProjectsReader')) {
		try {
			const embeddedGitHubProjects = await import('./github-projects/index.js')
			mountPlugin(ctx, embeddedGitHubProjects, {})
		} catch (error) {
			log('embedded github-projects mount skipped', error)
		}
	}
	if (canMountPlugin && !ctx.get?.('teamConfig')) {
		try {
			await Promise.all([
				import('@deepseek-ai/dsh-storage-domain'),
				import('@deepseek-ai/dsh-typert-protocol'),
				import('@deepseek-ai/cordis'),
			])
			const mod = await import('./agent-team/lib/index.js')
			const embeddedAgentTeam = mod?.default ?? mod
			if (embeddedAgentTeam) mountPlugin(ctx, embeddedAgentTeam, {})
		} catch (error) {
			const missingDep = error?.code === 'ERR_MODULE_NOT_FOUND'
			log(missingDep
				? 'embedded agent-team unavailable (host missing optional peer dependency)'
				: 'embedded agent-team mount skipped', missingDep ? undefined : error)
		}
	}
	const bundled = { version: manifest.version, entry: IMPL }
	const development = manifest.private === true
	const bootstrapDshVersion = detectBootstrapDshVersion(ctx)
	const hostManagedUpdates = detectHostManagedUpdates({ ctx, dshVersion: bootstrapDshVersion })
	const updates = (development || hostManagedUpdates) ? null : createRuntimeUpdates(UPDATE_DIR, bundled.version)
	const maid = await maidDependencies()
	const bundledNoiseDirectory = fileURLToPath(new URL('./vendor/relay-crypto', import.meta.url))
	// 支持多平台 prebuilds/<platform>-<arch>/narwal_noise.node（公开 npm 包）以及旧单文件布局；
	// 只在当前平台的二进制确实随包提供时才置为必需，避免不支持的冷门平台启动崩溃。
	const currentPrebuild = `vendor/relay-crypto/prebuilds/${process.platform}-${process.arch}/narwal_noise.node`
	const requireNative = manifest.files?.includes(currentPrebuild) === true
		|| manifest.files?.includes('vendor/relay-crypto/narwal_noise.node') === true
	let updateStatus = 'idle'
	let stopped = false
	let current
	let queue = Promise.resolve()
	let watching
	let debounce
	let rejectedVersion
	let previousRelease
	/** 自更新控制器：状态、兼容表与运行时热切换都在它里面。 */
	let updatesController
	const configuredPort = () => {
		const port = typeof config?.port?.get === 'function' ? config.port.get() : config?.port
		return Number(port) || 48317
	}

	const report = () => writeStatus({
		ok: Boolean(current),
		version: current?.version,
		impl: current?.entry ?? IMPL,
		update: updateStatus,
		failedVersion: rejectedVersion,
	})
	const enqueue = (action) => {
		queue = queue.then(() => stopped ? undefined : action()).catch(error => {
			report()
			log('bridge operation failed', error)
		})
		return queue
	}
	/** 需要把失败传回调用方（更新事务）时用：排队但**不吞**错误。 */
	const enqueueStrict = (action) => {
		const task = queue.then(() => {
			if (stopped) throw new Error('Narwal bridge is stopping')
			return action()
		})
		queue = task.catch(() => {})
		return task
	}
	const prepare = async (release, reload = false) => {
		const url = pathToFileURL(release.entry)
		if (reload) url.searchParams.set('revision', randomUUID())
		const module = await import(url.href)
		if (typeof module.start !== 'function') throw new Error('Narwal runtime has no start function')
		return { ...release, start: module.start }
	}
	const start = async (release, port = configuredPort()) => {
		if (stopped) return
		let dispose
		const releaseStandby = resolveDaemonStartupPlan(config, development, process.env).skipped
			? undefined
			: () => requestDaemonStandbyRelease({ log })
		try {
			const handle = await release.start(ctx, { ...config, port }, {
				ws, maid, bundledNoiseDirectory, requireNative, version: release.version,
				dshVersion: bootstrapDshVersion,
				hostManagedUpdates,
				updates: updatesController,
				releaseStandby,
				registerStop(stop) { dispose = stop },
			})
			if (typeof handle?.stop !== 'function') throw new Error('Narwal runtime did not return a stop function')
			if (stopped) await handle.stop()
			else current = { ...release, port, stop: () => handle.stop() }
		} catch (error) {
			try { await dispose?.() } catch (stopError) { log('failed runtime could not stop', stopError) }
			throw error
		}
	}
	/**
	 * 热切换运行时。新监听与关键能力就绪才算成功（`start` 里 await 了 listen）；
	 * 失败时恢复旧运行时并改回原端口。
	 */
	const switchRuntime = async (next) => {
		if (stopped) return
		const previous = current
		await previous?.stop()
		current = undefined
		try {
			await start(next)
		} catch (error) {
			if (!stopped && previous) await start(previous, previous.port)
			throw error
		}
	}

	updatesController = createPluginUpdates({
		config,
		directory: UPDATE_DIR,
		bundledVersion: bundled.version,
		hostManaged: hostManagedUpdates,
		/* 真实运行版本按当下读：启动对账不能信状态文件里那份可能撒谎的记录。 */
		currentVersion: () => current?.version ?? bundled.version,
		log,
		runtimeUpdates: updates,
		/* overlay 成功与否以「新桥真正监听且返回停止句柄」为准，绝不看 HTTP 探测。 */
		activate: async (release) => {
			/* 先记下可回退的发行版：失败时 switchRuntime 与 restore 都用得上。 */
			previousRelease = current
			const fallback = current
			try {
				await enqueueStrict(async () => {
					await switchRuntime(await prepare(release, true))
					if (!current || current.version !== release.version) throw new Error('Narwal runtime did not become active')
					rejectedVersion = undefined
					updates?.remember(current, fallback)
					updateStatus = 'updated'
					report()
				})
			} catch (error) {
				/* 这一版启动失败：记成已拒绝，别在下次检查时再试同一个。 */
				rejectedVersion = release.version
				updateStatus = 'rolled-back'
				try { updates?.remember(current, fallback, rejectedVersion) } catch { /* 缓存写入不影响回滚 */ }
				report()
				throw error
			}
		},
		/* 失败恢复：`switchRuntime` 已经在原地切回旧运行时与原端口，这里只补记状态。 */
		restore: async () => {
			const fallback = previousRelease
			if (!fallback) return
			if (current && current.version === fallback.version && current.port === fallback.port) {
				updateStatus = 'rolled-back'
				report()
				return
			}
			await enqueueStrict(async () => {
				await switchRuntime(await prepare(fallback, true))
				updateStatus = 'rolled-back'
				report()
			})
		},
		onState: (state) => {
			updateStatus = state.status
			report()
			/*
			 * 排程只看**生效**值：`state.autoUpdate` 是持久原始值（面板可能写下 false），
			 * 而显式 Cordis 配置优先级更高。控制器在 `onState` 里已经把生效值算好
			 * （`autoUpdateEffective`），这里绝不能退回读原始持久值——那会让
			 * 「持久 false + 配置 true」的启动永远排不上检查，也会让配置打开后
			 * 取消掉本该存在的定时器。
			 */
			scheduler?.onState({ autoUpdate: state.autoUpdateEffective })
		},
	})
	/* 排程器在控制器之后建：它读控制器的快照决定该不该排。 */
	const scheduler = createUpdateScheduler({ controller: updatesController, log, isStopped: () => stopped })

	/*
	 * 首启必须 await。
	 *
	 * `apply` 是 cordis 插件入口：它 resolve 之后 cordis 才把 fiber 标成 active。
	 * 如果这里 `void enqueue(...)` 提前返回，桥没监听、缓存运行时全挂、连本地 bundle
	 * 都起不来，DSH 却已经认为这次更新成功——用户既没有新版本也没有旧版本。
	 * 所以用不吞错的 `enqueueStrict` 并把它 await 出去，让关键失败传播给宿主。
	 */
	await enqueueStrict(async () => {
		const cached = hostManagedUpdates ? { releases: [] } : (updates?.installed() ?? { releases: [] })
		rejectedVersion = cached.rejected
		const booted = await bootRuntime({
			releases: cached.releases,
			prepare,
			switchRuntime,
			bundled,
			development,
			hasCurrent: () => Boolean(current),
			isStopped: () => stopped,
			log,
		})
		if (booted.stopped) return
		if (booted.rejected) rejectedVersion = booted.rejected
		previousRelease = booted.previous
		if (booted.rolledBack) {
			updateStatus = 'rolled-back'
			updates?.remember(current, previousRelease, rejectedVersion)
		}
		if (!hostManagedUpdates) {
			/*
			 * 启动对账之前先**发布已发生的回退事实**：缓存里的新版起不来、已经回到旧版时，
			 * `update.json` 里还留着上一次成功写下的 `updated / stagedVersion`。对账只比对
			 * 磁盘与运行版本，回退之后两者相等，于是它会把那条早已过时的「已更新」原样
			 * 保留下来，面板继续宣称一个根本没在跑的版本。`reportBoot()` 把已知事实写进去，
			 * 对账随后才对得上。
			 *
			 * `dropped` 是另一种回退事实：`installed()` 的预过滤把整条 overlay 滤掉了，
			 * `bootRuntime` 从头到尾没见过它，所以它自己的 `rejected` 是空的。少了这一项，
			 * 同一份 `updated / 0.6.6` 在缓存版本被篡改后会被继续当真。
			 */
			updatesController.reportBoot({
				rejected: booted.rejected, dropped: cached.dropped, rolledBack: booted.rolledBack,
			})
			/* 启动对账：上次没做完的事务在这里收敛成明确状态。 */
			updatesController.reconcile()
		} else {
			updateStatus = updatesController.reconcile().status
		}
		report()
	}).catch(async error => {
		stopped = true
		scheduler.disarm()
		try { await current?.stop() } catch (stopError) { log('failed runtime could not stop', stopError) }
		// A failed start must not leave the last successful status.json behind: the
		// diagnostics would claim a bridge that is not listening.
		writeStatus({ ok: false, version: current?.version, impl: current?.entry ?? IMPL, update: updateStatus, failedVersion: rejectedVersion })
		throw error
	})
	clearPluginDisposeMarker()
	if (!hostManagedUpdates) scheduler.arm()
	ensureDaemonStartup(config, development, configuredPort(), log)
	ctx.on('loader/volatile-update', () => {
		/*
		 * volatile 变化意味着 Cordis 配置被重新读到：端口可能要换，自动检查的显式值
		 * 也可能刚被设上或撤掉。两件事都要重新对齐——只重绑端口会让排程停留在
		 * 变更之前的决定上（配置关掉了却还在定时检查，或配置打开了却一条链都没有）。
		 */
		if (!hostManagedUpdates) scheduler?.sync()
		void enqueue(async () => {
			if (!current || current.port === configuredPort()) return
			await switchRuntime(current)
			if (!stopped) report()
		})
	})

	if (development) {
		try {
			watching = watch(dirname(IMPL), (_event, filename) => {
				if (filename && String(filename) !== basename(IMPL)) return
				clearTimeout(debounce)
				debounce = setTimeout(() => {
					void enqueue(async () => {
						await switchRuntime(await prepare(bundled, true))
						if (!stopped) report()
					})
				}, 300)
			})
			watching.on('error', error => log('hot reload unavailable', error))
		} catch (error) {
			log('hot reload unavailable', error)
		}
	}

	const onProcessExit = code => {
		if (code === 0 && !stopped) writePluginDisposeMarker('process-exit-0')
	}
	process.once('exit', onProcessExit)

	return async () => {
		stopped = true
		process.removeListener('exit', onProcessExit)
		writePluginDisposeMarker('cordis-dispose')
		clearTimeout(debounce)
		scheduler?.disarm()
		watching?.close()
		await queue
		const previous = current
		current = undefined
		try { await previous?.stop() }
		catch (error) { log('bridge stop failed', error) }
	}
}

export const inject = ['profileContext', 'webServer']
