import React, { useCallback, useSyncExternalStore } from 'react'
import { en, zh } from './locale.js'
import { sub } from './styles.js'
import { readBridgePort, mirrorWorkspaceExpansion } from './bridge.js'
import { NarwalPairings } from './pairings.js'

class SectionBoundary extends React.Component {
	constructor(props) {
		super(props)
		this.state = { error: null }
	}
	static getDerivedStateFromError(error) {
		return { error }
	}
	render() {
		if (this.state.error) {
			return React.createElement('div', {
				style: { padding: 16, fontSize: 13, lineHeight: 1.6, color: '#e5484d', fontFamily: 'ui-monospace, monospace', whiteSpace: 'pre-wrap' }
			}, 'Narwal panel failed to render:\n' + String(this.state.error && this.state.error.stack || this.state.error))
		}
		return this.props.children
	}
}

function NarwalSection(props) {
	const { t, form } = props
	const subscribe = useCallback(listener => form?.subscribe?.(listener) ?? (() => {}), [form])
	const getPort = useCallback(() => readBridgePort(form), [form])
	const port = useSyncExternalStore(subscribe, getPort, getPort)

	return React.createElement('div', { style: { maxWidth: 560 } },
		React.createElement('p', { style: { ...sub, marginTop: 0, marginBottom: 16 } }, t('sectionDesc')),
		port === null
			? React.createElement('div', { style: sub }, t('unavailable'))
			: React.createElement(NarwalPairings, { key: port, t, port }))
}

// 32 px export of apps/mobile/assets/images/icon.png, embedded for the standalone DSH client.
const appIcon = 'data:image/png;base64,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'

function NarwalIcon(props) {
	const size = props?.size || 16
	return React.createElement('img', {
		src: appIcon,
		alt: '',
		width: size,
		height: size,
		style: { borderRadius: size / 4 }
	})
}

export const inject = ['slots', 'locale', 'configForms']
const NS = 'settings.narwal'

export function apply(ctx) {
	ctx.effect(() => ctx.locale.register(NS, { en, zh }))
	const form = ctx.configForms.get('narwal-server')
	ctx.effect(() => mirrorWorkspaceExpansion(ctx.slots, form))
	/** single-path write; returns true on accepted write */
	const write = (key, value) => {
		try { void form.set(key, value); return true } catch { return false }
	}
	ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
		name: 'settings.section',
		id: 'narwal',
		order: 25,
		label: () => ctx.locale.bind(NS)('nav'),
		locale: NS,
		inject: () => ({ form, write, locale: ctx.locale.bind(NS), t: ctx.locale.bind(NS) })
	}, (props) => React.createElement(SectionBoundary, null, React.createElement(NarwalSection, props)))))
	ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
		name: 'settings.section.icon',
		id: 'narwal'
	}, NarwalIcon)))
}
