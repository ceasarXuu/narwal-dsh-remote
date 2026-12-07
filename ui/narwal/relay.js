import React, { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeHost } from './bridge.js'
import { border, sub, title, btn, btnDanger, card } from './styles.js'

const formatBytes = (bytes, t) => {
	if (bytes === null || bytes === undefined) return t('relayQuotaUnreadable')
	if (!(bytes >= 0)) return t('relayQuotaUnreadable')
	const mb = bytes / 1_000_000
	return mb > 0 && mb < 0.01 ? `<0.01 MB` : `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(mb)} MB`
}

const quotaLabel = (quota, t) => {
	if (!quota) return t('relayQuotaUnknown')
	const map = {
		reachable: t('relayQuotaReachable'), quota_exhausted: t('relayQuotaExhausted'),
		expired: t('relayQuotaExpired'), rate_limited: t('relayQuotaRateLimited'), unavailable: t('relayQuotaUnknown'),
		provisioning: t('relayQuotaProvisioning'), waiting: t('relayQuotaProvisioning'), role_in_use: t('relayQuotaRoleInUse'),
	}
	return map[quota.state] ?? t('relayQuotaUnknown')
}

function Row(props) {
	return React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', flexWrap: 'wrap' } }, props.children)
}

function Switch({ checked, onChange, label, disabled }) {
	return React.createElement('label', { style: { ...sub, display: 'inline-flex', alignItems: 'center', gap: 8, cursor: disabled ? 'default' : 'pointer' } },
		React.createElement('input', { type: 'checkbox', checked: checked === true, disabled: disabled === true,
			onChange: event => onChange(event.target.checked) }),
		label)
}

function InviteForm({ t, onAction, busy }) {
	const [invite, setInvite] = useState('')
	const submit = async event => {
		event.preventDefault()
		if (!invite.trim()) return
		const done = await onAction({ action: 'redeem', invite: invite.trim() })
		if (done) setInvite('')
	}
	return React.createElement('form', { onSubmit: submit, style: { display: 'flex', gap: 8, margin: '8px 0', flexWrap: 'wrap' } },
		React.createElement('input', {
			type: 'password', value: invite, autoComplete: 'off', placeholder: t('relayInvitePlaceholder'),
			'aria-label': t('relayInvitePlaceholder'), onChange: event => setInvite(event.target.value),
			style: { ...btn, flex: 1, minWidth: 180 },
		}),
		React.createElement('button', { type: 'submit', style: btn, disabled: busy || !invite.trim() }, t('relayRedeem')))
}

/** 中继设置区：总开关、邀请码兑换、额度与每台设备的开关。 */
export function RelaySection({ port, t }) {
	const [relay, setRelay] = useState(null)
	const [busy, setBusy] = useState(false)
	const [failed, setFailed] = useState(null)
	const stopRef = useRef(false)
	const base = `http://${bridgeHost}:${port}`

	const refresh = useCallback(async () => {
		try {
			const response = await fetch(`${base}/relay-access`)
			const body = await response.json()
			if (!stopRef.current) { setRelay(body); if (body?.ok) setFailed(null) }
		} catch {
			if (!stopRef.current) setRelay(null)
		}
	}, [base])

	useEffect(() => {
		stopRef.current = false
		void refresh()
		const timer = setInterval(refresh, 5_000)
		return () => { stopRef.current = true; clearInterval(timer) }
	}, [refresh])

	const act = useCallback(async payload => {
		setBusy(true)
		try {
			const response = await fetch(`${base}/relay-access`, {
				method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
			})
			const body = await response.json().catch(() => null)
			if (!response.ok || body?.ok === false) {
				setFailed(body?.error ?? 'failed')
				return false
			}
			setRelay(body)
			setFailed(null)
			return true
		} catch {
			setFailed('failed')
			return false
		} finally { setBusy(false) }
	}, [base])

	if (relay === null) return React.createElement('section', { style: { marginTop: 24 }, 'aria-label': t('relayTitle') },
		React.createElement('div', { style: title }, t('relayTitle')),
		React.createElement('div', { style: { ...card, ...sub, padding: 16 } }, t('unavailable')))
	if (relay.ok === false) return React.createElement('section', { style: { marginTop: 24 }, 'aria-label': t('relayTitle') },
		React.createElement('div', { style: title }, t('relayTitle')),
		React.createElement('div', { style: { ...card, ...sub, padding: 16 } }, t('relayUnavailable')))
	const account = relay.account
	const quota = relay.quota
	const devices = Array.isArray(relay.devices) ? relay.devices : []
	return React.createElement('section', { style: { marginTop: 24 }, 'aria-label': t('relayTitle') },
		React.createElement('div', { style: title }, t('relayTitle')),
		React.createElement('div', { style: { ...sub, margin: '3px 0 10px' } }, t('relayDesc')),
		React.createElement('div', { style: { ...card, padding: 16 } },
			React.createElement(Row, null,
				React.createElement(Switch, { checked: relay.enabled, disabled: busy, label: t('relayMaster'),
					onChange: value => void act({ action: 'enabled', value }) }),
				account ? React.createElement('span', { style: sub }, account.origin) : null),
			!account
				? React.createElement(InviteForm, { t, onAction: act, busy })
				: React.createElement(Row, null,
					React.createElement(Switch, { checked: relay.defaultAllowRelay, disabled: busy, label: t('relayDefaultNew'),
						onChange: value => void act({ action: 'default-allow', value }) }),
					React.createElement('span', { style: sub }, t('relayBound'))),
			React.createElement(Row, null,
				React.createElement('span', { style: sub }, `${t('relayQuota')} ${quotaLabel(quota, t)}`),
				quota ? React.createElement('span', { style: sub }, `${t('relayQuotaAvailable')} ${formatBytes(quota.availableBytes, t)}`) : null,
				quota && quota.expiresAt ? React.createElement('span', { style: sub }, `${t('relayExpires')} ${new Date(quota.expiresAt).toLocaleDateString()}`) : null),
			account ? React.createElement(Row, null,
				React.createElement('button', { type: 'button', style: btn, disabled: busy, onClick: () => void act({ action: 'rotate-account' }) }, t('relayRotateAccount')),
				React.createElement('button', { type: 'button', style: btn, disabled: busy, onClick: () => void act({ action: 'rotate-desktop' }) }, t('relayRotateDesktop'))) : null,
			relay.pending?.length
				? React.createElement('div', { style: { marginTop: 8 } },
					React.createElement('div', { style: sub }, t('relayPending')),
					relay.pending.map(op => React.createElement(Row, { key: op.operationId },
						React.createElement('code', { style: { ...sub, fontSize: 11 } }, `${op.kind} · ${op.operationId.slice(0, 8)}`),
						React.createElement('button', { type: 'button', style: btn, disabled: busy,
							onClick: () => void act({ action: 'reconcile', operationId: op.operationId }) }, t('relayReconcile')))))
				: null,
			devices.length
				? React.createElement('div', { style: { marginTop: 8, borderTop: border } },
					devices.map(device => React.createElement('div', { key: device.id, style: { borderBottom: border, padding: '4px 0' } },
						React.createElement(Row, null,
							React.createElement('span', { style: { flex: 1, minWidth: 120 } }, device.label),
							React.createElement(Switch, { checked: device.allowRelay, disabled: busy, label: t('relayDeviceAllow'),
								onChange: value => void act({ action: 'device-allow', id: device.id, allow: value }) }),
							React.createElement('span', { style: sub }, routeLabel(device, relay, t))),
						device.route
							? React.createElement('div', { style: { ...sub, padding: '2px 0 8px 2px' } },
								React.createElement('button', { type: 'button', style: btn, disabled: busy,
									onClick: () => void act({ action: 'rotate-route', id: device.id }) }, t('relayRotateRoute')))
							: null)))
				: React.createElement('div', { style: { ...sub, marginTop: 8 } }, t('relayNoDevices'))),
		failed ? React.createElement('div', { style: { ...sub, color: '#e5484d', marginTop: 10 } }, failed === 'failed' ? t('failed') : failed) : null)
}

function routeLabel(device, relay, t) {
	// 本地开关未打开时即使服务端路线仍 active，也不展示成「中继已启用」。
	if (relay.enabled !== true || device.allowRelay !== true) return t('relayRouteOff')
	if (device.route) {
		const state = device.route.remoteState === 'active' ? t('relayRouteActive') : device.route.remoteState === 'paused' ? t('relayRoutePaused') : t('relayRouteInactive')
		return `${state}${device.reachability ? ` · ${device.reachability}` : ''}`
	}
	if (device.legacy) return t('relayRouteLegacy')
	return device.allowRelay ? t('relayRouteUnconfigured') : t('relayRouteOff')
}
