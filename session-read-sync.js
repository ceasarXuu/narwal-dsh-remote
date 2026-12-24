/**
 * Mirrors DSH's host-authoritative `sessionStatus` service (SessionReadState)
 * and broadcasts live baseline/changed snapshots to connected Narwal clients.
 *
 * Older DSH compositions without `sessionStatus` degrade cleanly to
 * `{ available: false, items: [] }` without failing bridge startup.
 */
export function createSessionReadSync({ ctx, onBroadcast, log } = {}) {
	const records = new Map()
	let activeService = null
	let abortController = null
	let followTask = null
	let injectDispose = null
	let closed = false

	function normalizeState(raw) {
		if (!raw || typeof raw !== 'object') return null
		const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : ''
		if (!sessionId) return null
		return {
			sessionId,
			completedTurn: typeof raw.completedTurn === 'number' && Number.isFinite(raw.completedTurn) ? raw.completedTurn : 0,
			failed: raw.failed === true,
			readTurn: typeof raw.readTurn === 'number' && Number.isFinite(raw.readTurn) ? raw.readTurn : 0,
			manualUnread: raw.manualUnread === true,
		}
	}

	function broadcast(payload) {
		if (closed || typeof onBroadcast !== 'function') return
		try {
			onBroadcast('narwal/session-read', payload)
		} catch (error) {
			log?.warn?.('session-read broadcast failed: %s', error?.message ?? String(error))
		}
	}

	async function runFollow(service, signal) {
		let retried = false
		while (!closed && !signal.aborted && activeService === service) {
			try {
				const stream = service.follow(signal)
				for await (const frame of stream) {
					if (closed || signal.aborted || activeService !== service) return
					if (frame?.type === 'baseline' && Array.isArray(frame.items)) {
						records.clear()
						for (const item of frame.items) {
							const normalized = normalizeState(item)
							if (normalized) records.set(normalized.sessionId, normalized)
						}
						broadcast({ type: 'baseline', items: [...records.values()] })
					} else if (frame?.type === 'changed' && frame.state) {
						const normalized = normalizeState(frame.state)
						if (normalized) {
							records.set(normalized.sessionId, normalized)
							broadcast({ type: 'changed', state: normalized })
						}
					}
				}
				return
			} catch (error) {
				if (closed || signal.aborted || activeService !== service) return
				if (retried) {
					log?.warn?.('session-read follow stopped: %s', error?.message ?? String(error))
					return
				}
				retried = true
				await new Promise(resolve => {
					const timer = setTimeout(resolve, 400)
					timer.unref?.()
					signal.addEventListener('abort', () => {
						clearTimeout(timer)
						resolve()
					}, { once: true })
				})
			}
		}
	}

	function attach(service) {
		if (closed || !service || typeof service.follow !== 'function') return
		if (activeService === service) return
		abortController?.abort()
		activeService = service
		const controller = new AbortController()
		abortController = controller
		followTask = runFollow(service, controller.signal)
	}

	const initial = (() => {
		try {
			return ctx?.get?.('sessionStatus') ?? ctx?.sessionStatus ?? null
		} catch {
			return null
		}
	})()
	if (initial) {
		attach(initial)
	}
	if (typeof ctx?.inject === 'function') {
		try {
			const maybeDispose = ctx.inject(['sessionStatus'], scope => {
				if (closed) return
				const service = (() => {
					try {
						return scope?.get?.('sessionStatus') ?? scope?.sessionStatus ?? ctx?.get?.('sessionStatus') ?? null
					} catch {
						return null
					}
				})()
				if (service) attach(service)
			})
			if (typeof maybeDispose === 'function' || typeof maybeDispose?.dispose === 'function') {
				injectDispose = maybeDispose
			}
		} catch {
			/* composition does not declare sessionStatus */
		}
	}

	function currentService() {
		if (activeService) return activeService
		try {
			return ctx?.get?.('sessionStatus') ?? ctx?.sessionStatus ?? null
		} catch {
			return null
		}
	}

	return {
		snapshot() {
			const service = currentService()
			return {
				available: Boolean(service),
				items: [...records.values()],
			}
		},
		async markRead(sessionId, throughTurn) {
			if (typeof sessionId !== 'string' || !sessionId.trim()) {
				return { ok: false, available: Boolean(currentService()), error: 'sessionId is required' }
			}
			const id = sessionId.trim()
			const service = currentService()
			if (!service || typeof service.mark !== 'function') {
				return { ok: true, available: false }
			}
			const rec = records.get(id)
			const turn = (typeof throughTurn === 'number' && Number.isFinite(throughTurn) && throughTurn >= 0)
				? Math.floor(throughTurn)
				: (rec?.completedTurn ?? 0)
			try {
				await service.mark(id, { type: 'read', throughTurn: turn })
			} catch (error) {
				if (error?.code === 'session-status/not-found') {
					return { ok: true, available: true, notFound: true }
				}
				throw error
			}
			return { ok: true, available: true, sessionId: id, throughTurn: turn }
		},
		close() {
			if (closed) return
			closed = true
			abortController?.abort()
			abortController = null
			activeService = null
			followTask = null
			try {
				if (typeof injectDispose === 'function') injectDispose()
				else if (typeof injectDispose?.dispose === 'function') void injectDispose.dispose()
			} catch { /* ignore */ }
			injectDispose = null
			records.clear()
		},
		/** Exposed for tests that await stream teardown. */
		get pending() { return followTask },
	}
}
