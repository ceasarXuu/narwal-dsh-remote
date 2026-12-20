import { DAEMON_STATES } from './lifecycle.js'

const COPY = {
	zh: {
		appTitle: 'Narwal',
		pairedDevicesHeader: '已配对设备',
		noDevices: '暂无已配对设备',
		statusLan: '已连接',
		statusRelay: '中继',
		statusOffline: '离线',
		launchAtLogin: '开机自启',
		deviceFallback: '未命名设备',
		summary: (total, online) => total > 0 ? `已配对 ${total} 台 · ${online} 台在线` : '暂无已配对设备',
	},
	'zh-Hant': {
		appTitle: 'Narwal',
		pairedDevicesHeader: '已配對裝置',
		noDevices: '尚無已配對裝置',
		statusLan: '已連線',
		statusRelay: '中繼',
		statusOffline: '離線',
		launchAtLogin: '開機自動啟動',
		deviceFallback: '未命名裝置',
		summary: (total, online) => total > 0 ? `已配對 ${total} 台 · ${online} 台在線` : '尚無已配對裝置',
	},
	en: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Paired Devices',
		noDevices: 'No paired devices',
		statusLan: 'Connected',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Launch at Login',
		deviceFallback: 'Unnamed Device',
		summary: (total, online) => total > 0 ? `${total} paired · ${online} online` : 'No paired devices',
	},
	ja: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'ペアリング済みデバイス',
		noDevices: 'ペアリング済みデバイスなし',
		statusLan: '接続中',
		statusRelay: 'リレー',
		statusOffline: 'オフライン',
		launchAtLogin: 'ログイン時に起動',
		deviceFallback: '名称未設定デバイス',
		summary: (total, online) => total > 0 ? `${total} 台ペアリング済み · ${online} 台オンライン` : 'ペアリング済みデバイスなし',
	},
	ko: {
		appTitle: 'Narwal',
		pairedDevicesHeader: '페어링된 기기',
		noDevices: '페어링된 기기 없음',
		statusLan: '연결됨',
		statusRelay: '릴레이',
		statusOffline: '오프라인',
		launchAtLogin: '로그인 시 자동 실행',
		deviceFallback: '이름 없는 기기',
		summary: (total, online) => total > 0 ? `페어링됨 ${total}대 · 온라인 ${online}대` : '페어링된 기기 없음',
	},
	de: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Gekoppelte Geräte',
		noDevices: 'Keine gekoppelten Geräte',
		statusLan: 'Verbunden',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Bei Anmeldung starten',
		deviceFallback: 'Unbenanntes Gerät',
		summary: (total, online) => total > 0 ? `${total} gekoppelt · ${online} online` : 'Keine gekoppelten Geräte',
	},
	es: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Dispositivos vinculados',
		noDevices: 'Sin dispositivos vinculados',
		statusLan: 'Conectado',
		statusRelay: 'Retransmisión',
		statusOffline: 'Desconectado',
		launchAtLogin: 'Iniciar al iniciar sesión',
		deviceFallback: 'Dispositivo sin nombre',
		summary: (total, online) => total > 0 ? `${total} vinculados · ${online} en línea` : 'Sin dispositivos vinculados',
	},
	fr: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Appareils jumelés',
		noDevices: 'Aucun appareil jumelé',
		statusLan: 'Connecté',
		statusRelay: 'Relais',
		statusOffline: 'Hors ligne',
		launchAtLogin: 'Lancer à l’ouverture de session',
		deviceFallback: 'Appareil sans nom',
		summary: (total, online) => total > 0 ? `${total} jumelés · ${online} en ligne` : 'Aucun appareil jumelé',
	},
	pt: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Dispositivos emparelhados',
		noDevices: 'Nenhum dispositivo emparelhado',
		statusLan: 'Conectado',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Iniciar ao fazer login',
		deviceFallback: 'Dispositivo sem nome',
		summary: (total, online) => total > 0 ? `${total} emparelhados · ${online} online` : 'Nenhum dispositivo emparelhado',
	},
	ru: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Сопряжённые устройства',
		noDevices: 'Нет сопряжённых устройств',
		statusLan: 'Подключено',
		statusRelay: 'Реле',
		statusOffline: 'Не в сети',
		launchAtLogin: 'Запускать при входе',
		deviceFallback: 'Устройство без имени',
		summary: (total, online) => total > 0 ? `Сопряжено: ${total} · в сети: ${online}` : 'Нет сопряжённых устройств',
	},
	it: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Dispositivi associati',
		noDevices: 'Nessun dispositivo associato',
		statusLan: 'Connesso',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Avvia all’accesso',
		deviceFallback: 'Dispositivo senza nome',
		summary: (total, online) => total > 0 ? `${total} associati · ${online} online` : 'Nessun dispositivo associato',
	},
	nl: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'Gekoppelde apparaten',
		noDevices: 'Geen gekoppelde apparaten',
		statusLan: 'Verbonden',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Starten bij inloggen',
		deviceFallback: 'Naamloos apparaat',
		summary: (total, online) => total > 0 ? `${total} gekoppeld · ${online} online` : 'Geen gekoppelde apparaten',
	},
	ar: {
		appTitle: 'Narwal',
		pairedDevicesHeader: 'الأجهزة المقترنة',
		noDevices: 'لا توجد أجهزة مقترنة',
		statusLan: 'متصل',
		statusRelay: 'مرحّل',
		statusOffline: 'غير متصل',
		launchAtLogin: 'التشغيل عند تسجيل الدخول',
		deviceFallback: 'جهاز بدون اسم',
		summary: (total, online) => total > 0 ? `${total} مقترن · ${online} متصل` : 'لا توجد أجهزة مقترنة',
	},
}

export const SUPPORTED_TRAY_LOCALES = Object.freeze(Object.keys(COPY))

const NON_ZH_LOCALES = new Set([
	'en', 'ja', 'ko', 'de', 'es', 'fr', 'pt', 'ru', 'it', 'nl', 'ar',
])

export function normalizeTrayLocale(raw) {
	const value = String(raw || '').trim().toLowerCase().replace(/_/g, '-')
	if (!value) return 'en'
	// Take first tag if passed an Accept-Language header list (e.g. "zh-TW,zh;q=0.9,en;q=0.8").
	const firstTag = value.split(',')[0].split(';')[0].trim()
	if (firstTag === 'zh-hant' || firstTag.startsWith('zh-hant-')
		|| firstTag === 'zh-tw' || firstTag.startsWith('zh-tw-')
		|| firstTag === 'zh-hk' || firstTag.startsWith('zh-hk-')
		|| firstTag === 'zh-mo' || firstTag.startsWith('zh-mo-')) {
		return 'zh-Hant'
	}
	if (firstTag === 'zh' || firstTag.startsWith('zh-')) {
		return 'zh'
	}
	const base = firstTag.split('-')[0]
	if (NON_ZH_LOCALES.has(base)) return base
	return 'en'
}

function normalizePairedDevices(snapshot) {
	const raw = Array.isArray(snapshot?.pairedDevices)
		? snapshot.pairedDevices
		: (Array.isArray(snapshot?.plugin?.pairedDevices) ? snapshot.plugin.pairedDevices : [])
	const seen = new Set()
	const list = []
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue
		const id = typeof entry.id === 'string' ? entry.id.trim() : ''
		if (!id || seen.has(id)) continue
		seen.add(id)
		const connected = Boolean(entry.connected)
		const connectionMode = !connected
			? 'offline'
			: (entry.connectionMode === 'relay' ? 'relay' : 'lan')
		const label = typeof entry.label === 'string' ? entry.label.trim().slice(0, 80) : ''
		list.push({ id, label, connected, connectionMode })
	}
	return list
}

/**
 * Minimal tray/menu bar view model consumed by macOS Swift helper, Windows PowerShell
 * NotifyIcon helper, CLI status output, and unit tests.
 */
export function buildTrayModel(snapshot = {}, { locale = 'en' } = {}) {
	const lang = normalizeTrayLocale(locale)
	const t = COPY[lang]
	const lifecycle = snapshot.lifecycle ?? {}
	const plugin = snapshot.plugin ?? {}
	const dshRunning = Boolean(snapshot.dshRunning)
	const state = lifecycle.state ?? (dshRunning ? DAEMON_STATES.RUNNING : DAEMON_STATES.STOPPED)
	const pluginHealthy = Boolean(plugin.healthy)

	const pairedDevices = normalizePairedDevices(snapshot)
	const onlineCount = pairedDevices.filter(d => d.connected).length

	let tone = 'stopped'
	let badge = '○'
	if (state === DAEMON_STATES.STOPPING) {
		tone = 'stopped'
		badge = '○'
	} else if (state === DAEMON_STATES.CIRCUIT_OPEN) {
		tone = 'error'
		badge = '!'
	} else if (state === DAEMON_STATES.CRASHED_BACKOFF || state === DAEMON_STATES.STARTING_DSH) {
		tone = 'restarting'
		badge = '↻'
	} else if (dshRunning && pluginHealthy) {
		tone = 'online'
		badge = '●'
	} else if (dshRunning) {
		tone = 'degraded'
		badge = '◐'
	} else if (onlineCount > 0) {
		tone = 'online'
		badge = '●'
	}

	const summaryText = t.summary(pairedDevices.length, onlineCount)
	const items = [
		{ id: 'paired-devices-header', kind: 'header', label: t.pairedDevicesHeader, enabled: false },
	]

	if (pairedDevices.length === 0) {
		items.push({ id: 'no-devices', kind: 'empty', label: t.noDevices, enabled: false })
	} else {
		for (const dev of pairedDevices) {
			const statusText = dev.connectionMode === 'lan'
				? t.statusLan
				: (dev.connectionMode === 'relay' ? t.statusRelay : t.statusOffline)
			items.push({
				id: `device-${dev.id}`,
				kind: 'device',
				label: dev.label || t.deviceFallback,
				connected: dev.connected,
				connectionMode: dev.connectionMode,
				statusText,
				enabled: false,
			})
		}
	}

	items.push({ id: 'sep-1', separator: true })
	items.push({
		id: 'toggle-autostart',
		kind: 'switch',
		label: t.launchAtLogin,
		action: 'toggle-autostart',
		checked: Boolean(snapshot.autostartEnabled),
		enabled: state !== DAEMON_STATES.STOPPING,
	})

	return {
		locale: lang,
		title: t.appTitle,
		tone,
		badge,
		statusText: summaryText,
		pluginText: summaryText,
		tooltip: `${t.appTitle} — ${summaryText}`,
		items,
	}
}

export function renderTrayStatusText(model) {
	const lines = [`${model.title}: ${model.badge} ${model.statusText}`]
	for (const item of model.items ?? []) {
		if (item.kind === 'device') {
			const dot = item.connectionMode === 'lan' ? '●' : (item.connectionMode === 'relay' ? '◐' : '○')
			lines.push(`  ${dot} ${item.label} (${item.statusText})`)
		} else if (item.kind === 'empty') {
			lines.push(`  ${item.label}`)
		}
	}
	return lines.join('\n')
}
