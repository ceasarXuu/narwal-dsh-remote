import React, { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeHost } from './bridge.js'
import { border, sub, title, btn, btnDanger, card } from './styles.js'
import { DaemonSection } from './daemon.js'
import { UpdateSection } from './update.js'

function formatPinDigits(pin) {
	const raw = String(pin ?? '').replace(/\D/g, '').slice(0, 6)
	return raw.length === 6 ? `${raw.slice(0, 3)} ${raw.slice(3)}` : raw
}

function formatCountdown(remainingMs) {
	const secs = Math.max(0, Math.ceil(remainingMs / 1000))
	const mins = Math.floor(secs / 60)
	const rem = secs % 60
	return `${mins}:${String(rem).padStart(2, '0')}`
}

function PairingPinCard({ tokenId, port, t }) {
	const [state, setState] = useState({ status: 'loading', pin: null, expiresAt: 0, error: null })
	const [now, setNow] = useState(() => Date.now())
	const [copied, setCopied] = useState(false)
	const stopRef = useRef(false)
	const copyTimerRef = useRef(null)

	const loadPin = useCallback(async (refresh = false) => {
		setState(prev => ({ ...prev, status: 'loading', error: null }))
		try {
			const qs = `id=${encodeURIComponent(tokenId)}${refresh ? '&refresh=1' : ''}`
			const res = await fetch(`http://${bridgeHost}:${port}/v2/pairing-pin?${qs}`)
			const body = await res.json().catch(() => null)
			if (stopRef.current) return
			if (res.ok && body?.ok && /^\d{6}$/.test(String(body.pin ?? ''))) {
				setState({ status: 'ready', pin: String(body.pin), expiresAt: Number(body.expiresAt) || (Date.now() + 300_000), error: null })
				setNow(Date.now())
				return
			}
			setState({
				status: 'error',
				pin: null,
				expiresAt: 0,
				error: res.status === 429 || body?.error === 'pin-rate-limited' ? 'pinRateLimited' : 'pinUnavailable',
			})
		} catch {
			if (!stopRef.current) {
				setState({ status: 'error', pin: null, expiresAt: 0, error: 'pinUnavailable' })
			}
		}
	}, [tokenId, port])

	useEffect(() => {
		stopRef.current = false
		void loadPin(false)
		const tick = setInterval(() => setNow(Date.now()), 1000)
		return () => {
			stopRef.current = true
			clearInterval(tick)
			clearTimeout(copyTimerRef.current)
		}
	}, [loadPin])

	const remainingMs = state.status === 'ready' ? state.expiresAt - now : 0
	const expired = state.status === 'ready' && remainingMs <= 0

	const copyPin = () => {
		if (!state.pin || expired) return
		try {
			void navigator.clipboard?.writeText(state.pin)
			setCopied(true)
			clearTimeout(copyTimerRef.current)
			copyTimerRef.current = setTimeout(() => setCopied(false), 1800)
		} catch { /* ignore */ }
	}

	return React.createElement('div', {
		style: {
			marginTop: 6,
			padding: '10px 14px',
			borderRadius: 10,
			border,
			minWidth: 210,
			display: 'flex',
			flexDirection: 'column',
			alignItems: 'center',
			gap: 6,
		},
	},
	React.createElement('div', { style: sub }, t('pinLabel')),
	state.status === 'loading'
		? React.createElement('div', { style: sub }, t('pinLoading'))
		: state.status === 'ready'
			? React.createElement(React.Fragment, null,
				React.createElement('div', {
					style: {
						fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
						fontSize: 24,
						fontWeight: 700,
						letterSpacing: '0.12em',
						fontVariantNumeric: 'tabular-nums',
						opacity: expired ? 0.4 : 1,
						userSelect: 'all',
					},
				}, formatPinDigits(state.pin)),
				React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
					React.createElement('span', { style: sub },
						expired ? t('pinExpired') : formatTemplate(t('pinExpiresIn'), { time: formatCountdown(remainingMs) })),
					!expired
						? React.createElement('button', { type: 'button', style: btn, onClick: copyPin }, copied ? t('pinCopied') : t('pinCopy'))
						: null,
					React.createElement('button', { type: 'button', style: btn, onClick: () => { void loadPin(true) } }, t('pinRefresh'))))
			: React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
				React.createElement('span', { style: sub }, t(state.error || 'pinUnavailable')),
				React.createElement('button', { type: 'button', style: btn, onClick: () => { void loadPin(true) } }, t('pinRefresh'))))
}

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
		token.protocol === 2 && token.expiresAt
			? React.createElement(PairingPinCard, { tokenId: token.id, port, t })
			: null,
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
		return React.createElement('form', {
			style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', width: '100%' },
			onSubmit: (e) => { e.preventDefault(); commit() },
		},
		React.createElement('input', {
			autoFocus: true,
			value: draft,
			maxLength: 64,
			'aria-label': t('rename'),
			style: {
				...title, flex: '1 1 140px', minWidth: 0, boxSizing: 'border-box',
				padding: '2px 8px', border: '1px solid var(--dsw-alias-border-l2, #ccc)',
				borderRadius: 6, background: 'transparent', color: 'inherit', outline: 'none',
			},
			onChange: (e) => setDraft(e.target.value),
			onKeyDown: (e) => { if (e.key === 'Escape') setDraft(null) },
		}),
		React.createElement('button', { type: 'submit', style: btn }, t('deviceNameSave')),
		React.createElement('button', { type: 'button', style: btn, onClick: () => setDraft(null) }, t('cancel')))
	}
	return React.createElement('div', { style: { ...title, display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%' } },
		React.createElement('span', {
			style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'text' },
			title: t('rename'),
			onClick: () => setDraft(name),
		}, name),
		React.createElement('button', {
			type: 'button',
			title: t('rename'),
			'aria-label': t('rename'),
			style: { ...sub, fontWeight: 400, flex: 'none', border: 'none', background: 'transparent', padding: '0 2px', cursor: 'pointer', lineHeight: 1 },
			onClick: () => setDraft(name),
		}, '\u270E'))
}

function DeviceRow(props) {
	const { token, online, open, first, port, t, onToggle, onRemove, onRename } = props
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
		open && (token.protocol !== 2 || token.expiresAt) ? React.createElement(QrBlock, { token, port, t }) : null)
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
							onRename: (id, label) => { void rename(id, label) },
						})))),
		failed && !(full && failed === 'pairingLimit') ? React.createElement('div', { style: { ...sub, color: '#e5484d', marginTop: 10 } }, t(failed)) : null,
		React.createElement(DaemonSection, { port, t }), React.createElement(UpdateSection, { port, t }))
}
