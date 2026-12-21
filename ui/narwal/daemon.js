import React, { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeHost } from './bridge.js'
import { sub, title, btn, card } from './styles.js'

const btnPrimary = {
	...btn,
	border: '1px solid #4c8bf5',
	background: '#4c8bf5',
	color: '#fff',
}

export function DaemonSection({ port, t }) {
	const [status, setStatus] = useState(null)
	const [phase, setPhase] = useState('idle') // idle | starting | stopping
	const [failed, setFailed] = useState(null) // null | 'start' | 'stop'
	const stopRef = useRef(false)
	const pollToken = useRef(0)
	const actionRef = useRef(null)
	const base = `http://${bridgeHost}:${port}`

	const load = useCallback(async () => {
		if (stopRef.current || actionRef.current) return
		const token = ++pollToken.current
		try {
			const res = await fetch(`${base}/daemon`)
			if (!res.ok) throw new Error(String(res.status))
			const body = await res.json()
			if (token === pollToken.current && !stopRef.current) {
				setStatus(body)
				if (body?.running) setFailed(prev => (prev === 'start' ? null : prev))
			}
		} catch {
			// Keep previous snapshot while bridge is briefly unavailable.
		}
	}, [base])

	useEffect(() => {
		stopRef.current = false
		setPhase('idle')
		void load()
		const timer = setInterval(load, 5000)
		return () => {
			stopRef.current = true
			pollToken.current++
			actionRef.current = null
			clearInterval(timer)
		}
	}, [load])

	const runAction = useCallback(async (action) => {
		if (stopRef.current || actionRef.current) return
		const token = ++pollToken.current
		actionRef.current = token
		setPhase(action === 'start' ? 'starting' : 'stopping')
		setFailed(null)
		try {
			const res = await fetch(`${base}/daemon`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action }),
			})
			const body = await res.json().catch(() => null)
			if (actionRef.current !== token || stopRef.current) return
			if (!res.ok || body?.ok === false) {
				setFailed(action)
				if (typeof body?.running === 'boolean') setStatus(body)
			} else {
				setStatus(body)
				if (action === 'start' && body?.starting && !body?.running) {
					setTimeout(() => { if (!stopRef.current) void load() }, 1200)
				}
			}
		} catch {
			if (actionRef.current === token && !stopRef.current) setFailed(action)
		} finally {
			if (actionRef.current === token) {
				actionRef.current = null
				setPhase('idle')
				void load()
			}
		}
	}, [base, load])

	const running = status?.running === true
	const busy = phase !== 'idle'
	const dotColor = busy ? '#b7791f' : running ? '#2f9e5e' : failed ? '#e5484d' : '#888'
	const stateText = phase === 'starting'
		? t('daemonStarting')
		: phase === 'stopping'
			? t('daemonStopping')
			: running
				? t('daemonRunning')
				: t('daemonStopped')

	const actionLabel = phase === 'starting'
		? t('daemonStarting')
		: phase === 'stopping'
			? t('daemonStopping')
			: running
				? t('daemonStop')
				: failed === 'start'
					? t('daemonRetry')
					: t('daemonStart')

	const buttonStyle = busy
		? { ...btn, opacity: 0.5, cursor: 'default' }
		: running
			? btn
			: btnPrimary

	return React.createElement('section', { style: { marginTop: 20 }, 'aria-label': t('daemonTitle') },
		React.createElement('div', { style: title }, t('daemonTitle')),
		React.createElement('div', { style: { ...card, padding: '14px 16px', marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
			React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
				React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, lineHeight: '20px', fontWeight: 500 } },
					React.createElement('span', {
						style: { width: 8, height: 8, borderRadius: 999, background: dotColor, display: 'inline-block', flex: 'none' },
					}),
					React.createElement('span', null, stateText),
					running && status?.pid ? React.createElement('span', {
						style: { ...sub, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontWeight: 400 },
					}, `PID ${status.pid}`) : null),
				React.createElement('button', {
					type: 'button',
					disabled: busy,
					style: buttonStyle,
					onClick: () => { void runAction(running ? 'stop' : 'start') },
				}, actionLabel)),
			React.createElement('div', { style: sub }, t('daemonDesc')),
			failed ? React.createElement('div', { style: { ...sub, color: '#e5484d' } },
				t(failed === 'start' ? 'daemonStartFailed' : 'daemonStopFailed')) : null))
}
