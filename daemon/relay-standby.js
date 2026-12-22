import { join } from 'node:path'
import { readJsonSafe, resolveProfileDataDirs } from './paths.js'

export const DEFAULT_STANDBY_WAIT_MS = 25_000
export const DEFAULT_BACKOFF_MIN_MS = 2_000
export const DEFAULT_BACKOFF_MAX_MS = 30_000
const DEFAULT_WAKE_ACK_TIMEOUT_MS = 3_000

function sendWakeAckBestEffort({ fetchImpl, endpoint, target, wakeId, logger, timeoutMs = DEFAULT_WAKE_ACK_TIMEOUT_MS }) {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	timer.unref?.()
	try {
		Promise.resolve(fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${target.desktopToken}`,
				'x-narwal-route-id': target.routeId,
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body: JSON.stringify({ waitMs: 0, ackWakeId: wakeId }),
			signal: controller.signal,
		}))
			.then(resp => resp?.body?.cancel?.().catch(() => {}))
			.catch(error => {
				logger?.warn(`relay standby wake ack failed for route ${target.routeId}: ${error?.message ?? error}`)
			})
			.finally(() => {
				clearTimeout(timer)
			})
	} catch (error) {
		clearTimeout(timer)
		logger?.warn(`relay standby wake ack failed for route ${target.routeId}: ${error?.message ?? error}`)
	}
}

/**
 * Extract active relay standby targets from `relay-v2/access-v1.json` (read-only).
 * Field names match `relay-access-schema.js` (`accountsByOrigin`, `accessRoutes`,
 * `remoteState`, `desktopToken`, `ownerId`, `relayDesktopId`, `origin`, `routeId`).
 */
export function readActiveRelayStandbyTargets(profileDir, { now = Date.now() } = {}) {
	if (!profileDir || typeof profileDir !== 'string') return []
	const seen = new Set()
	const targets = []
	for (const dataDir of resolveProfileDataDirs(profileDir)) {
		const state = readJsonSafe(join(dataDir, 'relay-v2', 'access-v1.json'))
		if (!state || typeof state !== 'object') continue
		if (state.policy?.enabled === false) continue

		const accountsByOrigin = (state.accountsByOrigin && typeof state.accountsByOrigin === 'object')
			? state.accountsByOrigin
			: {}
		const accessRoutes = (state.accessRoutes && typeof state.accessRoutes === 'object')
			? state.accessRoutes
			: {}

		for (const route of Object.values(accessRoutes)) {
			if (!route || typeof route !== 'object') continue
			if (route.remoteState !== 'active') continue
			if (typeof route.origin !== 'string' || !route.origin) continue
			if (typeof route.routeId !== 'string' || !route.routeId) continue
			if (Number.isFinite(route.expiresAt) && route.expiresAt <= now) continue

			const account = accountsByOrigin[route.origin]
			if (!account || typeof account !== 'object') continue
			if (typeof account.desktopToken !== 'string' || !account.desktopToken.trim()) continue
			if (account.ownerId !== route.ownerId || account.relayDesktopId !== route.relayDesktopId) continue

			const key = `${route.origin}\n${route.routeId}`
			if (seen.has(key)) continue
			seen.add(key)
			targets.push({
				origin: route.origin.replace(/\/$/, ''),
				routeId: route.routeId,
				desktopToken: account.desktopToken.trim(),
			})
		}
	}
	return targets
}

function abortableSleep(ms, signal) {
	if (signal?.aborted) return Promise.resolve()
	return new Promise(resolve => {
		const timer = setTimeout(() => {
			signal?.removeEventListener?.('abort', onAbort)
			resolve()
		}, ms)
		timer.unref?.()
		const onAbort = () => {
			clearTimeout(timer)
			resolve()
		}
		signal?.addEventListener?.('abort', onAbort, { once: true })
	})
}

/**
 * Long-poll relay `/v3/daemon/standby` for each active access route while DSH
 * is stopped. Immediately aborts all requests on `stop()` or after first wake.
 */
export function createRelayStandby({
	profileDir,
	targets = null,
	fetchImpl = globalThis.fetch,
	onWake,
	logger = null,
	clock = () => Date.now(),
	waitMs = DEFAULT_STANDBY_WAIT_MS,
	baseBackoffMs = DEFAULT_BACKOFF_MIN_MS,
	maxBackoffMs = DEFAULT_BACKOFF_MAX_MS,
} = {}) {
	if (typeof onWake !== 'function') throw new Error('onWake handler is required')
	const resolvedTargets = Array.isArray(targets)
		? targets
		: readActiveRelayStandbyTargets(profileDir, { now: clock() })

	if (resolvedTargets.length === 0 || typeof fetchImpl !== 'function') {
		return {
			active: false,
			targetCount: 0,
			reconnectNow: () => false,
			stop: async () => {},
		}
	}

	const masterController = new AbortController()
	let cycleController = new AbortController()
	let stopped = false
	let woke = false
	const loops = []

	const stop = async () => {
		if (stopped) {
			await Promise.allSettled(loops)
			return
		}
		stopped = true
		masterController.abort()
		cycleController.abort()
		await Promise.allSettled(loops)
	}

	const reconnectNow = () => {
		if (stopped || woke || masterController.signal.aborted) return false
		const prev = cycleController
		cycleController = new AbortController()
		prev.abort()
		logger?.info('relay standby reconnecting immediately after wake')
		return true
	}

	const runTargetLoop = async (target) => {
		let backoffMs = baseBackoffMs
		const endpoint = `${target.origin.replace(/\/$/, '')}/v3/daemon/standby`

		while (!stopped && !woke && !masterController.signal.aborted) {
			const currentCycle = cycleController
			const reqController = new AbortController()
			const sleepController = new AbortController()
			const onAbort = () => {
				reqController.abort()
				sleepController.abort()
			}
			masterController.signal.addEventListener('abort', onAbort, { once: true })
			currentCycle.signal.addEventListener('abort', onAbort, { once: true })
			const reqTimer = setTimeout(() => reqController.abort(), Math.max(1000, waitMs + 10_000))
			reqTimer.unref?.()

			try {
				const response = await fetchImpl(endpoint, {
					method: 'POST',
					headers: {
						authorization: `Bearer ${target.desktopToken}`,
						'x-narwal-route-id': target.routeId,
						'content-type': 'application/json',
						accept: 'application/json',
					},
					body: JSON.stringify({ waitMs }),
					signal: reqController.signal,
				})

				if (stopped || woke || masterController.signal.aborted) break
				if (currentCycle.signal.aborted) {
					backoffMs = baseBackoffMs
					continue
				}

				if (!response.ok) {
					await response.body?.cancel?.().catch(() => {})
					logger?.warn(`relay standby HTTP ${response.status} for route ${target.routeId}; backing off ${backoffMs}ms`)
					await abortableSleep(backoffMs, sleepController.signal)
					if (currentCycle.signal.aborted && !stopped && !woke && !masterController.signal.aborted) {
						backoffMs = baseBackoffMs
						continue
					}
					backoffMs = Math.min(maxBackoffMs, backoffMs * 2)
					continue
				}

				backoffMs = baseBackoffMs
				const json = await response.json().catch(() => null)
				if (json && json.wake === true && !woke && !stopped) {
					woke = true
					masterController.abort()
					const wakeId = Number.isSafeInteger(json.wakeId) ? json.wakeId : null
					const meta = {
						source: 'relay',
						origin: target.origin,
						routeId: target.routeId,
						...(wakeId !== null ? { wakeId } : {}),
					}
					logger?.info(`relay standby received wake signal for route ${target.routeId}`)
					// Dispatch independently so handleWake() calling stop() never deadlocks
					// waiting for this polling loop to finish.
					setImmediate(() => {
						if (wakeId !== null) {
							sendWakeAckBestEffort({ fetchImpl, endpoint, target, wakeId, logger })
						}
						Promise.resolve()
							.then(() => onWake(meta))
							.catch(error => {
								logger?.error(`relay standby onWake failed: ${error?.message ?? error}`)
							})
					})
					break
				}
			} catch (error) {
				if (stopped || woke || masterController.signal.aborted) break
				if (currentCycle.signal.aborted) {
					backoffMs = baseBackoffMs
					continue
				}
				logger?.warn(`relay standby error for route ${target.routeId}: ${error?.name === 'AbortError' ? 'timeout' : (error?.message ?? error)}; backing off ${backoffMs}ms`)
				await abortableSleep(backoffMs, sleepController.signal)
				if (currentCycle.signal.aborted && !stopped && !woke && !masterController.signal.aborted) {
					backoffMs = baseBackoffMs
					continue
				}
				backoffMs = Math.min(maxBackoffMs, backoffMs * 2)
			} finally {
				clearTimeout(reqTimer)
				masterController.signal.removeEventListener('abort', onAbort)
				currentCycle.signal.removeEventListener('abort', onAbort)
			}
		}
	}

	for (const target of resolvedTargets) {
		loops.push(runTargetLoop(target))
	}

	logger?.info(`relay standby started for ${resolvedTargets.length} route(s)`)
	return {
		active: true,
		targetCount: resolvedTargets.length,
		reconnectNow,
		stop,
	}
}
