import React, { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeHost } from './bridge.js'
import { sub, title, btn, card } from './styles.js'

const clientVersion = __NARWAL_CLIENT_VERSION__

/**
 * 更新区：当前版本、自动检查开关、检查结果，以及「检查 / 立即更新」。
 *
 * 这里只承担**检查与引导**：插件不会自动安装任何版本。
 * - 候选只需要换运行时代码时，「立即更新」就地热切换；
 * - 候选需要整包更新时，只提示目标版本并请用户去 DSH 插件管理里安装；
 * - 已安装但进程还在跑旧引导 → 提示重启 DSH；前端 shell 还是旧的 → 提示刷新界面。
 */
/*
 * 「动作被明确拒绝」的具体原因。
 *
 * `errorCode` 是唯一稳定的来源：POST 直接把它放进响应，同时也落进 `update.json`
 * 由随后的 GET 带回来，两条路径的文案因此永远一致。以前面板只把 HTTP 非 2xx
 * 折成一个 `failed` 布尔，跟着被当成「桥离线」，409 的具体原因永远显示不出来。
 */
const ACTION_REASONS = {
	manual: 'updateActionManual',
	'host-managed': 'updateActionHostManaged',
	'locked-by-config': 'updateAutoLocked',
	'state-unwritable': 'updateActionStateUnwritable',
	'in-progress': 'updateActionInProgress',
	'restart-required': 'updateRestart',
	'up-to-date': 'updateUpToDate',
	'no-candidate': 'updateActionSource',
	integrity: 'updateActionSource',
	'untrusted-archive': 'updateActionSource',
	'download-failed': 'updateActionSource',
	'too-large': 'updateActionSource',
	rejected: 'updateActionSource',
	unavailable: 'updateActionSource',
	/* 202 没能发出去、事务在启动前就放弃：这一版一次都没试过，重试有意义。 */
	'start-aborted': 'updateActionNotStarted',
	rollback: 'updateRolledBack',
	'restore-failed': 'updateRestoreFailed',
}

/** @returns 该失败码对应的文案；不认识的码交给状态文案兜底。 */
function actionReason(t, code) {
	if (typeof code !== 'string') return undefined
	if (Object.hasOwn(ACTION_REASONS, code)) return t(ACTION_REASONS[code])
	/* 控制器的来源失效码是 `source-<渠道>`：渠道名会变，按前缀认，别为每一条加表项。 */
	if (code.startsWith('source-')) return t('updateActionSource')
	if (code === 'check-failed') return t('updateFailed')
	return undefined
}

export function UpdateSection({ port, t }) {
	const [state, setState] = useState(null)
	const [busy, setBusy] = useState(false)
	/*
	 * 桥自身不可达。**只有传输层失败**才置位：HTTP 409/503 是桥在回答，说明它
	 * 此刻可达，那是「动作被拒绝」而不是断线。把两者混成一个布尔，曾经让 409
	 * 也被说成「Narwal Server 无法连接」，具体原因被永久挡住。
	 */
	const [bridgeDown, setBridgeDown] = useState(false)
	/* 最近一次动作被拒绝的原因：与「轮询拉不到状态」是两件事，文案不能共用一句。 */
	const [actionError, setActionError] = useState(null)
	const stopRef = useRef(false)
	const pollToken = useRef(0)
	const postRef = useRef(null)
	const base = `http://${bridgeHost}:${port}`

	const load = useCallback(async () => {
		if (stopRef.current || postRef.current) return
		const token = ++pollToken.current
		try {
			const res = await fetch(`${base}/plugin-update`)
			if (!res.ok) throw new Error(String(res.status))
			const body = await res.json()
			if (token === pollToken.current) {
				setState(body)
				setBridgeDown(false)
				/*
				 * 状态已经离开失败区间（例如后来检查成 up-to-date，或新的切换正在跑）：
				 * 上一次动作的拒绝原因不再适用于当下，别再让它压着正常文案。
				 */
				const failing = body?.status === 'failed' || body?.status === 'rolled-back' ||
					body?.status === 'restore-failed'
				setActionError(previous => (failing ? previous : null))
			}
		} catch {
			/* 连状态都拉不到：这才是桥离线。 */
			if (token === pollToken.current) setBridgeDown(true)
		}
	}, [base])

	useEffect(() => {
		stopRef.current = false
		setBusy(false)
		void load()
		const timer = setInterval(load, 5000)
		return () => {
			stopRef.current = true
			pollToken.current++
			postRef.current = null
			clearInterval(timer)
		}
	}, [load])

	const post = useCallback(async (payload) => {
		if (stopRef.current || postRef.current) return
		// Pre-action polls must not overwrite an action's result or report a stale outage.
		const token = ++pollToken.current
		postRef.current = token
		setBusy(true)
		setActionError(null)
		try {
			const res = await fetch(`${base}/plugin-update`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload),
			})
			const body = await res.json().catch(() => null)
			if (postRef.current !== token) return
			/* 桥回了话，哪怕是否定的：它此刻可达。 */
			setBridgeDown(false)
			if (body?.state) setState(body.state)
			/*
			 * 失败要**留住原因**：整包候选（409 manual）、写不进状态（503）、
			 * 下载/校验失败（409 + errorCode）都是「动作被明确拒绝」，不是网络断线。
			 * 原因在这里立刻记下，不必等随后的 GET —— 那一次可能很慢、也可能失败。
			 */
			if (!res.ok && res.status !== 202) setActionError(body?.error ?? null)
		} catch {
			/* 请求根本没到桥：这才是「桥离线」。 */
			if (postRef.current === token) setBridgeDown(true)
		} finally {
			if (postRef.current === token) {
				postRef.current = null
				setBusy(false)
				void load()
			}
		}
	}, [base, load])

	/*
	 * 版本块必须常驻：状态拿不到（桥刚起、正在重启或网络断了）时，
	 * 用这份 bundle 自带的打包版本兜底，绝不让整块消失。
	 *
	 * `bridgeDown` 必须**看当下这次拉取**，不能只在「一次都没成功过」时成立：
	 * 先成功显示、随后桥断开（重启 DSH、进程退出）时，旧状态会一直留在
	 * `state` 里，面板就会继续露出可点的「立即更新 / 立即检查 / 开关」。
	 *
	 * 它只由传输层失败置位：HTTP 409/503 是桥在回答，属于「动作被拒绝」。
	 */
	const offline = bridgeDown
	const unreachable = offline && !state
	const version = state?.activeVersion ?? state?.bundleVersion ?? clientVersion ?? ''
	const status = unreachable ? 'unreachable' : state?.status
	const hostManaged = state?.hostManaged === true || status === 'host-managed'
	// Disk alone says nothing about activation. Only compare the installed package's
	// client version once the Host has loaded that same bootstrap (overlay or not).
	const installed = state?.installedVersion
	const staleInterface = Boolean(clientVersion && installed) &&
		state.bundleVersion === installed && installed !== clientVersion
	const candidate = state?.candidateVersion ?? state?.manualVersion
	const notes = {
		checking: t('updateChecking'),
		'up-to-date': t('updateUpToDate'),
		available: t('updateAvailable').replace('{version}', candidate || ''),
		manual: t('updateManual').replace('{version}', candidate || ''),
		'host-managed': t('updateHostManaged'),
		updating: t('updateUpdating'),
		updated: t('updateUpdated').replace('{version}', state?.stagedVersion || version),
		'restart-required': t('updateRestart'),
		'refresh-ui': t('updateRefresh'),
		failed: t('updateFailed'),
		unreachable: t('updateFailed'),
		'rolled-back': t('updateRolledBack'),
		'restore-failed': t('updateRestoreFailed'),
	}
	let note = notes[status] ?? ''
	/*
	 * 具体失败压过状态摘要，桥离线又压过一切。
	 *
	 * 顺序不能反：先说出「为什么没成」（`errorCode` 来自 POST 或随后的 GET，
	 * 两条路径同一个值），再说「连不上桥」。以前 409 也被折成离线，具体的
	 * integrity/整包/写失败原因永远显示不出来。
	 */
	const detail = actionReason(t, actionError ?? state?.errorCode)
	if (detail) note = detail
	/*
	 * 桥确实断了时也要说，但**放在具体失败之后**：用户先要知道「为什么没成」
	 * （完整性、整包、来源），再知道「此刻连不上」。反过来就只剩一句断线，
	 * 409 的确切原因被永久挡住——这正是复核复现的那个 bug。
	 */
	if (offline) note = detail ? `${detail} ${t('updateBridgeOffline')}` : t('updateBridgeOffline')
	// The stale-shell hint outranks routine status, not action failures, restart or offline.
	const failing = status === 'failed' || status === 'rolled-back' || status === 'restore-failed'
	if (staleInterface && !failing && !detail && status !== 'restart-required' && !offline) note = t('updateRefresh')
	const sourceFailed = !offline && failing
	const tone = offline || sourceFailed
		? '#e5484d' : status === 'available' || status === 'manual' || status === 'restart-required' ? '#b7791f' : undefined
	const working = busy || status === 'checking' || status === 'updating'
	/* 只有「只需换运行时」的候选才给安装动作；整包候选只给指引。 */
	const canApply = status === 'available'
	/*
	 * 「动作是否可写」与「桥是否在线」是两件事：
	 * - `writeLocked`：桥离线，或发布渠道明确判成失败（`status: failed`）——
	 *   此时检查与更新都会立刻重蹈同一次失败，必须禁用；
	 * - 开关额外受 `autoUpdateLocked`（Cordis 显式配置）约束，那是「可写」而不是
	 *   「可达」的问题。
	 *
	 * `start-aborted` 是例外：那一版一次都没被尝试，重试完全合理，不能锁死。
	 */
	const retryable = state?.errorCode === 'start-aborted'
	const writeLocked = offline || (status === 'failed' && !retryable) || status === 'restore-failed'
	const toggleLocked = writeLocked || state?.autoUpdateLocked === true

	const showLegacyControls = Boolean(state) ? !hostManaged : offline

	return React.createElement('section', { style: { marginTop: 24 }, 'aria-label': t('updateTitle') },
		React.createElement('div', { style: title }, t('updateTitle')),
		React.createElement('div', { style: { ...card, padding: 16, marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 } },
			React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
				React.createElement('span', { style: sub }, `${t('updateCurrent')} ${version || '—'}`),
				clientVersion ? React.createElement('span', { style: sub }, `${t('updateClientVersion')} ${clientVersion}`) : null,
				installed && installed !== version
					? React.createElement('span', { style: sub }, `${t('updateInstalledVersion')} ${installed}`) : null,
				React.createElement('span', { style: { ...sub, color: tone } }, note)),
			showLegacyControls ? React.createElement('label', { style: { ...sub, display: 'flex', alignItems: 'center', gap: 8, cursor: toggleLocked ? 'default' : 'pointer' } },
				React.createElement('input', {
					type: 'checkbox',
					checked: state?.autoUpdate === true,
					disabled: busy || toggleLocked,
					onChange: (event) => { void post({ action: 'set-auto', enabled: event.target.checked }) },
				}),
				t('updateAuto')) : null,
			showLegacyControls && state?.autoUpdateLocked ? React.createElement('div', { style: sub }, t('updateAutoLocked')) : null,
			showLegacyControls ? React.createElement('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
				React.createElement('button', {
					type: 'button', style: btn, disabled: working || writeLocked,
					onClick: () => { void post({ action: 'check' }) },
				}, t('updateCheck')),
				canApply ? React.createElement('button', {
					type: 'button', style: btn, disabled: working || writeLocked,
					onClick: () => { void post({ action: 'apply' }) },
				}, t('updateApply')) : null) : null))
}
