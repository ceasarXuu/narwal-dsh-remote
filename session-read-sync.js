/**
 * Mirrors DSH's host-authoritative `sessionStatus` service (SessionReadState)
 * and broadcasts live baseline/changed snapshots to connected Narwal clients.
 *
 * Older DSH compositions without `sessionStatus` degrade cleanly to
 * `{ available: false, items: [] }` without failing bridge startup.
 */
export function createSessionReadSync({
	ctx,
	onBroadcast,
	log,
	initialRetryDelayMs = 1000,
	maxRetryDelayMs = 30000,
} = {}) {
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

	function waitWithAbort(delayMs, signal) {
		return new Promise(resolve => {
			if (closed || signal.aborted || delayMs <= 0) {
				resolve()
				return
			}
			const onAbort = () => {
				clearTimeout(timer)
				resolve()
			}
			const timer = setTimeout(() => {
				signal.removeEventListener?.('abort', onAbort)
				resolve()
			}, delayMs)
			timer.unref?.()
			signal.addEventListener('abort', onAbort, { once: true })
		})
	}

	async function runFollow(service, signal) {
		let attempt = 0
		const baseDelay = typeof initialRetryDelayMs === 'number' && Number.isFinite(initialRetryDelayMs) && initialRetryDelayMs >= 0
			? initialRetryDelayMs
			: 1000
		const maxDelay = typeof maxRetryDelayMs === 'number' && Number.isFinite(maxRetryDelayMs) && maxRetryDelayMs >= baseDelay
			? maxRetryDelayMs
			: Math.max(baseDelay, 30000)

		while (!closed && !signal.aborted && activeService === service) {
			try {
				const stream = service.follow(signal)
				for await (const frame of stream) {
					if (closed || signal.aborted || activeService !== service) return
					if (frame?.type === 'baseline' && Array.isArray(frame.items)) {
						attempt = 0
						records.clear()
						for (const item of frame.items) {
							const normalized = normalizeState(item)
							if (normalized) records.set(normalized.sessionId, normalized)
						}
						broadcast({ type: 'baseline', items: [...records.values()] })
					} else if (frame?.type === 'changed' && frame.state) {
						const normalized = normalizeState(frame.state)
						if (normalized) {
							attempt = 0
							records.set(normalized.sessionId, normalized)
							broadcast({ type: 'changed', state: normalized })
						}
					}
				}
				if (closed || signal.aborted || activeService !== service) return
				const delay = Math.min(baseDelay * (2 ** attempt), maxDelay)
				attempt = Math.min(attempt + 1, 30)
				log?.debug?.('session-read follow ended; re-subscribing in %dms', delay)
				await waitWithAbort(delay, signal)
			} catch (error) {
				if (closed || signal.aborted || activeService !== service) return
				const delay = Math.min(baseDelay * (2 ** attempt), maxDelay)
				attempt = Math.min(attempt + 1, 30)
				log?.warn?.('session-read follow failed (%s); re-subscribing in %dms', error?.message ?? String(error), delay)
				await waitWithAbort(delay, signal)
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
