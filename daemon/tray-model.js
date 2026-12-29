import { DAEMON_STATES } from './lifecycle.js'

const COPY = {
	zh: {
		appTitle: 'Narwal',
		purposeHint: '可在手机端远程唤起已退出的 DeepSeek Harness',
		pairedDevicesHeader: '已配对设备',
		noDevices: '暂无已配对设备',
		statusLan: '已连接',
		statusRelay: '中继',
		statusOffline: '离线',
		launchAtLogin: '开机自启',
		preventSleepOnAc: '插电时防止休眠',
		wakeFromSleep: '睡眠唤醒',
		deviceFallback: '未命名设备',
		checkPluginUpdate: '检查插件更新',
		checkingUpdate: '正在检查更新…',
		updateAvailable: (_, to) => `更新至 v${to} 并重启`,
		updatingPlugin: '正在更新插件…',
		updatedTo: (to) => `已更新至 v${to}`,
		updateFailedRetry: '更新失败（点击重试）',
		checkFailedRetry: '检查失败（点击重试）',
		summary: (total, online) => total > 0 ? `已配对 ${total} 台 · ${online} 台在线` : '暂无已配对设备',
		quit: '退出',
	},
	'zh-Hant': {
		appTitle: 'Narwal',
		purposeHint: '可在手機端遠端喚起已退出的 DeepSeek Harness',
		pairedDevicesHeader: '已配對裝置',
		noDevices: '尚無已配對裝置',
		statusLan: '已連線',
		statusRelay: '中繼',
		statusOffline: '離線',
		launchAtLogin: '開機自動啟動',
		preventSleepOnAc: '插電時防止休眠',
		wakeFromSleep: '睡眠喚醒',
		deviceFallback: '未命名裝置',
		checkPluginUpdate: '檢查外掛更新',
		checkingUpdate: '正在檢查更新…',
		updateAvailable: (_, to) => `更新至 v${to} 並重啟`,
		updatingPlugin: '正在更新外掛…',
		updatedTo: (to) => `已更新至 v${to}`,
		updateFailedRetry: '更新失敗（點擊重試）',
		checkFailedRetry: '檢查失敗（點擊重試）',
		summary: (total, online) => total > 0 ? `已配對 ${total} 台 · ${online} 台在線` : '尚無已配對裝置',
		quit: '結束',
	},
	en: {
		appTitle: 'Narwal',
		purposeHint: 'Remotely wake DeepSeek Harness from your phone when closed',
		pairedDevicesHeader: 'Paired Devices',
		noDevices: 'No paired devices',
		statusLan: 'Connected',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Launch at Login',
		preventSleepOnAc: 'Prevent Sleep on Power',
		wakeFromSleep: 'Wake from Sleep',
		deviceFallback: 'Unnamed Device',
		checkPluginUpdate: 'Check for Plugin Updates',
		checkingUpdate: 'Checking for Updates…',
		updateAvailable: (_, to) => `Update to v${to} & Restart`,
		updatingPlugin: 'Updating Plugin…',
		updatedTo: (to) => `Updated to v${to}`,
		updateFailedRetry: 'Update Failed (Retry)',
		checkFailedRetry: 'Check Failed (Retry)',
		summary: (total, online) => total > 0 ? `${total} paired · ${online} online` : 'No paired devices',
		quit: 'Quit',
	},
	ja: {
		appTitle: 'Narwal',
		purposeHint: '終了した DeepSeek Harness をスマホから遠隔起動できます',
		pairedDevicesHeader: 'ペアリング済みデバイス',
		noDevices: 'ペアリング済みデバイスなし',
		statusLan: '接続中',
		statusRelay: 'リレー',
		statusOffline: 'オフライン',
		launchAtLogin: 'ログイン時に起動',
		preventSleepOnAc: '電源接続時はスリープしない',
		wakeFromSleep: 'スリープ復帰',
		deviceFallback: '名称未設定デバイス',
		checkPluginUpdate: 'プラグインの更新を確認',
		checkingUpdate: '更新を確認中…',
		updateAvailable: (_, to) => `v${to} に更新して再起動`,
		updatingPlugin: 'プラグインを更新中…',
		updatedTo: (to) => `v${to} に更新済み`,
		updateFailedRetry: '更新失敗（再試行）',
		checkFailedRetry: '確認失敗（再試行）',
		summary: (total, online) => total > 0 ? `${total} 台ペアリング済み · ${online} 台オンライン` : 'ペアリング済みデバイスなし',
		quit: '終了',
	},
	ko: {
		appTitle: 'Narwal',
		purposeHint: '종료된 DeepSeek Harness를 휴대폰에서 원격으로 켤 수 있습니다',
		pairedDevicesHeader: '페어링된 기기',
		noDevices: '페어링된 기기 없음',
		statusLan: '연결됨',
		statusRelay: '릴레이',
		statusOffline: '오프라인',
		launchAtLogin: '로그인 시 자동 실행',
		preventSleepOnAc: '전원 연결 시 잠자기 방지',
		wakeFromSleep: '절전 해제 깨우기',
		deviceFallback: '이름 없는 기기',
		checkPluginUpdate: '플러그인 업데이트 확인',
		checkingUpdate: '업데이트 확인 중…',
		updateAvailable: (_, to) => `v${to}(으)로 업데이트 후 재시작`,
		updatingPlugin: '플러그인 업데이트 중…',
		updatedTo: (to) => `v${to}(으)로 업데이트됨`,
		updateFailedRetry: '업데이트 실패 (다시 시도)',
		checkFailedRetry: '확인 실패 (다시 시도)',
		summary: (total, online) => total > 0 ? `페어링됨 ${total}대 · 온라인 ${online}대` : '페어링된 기기 없음',
		quit: '종료',
	},
	de: {
		appTitle: 'Narwal',
		purposeHint: 'DeepSeek Harness bei Bedarf per Handy aus der Ferne starten',
		pairedDevicesHeader: 'Gekoppelte Geräte',
		noDevices: 'Keine gekoppelten Geräte',
		statusLan: 'Verbunden',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Bei Anmeldung starten',
		preventSleepOnAc: 'Ruhezustand am Netzteil verhindern',
		wakeFromSleep: 'Aus Ruhezustand wecken',
		deviceFallback: 'Unbenanntes Gerät',
		checkPluginUpdate: 'Nach Plugin-Updates suchen',
		checkingUpdate: 'Suche nach Updates…',
		updateAvailable: (_, to) => `Auf v${to} aktualisieren & neu starten`,
		updatingPlugin: 'Plugin wird aktualisiert…',
		updatedTo: (to) => `Auf v${to} aktualisiert`,
		updateFailedRetry: 'Update fehlgeschlagen (Erneut versuchen)',
		checkFailedRetry: 'Prüfung fehlgeschlagen (Erneut versuchen)',
		summary: (total, online) => total > 0 ? `${total} gekoppelt · ${online} online` : 'Keine gekoppelten Geräte',
		quit: 'Beenden',
	},
	es: {
		appTitle: 'Narwal',
		purposeHint: 'Inicia DeepSeek Harness desde tu teléfono cuando esté cerrado',
		pairedDevicesHeader: 'Dispositivos vinculados',
		noDevices: 'Sin dispositivos vinculados',
		statusLan: 'Conectado',
		statusRelay: 'Retransmisión',
		statusOffline: 'Desconectado',
		launchAtLogin: 'Iniciar al iniciar sesión',
		preventSleepOnAc: 'Evitar suspensión con corriente',
		wakeFromSleep: 'Activar tras suspensión',
		deviceFallback: 'Dispositivo sin nombre',
		checkPluginUpdate: 'Buscar actualizaciones del plugin',
		checkingUpdate: 'Buscando actualizaciones…',
		updateAvailable: (_, to) => `Actualizar a v${to} y reiniciar`,
		updatingPlugin: 'Actualizando plugin…',
		updatedTo: (to) => `Actualizado a v${to}`,
		updateFailedRetry: 'Error al actualizar (Reintentar)',
		checkFailedRetry: 'Error al comprobar (Reintentar)',
		summary: (total, online) => total > 0 ? `${total} vinculados · ${online} en línea` : 'Sin dispositivos vinculados',
		quit: 'Salir',
	},
	fr: {
		appTitle: 'Narwal',
		purposeHint: 'Réveille DeepSeek Harness à distance depuis votre téléphone',
		pairedDevicesHeader: 'Appareils jumelés',
		noDevices: 'Aucun appareil jumelé',
		statusLan: 'Connecté',
		statusRelay: 'Relais',
		statusOffline: 'Hors ligne',
		launchAtLogin: 'Lancer à l’ouverture de session',
		preventSleepOnAc: 'Empêcher la veille sur secteur',
		wakeFromSleep: 'Réveil après veille',
		deviceFallback: 'Appareil sans nom',
		checkPluginUpdate: 'Rechercher des mises à jour du plugin',
		checkingUpdate: 'Recherche de mises à jour…',
		updateAvailable: (_, to) => `Mettre à jour vers v${to} et redémarrer`,
		updatingPlugin: 'Mise à jour du plugin…',
		updatedTo: (to) => `Mis à jour vers v${to}`,
		updateFailedRetry: 'Échec de la mise à jour (Réessayer)',
		checkFailedRetry: 'Échec de la vérification (Réessayer)',
		summary: (total, online) => total > 0 ? `${total} jumelés · ${online} en ligne` : 'Aucun appareil jumelé',
		quit: 'Quitter',
	},
	pt: {
		appTitle: 'Narwal',
		purposeHint: 'Ative o DeepSeek Harness pelo celular mesmo quando fechado',
		pairedDevicesHeader: 'Dispositivos emparelhados',
		noDevices: 'Nenhum dispositivo emparelhado',
		statusLan: 'Conectado',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Iniciar ao fazer login',
		preventSleepOnAc: 'Evitar suspensão na energia',
		wakeFromSleep: 'Despertar da suspensão',
		deviceFallback: 'Dispositivo sem nome',
		checkPluginUpdate: 'Verificar atualizações do plugin',
		checkingUpdate: 'Verificando atualizações…',
		updateAvailable: (_, to) => `Atualizar para v${to} e reiniciar`,
		updatingPlugin: 'Atualizando plugin…',
		updatedTo: (to) => `Atualizado para v${to}`,
		updateFailedRetry: 'Falha ao atualizar (Tentar novamente)',
		checkFailedRetry: 'Falha ao verificar (Tentar novamente)',
		summary: (total, online) => total > 0 ? `${total} emparelhados · ${online} online` : 'Nenhum dispositivo emparelhado',
		quit: 'Sair',
	},
	ru: {
		appTitle: 'Narwal',
		purposeHint: 'Удалённо запускает закрытый DeepSeek Harness с телефона',
		pairedDevicesHeader: 'Сопряжённые устройства',
		noDevices: 'Нет сопряжённых устройств',
		statusLan: 'Подключено',
		statusRelay: 'Реле',
		statusOffline: 'Не в сети',
		launchAtLogin: 'Запускать при входе',
		preventSleepOnAc: 'Не усыплять от сети',
		wakeFromSleep: 'Пробуждение после сна',
		deviceFallback: 'Устройство без имени',
		checkPluginUpdate: 'Проверить обновления плагина',
		checkingUpdate: 'Проверка обновлений…',
		updateAvailable: (_, to) => `Обновить до v${to} и перезапустить`,
		updatingPlugin: 'Обновление плагина…',
		updatedTo: (to) => `Обновлено до v${to}`,
		updateFailedRetry: 'Ошибка обновления (Повторить)',
		checkFailedRetry: 'Ошибка проверки (Повторить)',
		summary: (total, online) => total > 0 ? `Сопряжено: ${total} · в сети: ${online}` : 'Нет сопряжённых устройств',
		quit: 'Выйти',
	},
	it: {
		appTitle: 'Narwal',
		purposeHint: 'Avvia da remoto DeepSeek Harness dal telefono quando è chiuso',
		pairedDevicesHeader: 'Dispositivi associati',
		noDevices: 'Nessun dispositivo associato',
		statusLan: 'Connesso',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Avvia all’accesso',
		preventSleepOnAc: 'Impedisci stop con alimentazione',
		wakeFromSleep: 'Risveglio dallo stop',
		deviceFallback: 'Dispositivo senza nome',
		checkPluginUpdate: 'Controlla aggiornamenti plugin',
		checkingUpdate: 'Controllo aggiornamenti…',
		updateAvailable: (_, to) => `Aggiorna a v${to} e riavvia`,
		updatingPlugin: 'Aggiornamento plugin…',
		updatedTo: (to) => `Aggiornato a v${to}`,
		updateFailedRetry: 'Aggiornamento non riuscito (Riprova)',
		checkFailedRetry: 'Controllo non riuscito (Riprova)',
		summary: (total, online) => total > 0 ? `${total} associati · ${online} online` : 'Nessun dispositivo associato',
		quit: 'Esci',
	},
	nl: {
		appTitle: 'Narwal',
		purposeHint: 'Start gesloten DeepSeek Harness op afstand vanaf je telefoon',
		pairedDevicesHeader: 'Gekoppelde apparaten',
		noDevices: 'Geen gekoppelde apparaten',
		statusLan: 'Verbonden',
		statusRelay: 'Relay',
		statusOffline: 'Offline',
		launchAtLogin: 'Starten bij inloggen',
		preventSleepOnAc: 'Sluimerstand op netstroom voorkomen',
		wakeFromSleep: 'Ontwaken uit sluimerstand',
		deviceFallback: 'Naamloos apparaat',
		checkPluginUpdate: 'Controleren op plug-inupdates',
		checkingUpdate: 'Controleren op updates…',
		updateAvailable: (_, to) => `Bijwerken naar v${to} en herstarten`,
		updatingPlugin: 'Plug-in bijwerken…',
		updatedTo: (to) => `Bijgewerkt naar v${to}`,
		updateFailedRetry: 'Update mislukt (Opnieuw proberen)',
		checkFailedRetry: 'Controle mislukt (Opnieuw proberen)',
		summary: (total, online) => total > 0 ? `${total} gekoppeld · ${online} online` : 'Geen gekoppelde apparaten',
		quit: 'Stoppen',
	},
	ar: {
		appTitle: 'Narwal',
		purposeHint: 'يوقظ DeepSeek Harness عن بُعد من هاتفك عند إغلاقه',
		pairedDevicesHeader: 'الأجهزة المقترنة',
		noDevices: 'لا توجد أجهزة مقترنة',
		statusLan: 'متصل',
		statusRelay: 'مرحّل',
		statusOffline: 'غير متصل',
		launchAtLogin: 'التشغيل عند تسجيل الدخول',
		preventSleepOnAc: 'منع السكون عند توصيل الطاقة',
		wakeFromSleep: 'الإيقاظ من السكون',
		deviceFallback: 'جهاز بدون اسم',
		checkPluginUpdate: 'التحقق من تحديثات الإضافة',
		checkingUpdate: 'جارٍ التحقق من التحديثات…',
		updateAvailable: (_, to) => `التحديث إلى v${to} وإعادة التشغيل`,
		updatingPlugin: 'جارٍ تحديث الإضافة…',
		updatedTo: (to) => `تم التحديث إلى v${to}`,
		updateFailedRetry: 'فشل التحديث (إعادة المحاولة)',
		checkFailedRetry: 'فشل التحقق (إعادة المحاولة)',
		summary: (total, online) => total > 0 ? `${total} مقترن · ${online} متصل` : 'لا توجد أجهزة مقترنة',
		quit: 'إنهاء',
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
 * Minimal tray/menu bar view model consumed by macOS Swift helper, Windows native/PowerShell
 * NotifyIcon helper, Linux SNI/DBusMenu helper, CLI status output, and unit tests.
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
		{ id: 'purpose-hint', kind: 'hint', label: t.purposeHint, enabled: false },
		{ id: 'sep-0', separator: true },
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
	const updateItem = buildPluginUpdateItem(snapshot.pluginUpdate, t, state)
	if (updateItem) items.push(updateItem)
	items.push({
		id: 'toggle-autostart',
		kind: 'switch',
		label: t.launchAtLogin,
		action: 'toggle-autostart',
		checked: Boolean(snapshot.autostartEnabled),
		enabled: state !== DAEMON_STATES.STOPPING,
	})
	items.push({
		id: 'toggle-prevent-sleep',
		kind: 'switch',
		label: t.preventSleepOnAc,
		action: 'toggle-prevent-sleep',
		checked: snapshot.preventSleepOnAc !== false,
		enabled: state !== DAEMON_STATES.STOPPING,
	})
	items.push({
		id: 'toggle-wake-reconnect',
		kind: 'switch',
		label: t.wakeFromSleep,
		action: 'toggle-wake-reconnect',
		checked: snapshot.wakeReconnectEnabled !== false,
		enabled: state !== DAEMON_STATES.STOPPING,
	})
	items.push({ id: 'sep-quit', separator: true })
	items.push({
		id: 'quit-daemon',
		kind: 'action',
		label: t.quit,
		action: 'quit-daemon',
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

function buildPluginUpdateItem(pluginUpdate, t, daemonState) {
	const u = pluginUpdate && typeof pluginUpdate === 'object' ? pluginUpdate : {}
	const uState = typeof u.state === 'string' ? u.state : 'idle'
	const isStopping = daemonState === DAEMON_STATES.STOPPING
	const hasReadyCandidate = Boolean(u.latestVersion && u.compatible !== false)
	const hasAvailableCandidate = Boolean(u.latestVersion && u.tarballUrl && u.compatible !== false)

	// Show the action button ONLY after the update package has already been pre-downloaded & verified.
	if (uState === 'ready' && hasReadyCandidate) {
		return {
			id: 'plugin-update',
			kind: 'action',
			label: t.updateAvailable(u.currentVersion ?? '?', u.latestVersion ?? '?'),
			action: 'apply-plugin-update',
			enabled: !isStopping,
		}
	}
	if (uState === 'updating') {
		return {
			id: 'plugin-update',
			kind: 'action',
			label: t.updatingPlugin,
			action: null,
			enabled: false,
		}
	}
	const CHECK_ERROR_CODES = new Set(['registry-unavailable', 'invalid-local-manifest'])
	if (uState === 'error' && hasAvailableCandidate && !CHECK_ERROR_CODES.has(u.errorCode)) {
		return {
			id: 'plugin-update',
			kind: 'action',
			label: t.updateFailedRetry,
			action: 'apply-plugin-update',
			enabled: !isStopping,
		}
	}
	// Auto-check and pre-download silently in background; hide row until ready to restart instantly.
	return null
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
