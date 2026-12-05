import React, { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeHost } from './bridge.js'
import { border, sub, title, btn, btnDanger, card } from './styles.js'
import { UpdateSection } from './update.js'

const wifiColor = '#5785df'
const relayColor = '#3a9e80'
const trafficNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

function formatMegabytes(bytes) {
	const megabytes = bytes / 1_000_000
	return megabytes > 0 && megabytes < 0.01
		? `<${trafficNumber.format(0.01)} MB`
		: `${trafficNumber.format(megabytes)} MB`
}

function QrBlock(props) {
	const { token, port, t } = props
	return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: '8px 0 20px' } },
		React.createElement('img', {
			src: token.protocol === 2
				? `http://${bridgeHost}:${port}/v2/qr.svg?id=${encodeURIComponent(token.id)}`
				: `http://${bridgeHost}:${port}/qr.svg?token=${encodeURIComponent(token.secret)}`,
			alt: 'Narwal pairing QR', width: 176, height: 176,
			style: { imageRendering: 'pixelated', background: '#fff', padding: 8, borderRadius: 10 }
		}),
		React.createElement('div', { style: sub }, t('scanHint')),
		token.expiresAt ? React.createElement('div', { style: sub }, t('codeExpiry')) : null)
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
	return React.createElement('div', { style: { ...title, cursor: 'text', display: 'inline-flex', alignItems: 'center', gap: 6 }, title: t('rename'), onClick: () => setDraft(name) },
		name, React.createElement('span', { style: { ...sub, fontWeight: 400 } }, '\u270E'))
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

function RelayInviteField({ value, relayUrl, t, onChange }) {
	const id = 'narwal-relay-invite'
	return React.createElement('div', { style: { marginBottom: 12 } },
		React.createElement('label', { htmlFor: id, style: { ...sub, display: 'block', marginBottom: 4 } }, t('relayInviteLabel')),
		React.createElement('input', {
			id, type: 'text', value, spellCheck: false, autoComplete: 'off', placeholder: relayUrl,
			style: {
				width: '100%', boxSizing: 'border-box', padding: '5px 8px', fontSize: 12, borderRadius: 6,
				border: '1px solid var(--dsw-alias-border-l2, #ccc)', background: 'transparent', color: 'inherit', outline: 'none',
			},
			onChange: event => onChange(event.target.value),
		}),
		React.createElement('div', { style: { ...sub, marginTop: 4 } }, t('relayInviteHint').replace('{relay}', relayUrl)))
}

function DeviceRow(props) {
	const { token, online, open, first, port, t, onToggle, onRemove, onRename, onWebUpdate } = props
	return React.createElement('div', { style: first ? null : { borderTop: border } },
		React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px' } },
			React.createElement('span', { style: { width: 8, height: 8, borderRadius: 4, flex: 'none', background: online ? '#2f9e5e' : '#c4c4c4' } }),
			React.createElement('div', { style: { flex: 1, minWidth: 0 } },
				React.createElement(DeviceName, { token, t, onRename }),
				React.createElement('div', { style: sub },
					(online ? t('online') : token.expiresAt ? t('waitingForScan') : t('offline')) +
					(token.relayEnabled === true ? ` · ${t('relayEnabled')}` : ''))),
			(token.protocol !== 2 || token.expiresAt) ? React.createElement('button', { style: btn, onClick: onToggle }, open ? t('hideQr') : t('showQr')) : null,
			React.createElement('button', { style: btnDanger, onClick: onRemove }, t('remove'))),
		open && (token.protocol !== 2 || token.expiresAt) ? React.createElement(QrBlock, { token, port, t }) : null,
		Object.hasOwn(token, 'localWeb') ? React.createElement(LocalWebSharing, { token, onUpdate: onWebUpdate, t }) : null)
}

function TrafficSummary({ label, color, bytes }) {
	return React.createElement('div', { style: { minWidth: 0 } },
		React.createElement('div', { style: { ...sub, display: 'flex', alignItems: 'center', gap: 6 } },
			React.createElement('span', { 'aria-hidden': true, style: { width: 7, height: 7, borderRadius: 4, background: color } }), label),
		React.createElement('div', { style: { fontSize: 20, marginTop: 3, fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, formatMegabytes(bytes)))
}

function TrafficChart({ days, wifiLabel, relayLabel }) {
	const max = Math.max(1, ...days.map(day => day.wifiBytes + day.relayBytes))
	return React.createElement('div', { 'aria-hidden': true, style: { marginTop: 16 } },
		React.createElement('div', { style: { display: 'flex', height: 50, gap: 3, borderBottom: border } },
			days.map(day => React.createElement('div', {
				key: day.date, title: `${day.date}\n${wifiLabel} ${formatMegabytes(day.wifiBytes)}\n${relayLabel} ${formatMegabytes(day.relayBytes)}`,
				style: { display: 'flex', flexDirection: 'column-reverse', flex: 1, borderRadius: '2px 2px 0 0', overflow: 'hidden', alignSelf: 'end', height: (day.wifiBytes + day.relayBytes) / max * 100 + '%' },
			},
			React.createElement('span', { style: { flex: day.wifiBytes, backgroundColor: wifiColor } }),
			React.createElement('span', { style: { flex: day.relayBytes, backgroundColor: relayColor } })))),
		React.createElement('div', { style: { ...sub, display: 'flex', justifyContent: 'space-between', marginTop: 4 } },
			days[0].date.slice(5), days.at(-1).date.slice(5)))
}

function TrafficSection({ traffic, t }) {
	const days = traffic?.days
	const wifiLabel = t('trafficWifi')
	const relayLabel = t('trafficRelay')
	const heading = React.createElement('div', { style: title }, t('trafficTitle'))
	const range = React.createElement('div', { style: { ...sub, margin: '3px 0 10px' } }, t('trafficRange'))
	const content = Array.isArray(days) && days.length
		? React.createElement('div', { style: { ...card, padding: 16 } },
			React.createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 16 } },
				React.createElement(TrafficSummary, { label: wifiLabel, color: wifiColor, bytes: days.reduce((sum, day) => sum + day.wifiBytes, 0) }),
				React.createElement(TrafficSummary, { label: relayLabel, color: relayColor, bytes: days.reduce((sum, day) => sum + day.relayBytes, 0) })),
			React.createElement(TrafficChart, { days, wifiLabel, relayLabel }),
			React.createElement(TrafficDetails, { days, columnLabels: [t('trafficDate'), wifiLabel, relayLabel], label: t('trafficDetails') }))
		: React.createElement('div', { style: { ...card, ...sub, padding: 16 } }, t('trafficUnavailable'))
	return React.createElement('section', { style: { marginTop: 24 }, 'aria-label': t('trafficTitle') }, heading, range, content)
}

function TrafficDetails({ days, columnLabels, label }) {
	const cell = { textAlign: 'start', padding: '6px 4px', borderBottom: border, fontWeight: 'inherit' }
	const columns = columnLabels.map(text => React.createElement('th', { key: text, scope: 'col', style: cell }, text))
	const rows = [...days].reverse().map(day => React.createElement('tr', { key: day.date },
		React.createElement('th', { scope: 'row', style: cell }, day.date),
		React.createElement('td', { style: cell }, formatMegabytes(day.wifiBytes)),
		React.createElement('td', { style: cell }, formatMegabytes(day.relayBytes))))
	return React.createElement('details', { style: { ...sub, marginTop: 12 } },
		React.createElement('summary', { style: { cursor: 'pointer' } }, label),
		React.createElement('div', { style: { maxHeight: 256, overflowY: 'auto', marginTop: 8 } },
			React.createElement('table', { style: { borderCollapse: 'collapse', width: '100%', fontVariantNumeric: 'tabular-nums' } },
				React.createElement('thead', null, React.createElement('tr', null, columns)),
				React.createElement('tbody', null, rows))))
}

export function NarwalPairings({ t, port }) {
	const [tokens, setTokens] = useState(null)
	const [maxPairings, setMaxPairings] = useState(null)
	const [online, setOnline] = useState([])
	const [traffic, setTraffic] = useState(null)
	const [openId, setOpenId] = useState(null)
	const [failed, setFailed] = useState(null)
	const [invite, setInvite] = useState('')
	const [relayUrl, setRelayUrl] = useState('astropath.work')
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
			// 只展示默认中继域名（origin），凭据仍只留在桌面配对记录里。
			const origin = typeof body?.relayUrl === 'string' ? body.relayUrl.replace(/^[a-z]+:\/\//, '') : ''
			if (origin) setRelayUrl(origin)
			const limit = Number.isSafeInteger(body?.maxPairings) && body.maxPairings > 0 ? body.maxPairings : null
			setMaxPairings(limit)
			if (limit !== null && list.length < limit) setFailed(error => error === 'pairingLimit' ? null : error)
			const statsQuery = secretRef.current ? `?token=${encodeURIComponent(secretRef.current)}` : ''
			const stats = await fetch(`${base}/stats${statsQuery}`)
			const info = stats.ok ? await stats.json() : null
			if (!stopRef.current) {
				setOnline(Array.isArray(info?.devices) ? info.devices.map((d) => d.tokenId) : [])
				setTraffic(info?.traffic ?? null)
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
					: res.status === 422 && result?.error === 'relay-invite-unavailable'
						? 'relayInviteUnavailable'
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
		// 邀请码留空就是原有的纯直连配对；填入才为该配对启用加密中继。
		const code = invite.trim()
		const payload = { action: 'create', label: `${t('deviceName')}(${n})` }
		if (code) payload.relay = { invite: code }
		const created = await post(payload)
		if (created?.id) {
			if (created.secret && !secretRef.current) secretRef.current = created.secret
			setOpenId(created.id)
			if (code) setInvite('')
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
	const full = maxPairings !== null && (tokens?.length ?? 0) >= maxPairings

	return React.createElement(React.Fragment, null,
		tokens !== null ? React.createElement(RelayInviteField, { value: invite, relayUrl, t, onChange: setInvite }) : null,
		tokens === null
			? React.createElement('div', { style: sub }, t('unavailable'))
			: tokens.length === 0
				? React.createElement('div', { style: { ...card, padding: '32px 16px', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 } },
					React.createElement('div', { style: title }, t('emptyTitle')),
					React.createElement('div', { style: sub }, t('emptyDesc')),
					React.createElement('button', { style: { ...btn, marginTop: 8 }, onClick: () => { void addDevice() } }, t('emptyAction')))
				: React.createElement('div', null,
					React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 } },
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
		React.createElement(TrafficSection, { traffic, t }),
		React.createElement(UpdateSection, { port, t })
	)
}
