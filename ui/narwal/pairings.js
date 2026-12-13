import React, { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeHost } from './bridge.js'
import { border, sub, title, btn, btnDanger, card } from './styles.js'
import { UpdateSection } from './update.js'

function QrBlock(props) {
	const { token, port, t } = props
	return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: '8px 16px 20px', textAlign: 'center' } },
		React.createElement('img', {
			src: token.protocol === 2
				? `http://${bridgeHost}:${port}/v2/qr.svg?id=${encodeURIComponent(token.id)}`
				: `http://${bridgeHost}:${port}/qr.svg?token=${encodeURIComponent(token.secret)}`,
			alt: 'Narwal pairing QR', width: 176, height: 176,
			style: { width: 176, maxWidth: '100%', height: 'auto', aspectRatio: '1 / 1', boxSizing: 'border-box', imageRendering: 'pixelated', background: '#fff', padding: 8, borderRadius: 10 }
		}),
		React.createElement('div', { style: sub }, t('scanHint')),
		token.expiresAt ? React.createElement('div', { style: sub }, t('codeExpiry')) : null,
		React.createElement('a', {
			href: 'https://apps.apple.com/app/id6834545882?ct=dsh_plugin&mt=8',
			target: '_blank',
			rel: 'noopener noreferrer',
			style: { ...sub, color: 'inherit', textDecoration: 'underline', marginTop: 2 },
		}, t('downloadApp')))
}

function DeviceName(props) {
	const { token, t, onRename } = props
	const [draft, setDraft] = useState(null)
	const name = token.label || token.id
	const commit = () => {
		const next = (draft ?? '').trim()
		setDraft(null)
		if (next && next !== name) onRename(token.id, next)
	}
	if (draft !== null) {
		return React.createElement('input', {
			autoFocus: true, value: draft, maxLength: 24,
			style: { ...title, width: '100%', boxSizing: 'border-box', padding: '1px 6px', margin: '-2px -7px', border: '1px solid var(--dsw-alias-border-l2, #ccc)', borderRadius: 6, background: 'transparent', color: 'inherit', outline: 'none' },
			onChange: (e) => setDraft(e.target.value),
			onBlur: commit,
			onKeyDown: (e) => { if (e.key === 'Enter') commit(); else if (e.key === 'Escape') setDraft(null) }
		})
	}
	return React.createElement('div', { style: { ...title, cursor: 'text', display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%' }, title: t('rename'), onClick: () => setDraft(name) },
		React.createElement('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
		React.createElement('span', { style: { ...sub, fontWeight: 400, flex: 'none' } }, '\u270E'))
}

function LocalWebSharing({ token, onUpdate, t }) {
	const [draft, setDraft] = useState(null)
	const [busy, setBusy] = useState(false)
	const port = Number(draft)
	const change = async (action) => {
		setBusy(true)
		try { if (await onUpdate({ action, id: token.id, ...(action === 'grant' ? { port } : {}) })) setDraft(null) }
		finally { setBusy(false) }
	}
	const style = { display: 'flex', alignItems: 'center', gap: 8, padding: '0 16px 12px 36px', flexWrap: 'wrap' }
	if (token.localWeb) return React.createElement('div', { style },
		React.createElement('span', { style: sub }, `localhost:${token.localWeb.port} · ${t('webUntil')} ${new Date(token.localWeb.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
		React.createElement('button', { type: 'button', style: btn, disabled: busy, onClick: () => void change('revoke') }, t('webRevoke')))
	if (draft === null) return React.createElement('div', { style },
		React.createElement('button', { type: 'button', style: btn, onClick: () => setDraft('') }, t('shareWeb')))
	return React.createElement('form', { style, onSubmit: event => { event.preventDefault(); void change('grant') } },
		React.createElement('label', { style: sub }, t('webPort'), ' ', React.createElement('input', {
			type: 'number', min: 1, max: 65535, required: true, value: draft, autoFocus: true, style: { ...btn, width: 64 },
			onChange: event => setDraft(event.target.value),
		})),
		React.createElement('button', { type: 'submit', style: btn, disabled: busy }, t('webConfirm')),
		React.createElement('button', { type: 'button', style: btn, disabled: busy, onClick: () => setDraft(null) }, t('cancel')))
}

function DeviceRow(props) {
	const { token, online, open, first, port, t, onToggle, onRemove, onRename, onWebUpdate } = props
	return React.createElement('div', { style: first ? null : { borderTop: border } },
		React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', flexWrap: 'wrap' } },
			React.createElement('span', { style: { width: 8, height: 8, borderRadius: 4, flex: 'none', background: online ? '#2f9e5e' : '#c4c4c4' } }),
			React.createElement('div', { style: { flex: '1 1 120px', minWidth: 0 } },
				React.createElement(DeviceName, { token, t, onRename }),
				React.createElement('div', { style: sub },
					online ? t('online') : token.expiresAt ? t('waitingForScan') : t('offline'))),
			React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 'none', marginInlineStart: 'auto' } },
				(token.protocol !== 2 || token.expiresAt) ? React.createElement('button', { style: btn, onClick: onToggle }, open ? t('hideQr') : t('showQr')) : null,
				React.createElement('button', { style: btnDanger, onClick: onRemove }, t('remove')))),
		open && (token.protocol !== 2 || token.expiresAt) ? React.createElement(QrBlock, { token, port, t }) : null,
		Object.hasOwn(token, 'localWeb') ? React.createElement(LocalWebSharing, { token, onUpdate: onWebUpdate, t }) : null)
}

function formatTemplate(template, vars) {
	return String(template ?? '').replace(/\{(\w+)\}/g, (_, key) => vars[key] ?? '')
}

function CompatNotice({ compat, t }) {
	if (!compat) return null
	const degraded = Array.isArray(compat.degradedFeatures) ? compat.degradedFeatures : []
	if (!compat.hostIncompatible && degraded.length === 0) return null
	const current = compat.dshVersion ? `v${compat.dshVersion}` : t('compatVersionUnknown')
	const min = compat.minDshVersion || '0.2.1-rc.1'
	const featureList = degraded.map(name => t(`compatFeature_${name}`) || name).join('、')
	const isCore = compat.hostIncompatible === true
	return React.createElement('div', {
		role: 'status',
		style: {
			...card,
			marginBottom: 16,
			padding: '12px 14px',
			borderColor: isCore ? 'rgba(229, 72, 77, 0.45)' : 'rgba(217, 119, 6, 0.4)',
			background: isCore ? 'rgba(229, 72, 77, 0.08)' : 'rgba(217, 119, 6, 0.08)',
		},
	},
	React.createElement('div', { style: { ...title, color: isCore ? '#e5484d' : 'inherit', marginBottom: 4 } },
		t(isCore ? 'compatCoreTitle' : 'compatDegradedTitle')),
	React.createElement('div', { style: sub },
		formatTemplate(t(isCore ? 'compatCoreDesc' : 'compatDegradedDesc'), { current, min, features: featureList })))
}

function DeviceNameSection({ info, t, onSave }) {
	const [draft, setDraft] = useState(null)
	const [busy, setBusy] = useState(false)
	const [feedback, setFeedback] = useState(null)
	const timerRef = useRef(null)

	useEffect(() => () => { clearTimeout(timerRef.current) }, [])

	if (!info) return null
	const current = info.customDeviceName ?? info.deviceName ?? ''
	const defaultName = info.defaultDeviceName || info.deviceName || ''
	const value = draft ?? current
	const trimmed = value.trim()
	const isCustom = Boolean(info.customDeviceName)
	const effectiveNext = trimmed === '' || trimmed === defaultName ? null : trimmed
	const effectiveCurrent = info.customDeviceName ?? null
	const dirty = draft !== null && effectiveNext !== effectiveCurrent

	const flash = (kind) => {
		clearTimeout(timerRef.current)
		setFeedback(kind)
		if (kind === 'saved' || kind === 'reset') {
			timerRef.current = setTimeout(() => setFeedback(null), 2600)
		}
	}

	const submit = async (nextName, mode) => {
		if (busy) return
		setBusy(true)
		setFeedback(null)
		try {
			const result = await onSave(nextName)
			if (result?.ok) {
				setDraft(null)
				flash(mode)
			} else if (result?.error === 'device-name-too-long') {
				flash('tooLong')
			} else if (result?.error === 'invalid-device-name') {
				flash('invalid')
			} else {
				flash('failed')
			}
		} finally {
			setBusy(false)
		}
	}

	const feedbackText = feedback === 'saved'
		? t('deviceNameSaved')
		: feedback === 'reset'
			? t('deviceNameResetDone')
			: feedback === 'tooLong'
				? t('deviceNameTooLong')
				: feedback === 'invalid'
					? t('deviceNameInvalid')
					: feedback === 'failed'
						? t('failed')
						: null
	const feedbackError = feedback === 'tooLong' || feedback === 'invalid' || feedback === 'failed'

	return React.createElement('section', { style: { marginBottom: 20 }, 'aria-label': t('deviceNameTitle') },
		React.createElement('div', { style: { ...title, marginBottom: 10 } }, t('deviceNameTitle')),
		React.createElement('form', {
			style: { ...card, padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8 },
			onSubmit: event => {
				event.preventDefault()
				if (dirty) void submit(effectiveNext, effectiveNext === null ? 'reset' : 'saved')
			},
		},
		React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
			React.createElement('input', {
				type: 'text',
				value,
				maxLength: 64,
				disabled: busy,
				placeholder: defaultName || t('deviceNamePlaceholder'),
				'aria-label': t('deviceNameTitle'),
				style: {
					flex: '1 1 180px',
					minWidth: 0,
					boxSizing: 'border-box',
					padding: '6px 10px',
					fontSize: 13,
					lineHeight: '18px',
					borderRadius: 6,
					border: '1px solid var(--dsw-alias-border-l2, #ccc)',
					background: 'transparent',
					color: 'inherit',
					outline: 'none',
				},
				onChange: event => {
					setDraft(event.target.value)
					if (feedback) setFeedback(null)
				},
				onKeyDown: event => {
					if (event.key === 'Escape') {
						setDraft(null)
						setFeedback(null)
					}
				},
			}),
			React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: 'none' } },
				React.createElement('button', {
					type: 'submit',
					disabled: busy || !dirty,
					style: busy || !dirty ? { ...btn, opacity: 0.5, cursor: 'default' } : btn,
				}, t('deviceNameSave')),
				isCustom ? React.createElement('button', {
					type: 'button',
					disabled: busy,
					style: busy ? { ...btn, opacity: 0.5, cursor: 'default' } : btn,
					onClick: () => { void submit(null, 'reset') },
				}, t('deviceNameReset')) : null)),
		React.createElement('div', { style: { ...sub, color: feedbackError ? '#e5484d' : feedback ? '#2f9e5e' : sub.color } },
			feedbackText ?? formatTemplate(t('deviceNameHint'), { name: defaultName }))))
}

export function NarwalPairings({ t, port }) {
	const [tokens, setTokens] = useState(null)
	const [maxPairings, setMaxPairings] = useState(null)
	const [online, setOnline] = useState([])
	const [compat, setCompat] = useState(null)
	const [deviceNameInfo, setDeviceNameInfo] = useState(null)
	const [openId, setOpenId] = useState(null)
	const [failed, setFailed] = useState(null)
	const stopRef = useRef(false)
	const secretRef = useRef('')
	const base = `http://${bridgeHost}:${port}`

	const refresh = useCallback(async () => {
		const qs = secretRef.current ? `?token=${encodeURIComponent(secretRef.current)}` : ''
		try {
			const res = await fetch(`${base}/tokens${qs}`)
			if (!res.ok) throw new Error(String(res.status))
			const body = await res.json()
			const list = Array.isArray(body?.tokens) ? body.tokens : []
			secretRef.current = list[0]?.secret ?? ''
			if (stopRef.current) return
			setTokens(list)
			const limit = Number.isSafeInteger(body?.maxPairings) && body.maxPairings > 0 ? body.maxPairings : null
			setMaxPairings(limit)
			if (limit !== null && list.length < limit) setFailed(error => error === 'pairingLimit' ? null : error)
			const statsQuery = secretRef.current ? `?token=${encodeURIComponent(secretRef.current)}` : ''
			const stats = await fetch(`${base}/stats${statsQuery}`)
			const info = stats.ok ? await stats.json() : null
			if (!stopRef.current) {
				setOnline(Array.isArray(info?.devices) ? info.devices.map((d) => d.tokenId) : [])
				setCompat(info?.compat ?? null)
				if (info && typeof (info.deviceName ?? info.advertiseName) === 'string') {
					setDeviceNameInfo({
						deviceName: info.deviceName ?? info.advertiseName,
						defaultDeviceName: info.defaultDeviceName ?? info.deviceName ?? info.advertiseName,
						customDeviceName: info.customDeviceName ?? null,
					})
				}
			}
		} catch {
			if (!stopRef.current) setTokens(null)
		}
	}, [base])

	useEffect(() => {
		stopRef.current = false
		void refresh()
		const timer = setInterval(refresh, 5000)
		return () => { stopRef.current = true; clearInterval(timer) }
	}, [refresh])

	const post = useCallback(async (payload, path = '/tokens') => {
		const qs = secretRef.current ? `?token=${encodeURIComponent(secretRef.current)}` : ''
		try {
			const res = await fetch(`${base}${path}${qs}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload)
			})
			const result = await res.json().catch(() => null)
			if (!res.ok) {
				setFailed(res.status === 409 && result?.error === 'pairing-limit'
					? 'pairingLimit'
					: res.status === 503 && result?.error === 'pairing-frozen'
						? 'pairingFrozen'
						: 'failed')
				return null
			}
			setFailed(null)
			return res.status === 204 ? true : result
		} catch {
			setFailed('failed')
			return null
		}
	}, [base])

	const addDevice = async () => {
		const used = new Set((tokens ?? []).map((x) => x.label))
		let n = 1
		while (used.has(`${t('deviceName')}(${n})`)) n += 1
		// 新配对始终是纯直连：邀请里不再有任何中继凭据或邀请码。
		const created = await post({ action: 'create', label: `${t('deviceName')}(${n})` })
		if (created?.id) {
			if (created.secret && !secretRef.current) secretRef.current = created.secret
			setOpenId(created.id)
		}
		await refresh()
	}
	const rename = async (id, label) => {
		await post({ action: 'relabel', id, label })
		await refresh()
	}
	const remove = async (token) => {
		if (typeof window.confirm === 'function' && !window.confirm(t('removeConfirm'))) return
		await post({ action: 'revoke', id: token.id })
		if (openId === token.id) setOpenId(null)
		await refresh()
	}
	const updateWeb = async (payload) => {
		const result = await post(payload, '/local-web')
		if (result) await refresh()
		return result
	}
	const saveDeviceName = async (name) => {
		const qs = secretRef.current ? `?token=${encodeURIComponent(secretRef.current)}` : ''
		try {
			const res = await fetch(`${base}/device-name${qs}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name }),
			})
			const result = await res.json().catch(() => null)
			if (!res.ok || !result?.ok) return { ok: false, error: result?.error ?? 'failed' }
			setDeviceNameInfo({
				deviceName: result.deviceName,
				defaultDeviceName: result.defaultDeviceName,
				customDeviceName: result.customDeviceName ?? null,
			})
			return { ok: true }
		} catch {
			return { ok: false, error: 'failed' }
		}
	}
	const full = maxPairings !== null && (tokens?.length ?? 0) >= maxPairings

	return React.createElement(React.Fragment, null,
		React.createElement(CompatNotice, { compat, t }),
		React.createElement(DeviceNameSection, { info: deviceNameInfo, t, onSave: saveDeviceName }),
		tokens === null
			? React.createElement('div', { style: sub }, t('unavailable'))
			: tokens.length === 0
				? React.createElement('div', { style: { ...card, padding: '32px 16px', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 } },
					React.createElement('div', { style: title }, t('emptyTitle')),
					React.createElement('div', { style: sub }, t('emptyDesc')),
					React.createElement('button', { style: { ...btn, marginTop: 8 }, onClick: () => { void addDevice() } }, t('emptyAction')),
					React.createElement('a', {
						href: 'https://apps.apple.com/app/id6834545882?ct=dsh_plugin&mt=8',
						target: '_blank',
						rel: 'noopener noreferrer',
						style: { ...sub, color: 'inherit', textDecoration: 'underline', marginTop: 4 },
					}, t('downloadApp')))
				: React.createElement('div', null,
					React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
						React.createElement('div', { style: title }, maxPairings === null ? t('devices') : `${t('devices')} ${tokens.length}/${maxPairings}`),
						React.createElement('button', {
							style: full ? { ...btn, opacity: 0.5, cursor: 'default' } : btn,
							disabled: full, onClick: () => { void addDevice() },
						}, t('addDevice'))),
					full ? React.createElement('p', { style: { ...sub, marginTop: 0 } }, t('pairingLimit')) : null,
					React.createElement('div', { style: card },
						tokens.map((tok, i) => React.createElement(DeviceRow, {
							key: tok.id, token: tok, port, t, first: i === 0,
							online: online.includes(tok.id),
							open: openId === tok.id,
							onToggle: () => setOpenId(openId === tok.id ? null : tok.id),
							onRemove: () => { void remove(tok) },
							onRename: (id, label) => { void rename(id, label) }, onWebUpdate: updateWeb,
						})))),
		failed && !(full && failed === 'pairingLimit') ? React.createElement('div', { style: { ...sub, color: '#e5484d', marginTop: 10 } }, t(failed)) : null,
		React.createElement(UpdateSection, { port, t })
	)
}
