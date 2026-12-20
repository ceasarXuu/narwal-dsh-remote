import { DAEMON_STATES } from './lifecycle.js'

const COPY = {
	zh: {
		appTitle: 'Narwal 守护进程',
		statusRunning: 'DSH 运行中',
		statusStarting: 'DSH 启动中…',
		statusDegraded: 'DSH 运行中（插件未就绪）',
		statusCleanStop: 'DSH 已停止',
		statusBackoff: (count, max, secs) => secs > 0
			? `DSH 异常退出，${secs}s 后重启 (${count}/${max})`
			: `DSH 异常退出，正在重启 (${count}/${max})`,
		statusCircuitOpen: (max) => `已暂停自动重启（连续崩溃 ${max} 次）`,
		statusStopping: '守护进程正在退出…',
		pluginOnline: (version, count) => {
			const ver = version ? `v${version}` : '已就绪'
			return count > 0
				? `Narwal 插件 ${ver} · 已连接 ${count} 台设备`
				: `Narwal 插件 ${ver} · 等待手机连接`
		},
		pluginWaiting: 'Narwal 插件：等待连接…',
		pluginOffline: 'Narwal 插件：未运行',
		deviceLabel: (name) => `本机：${name}`,
		startDsh: '启动 DSH',
		openDsh: '打开 DSH',
		restartDsh: '重启 DSH',
		stopDsh: '停止 DSH',
		resetBreaker: '恢复自动重启',
		toggleAutostart: '开机自启',
		quitDaemon: '退出守护进程',
	},
	en: {
		appTitle: 'Narwal Daemon',
		statusRunning: 'DSH Running',
		statusStarting: 'DSH Starting…',
		statusDegraded: 'DSH Running (Plugin Waiting)',
		statusCleanStop: 'DSH Stopped',
		statusBackoff: (count, max, secs) => secs > 0
			? `DSH crashed, restarting in ${secs}s (${count}/${max})`
			: `DSH crashed, restarting (${count}/${max})`,
		statusCircuitOpen: (max) => `Auto-restart paused (${max} crashes)`,
		statusStopping: 'Daemon stopping…',
		pluginOnline: (version, count) => {
			const ver = version ? `v${version}` : 'ready'
			return count > 0
				? `Narwal Plugin ${ver} · ${count} device(s) connected`
				: `Narwal Plugin ${ver} · Waiting for phone`
		},
		pluginWaiting: 'Narwal Plugin: Waiting…',
		pluginOffline: 'Narwal Plugin: Offline',
		deviceLabel: (name) => `Host: ${name}`,
		startDsh: 'Start DSH',
		openDsh: 'Open DSH',
		restartDsh: 'Restart DSH',
		stopDsh: 'Stop DSH',
		resetBreaker: 'Resume Auto-Restart',
		toggleAutostart: 'Launch at Login',
		quitDaemon: 'Quit Daemon',
	},
}

export function normalizeTrayLocale(raw) {
	const value = String(raw || '').toLowerCase()
	if (value.startsWith('zh')) return 'zh'
	return 'en'
}

/**
 * Pure tray/menu bar view model consumed by macOS Swift helper, Windows PowerShell
 * NotifyIcon helper, CLI status output, and unit tests.
 */
export function buildTrayModel(snapshot = {}, { locale = 'zh', now = Date.now() } = {}) {
	const lang = normalizeTrayLocale(locale)
	const t = COPY[lang]
	const lifecycle = snapshot.lifecycle ?? {}
	const plugin = snapshot.plugin ?? {}
	const dshRunning = Boolean(snapshot.dshRunning)
	const state = lifecycle.state ?? (dshRunning ? DAEMON_STATES.RUNNING : DAEMON_STATES.STOPPED)
	const crashesInWindow = Number(lifecycle.crashesInWindow ?? 0)
	const maxRestarts = Number(lifecycle.maxRestartsInWindow ?? 5)
	const nextRetryAt = typeof lifecycle.nextRetryAt === 'number' ? lifecycle.nextRetryAt : null
	const retrySeconds = nextRetryAt !== null ? Math.max(0, Math.ceil((nextRetryAt - now) / 1000)) : 0
	const pluginHealthy = Boolean(plugin.healthy)
	const deviceCount = Number(plugin.deviceCount ?? 0)

	let tone = 'stopped'
	let statusText = t.statusCleanStop
	let badge = '○'

	if (state === DAEMON_STATES.STOPPING) {
		tone = 'stopped'
		statusText = t.statusStopping
		badge = '○'
	} else if (state === DAEMON_STATES.CIRCUIT_OPEN) {
		tone = 'error'
		statusText = t.statusCircuitOpen(maxRestarts)
		badge = '!'
	} else if (state === DAEMON_STATES.CRASHED_BACKOFF) {
		tone = 'restarting'
		statusText = t.statusBackoff(crashesInWindow, maxRestarts, retrySeconds)
		badge = '↻'
	} else if (state === DAEMON_STATES.STARTING_DSH) {
		tone = 'restarting'
		statusText = t.statusStarting
		badge = '↻'
	} else if (dshRunning && pluginHealthy) {
		tone = 'online'
		statusText = t.statusRunning
		badge = '●'
	} else if (dshRunning) {
		tone = 'degraded'
		statusText = t.statusDegraded
		badge = '◐'
	}

	const pluginText = pluginHealthy
		? t.pluginOnline(plugin.version, deviceCount)
		: (dshRunning ? t.pluginWaiting : t.pluginOffline)

	const items = [
		{ id: 'status-header', label: `${badge} ${statusText}`, enabled: false },
		{ id: 'plugin-info', label: pluginText, enabled: false },
	]
	if (plugin.deviceName) {
		items.push({ id: 'device-info', label: t.deviceLabel(plugin.deviceName), enabled: false })
	}
	items.push({ id: 'sep-1', separator: true })

	items.push({
		id: 'start-dsh',
		label: t.startDsh,
		action: 'start-dsh',
		enabled: !dshRunning && state !== DAEMON_STATES.STOPPING,
	})
	items.push({
		id: 'open-dsh',
		label: t.openDsh,
		action: 'open-dsh',
		enabled: state !== DAEMON_STATES.STOPPING,
	})
	items.push({
		id: 'restart-dsh',
		label: t.restartDsh,
		action: 'restart-dsh',
		enabled: (dshRunning || state === DAEMON_STATES.CIRCUIT_OPEN || state === DAEMON_STATES.CRASHED_BACKOFF)
			&& state !== DAEMON_STATES.STOPPING,
	})
	items.push({
		id: 'stop-dsh',
		label: t.stopDsh,
		action: 'stop-dsh',
		enabled: dshRunning && state !== DAEMON_STATES.STOPPING,
	})

	if (state === DAEMON_STATES.CIRCUIT_OPEN) {
		items.push({ id: 'reset-breaker', label: t.resetBreaker, action: 'reset-breaker', enabled: true })
	}

	items.push({ id: 'sep-2', separator: true })
	items.push({
		id: 'toggle-autostart',
		label: t.toggleAutostart,
		action: 'toggle-autostart',
		checked: Boolean(snapshot.autostartEnabled),
		enabled: state !== DAEMON_STATES.STOPPING,
	})
	items.push({
		id: 'quit-daemon',
		label: t.quitDaemon,
		action: 'quit-daemon',
		enabled: state !== DAEMON_STATES.STOPPING,
	})

	return {
		locale: lang,
		title: t.appTitle,
		tone,
		badge,
		statusText,
		pluginText,
		tooltip: `${t.appTitle} — ${statusText}\n${pluginText}`,
		items,
	}
}

export function renderTrayStatusText(model) {
	const lines = [
		`${model.title}: ${model.badge} ${model.statusText}`,
		`  ${model.pluginText}`,
	]
	const device = model.items.find(item => item.id === 'device-info')
	if (device) lines.push(`  ${device.label}`)
	return lines.join('\n')
}
