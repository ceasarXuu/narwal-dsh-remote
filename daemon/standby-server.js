import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_BRIDGE_PORT } from './dsh-launcher.js'
import { readJsonSafe, resolveProfileDataDirs } from './paths.js'

export const STANDBY_MAX_SKEW_MS = 5 * 60_000

const HEX_64_RE = /^[0-9a-f]{64}$/i
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const WAKE_KEY_DOMAIN = Buffer.from('narwal-daemon-wake-v1\0', 'utf8')

function safeEqualBytes(a, b) {
	if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false
	if (a.length === 0 || a.length !== b.length) return false
	return timingSafeEqual(a, b)
}

function deriveV2WakeKey({ desktopPrivateKeyHex, phonePublicKeyHex, pairId }) {
	const rawPriv = Buffer.from(desktopPrivateKeyHex, 'hex')
	const rawPub = Buffer.from(phonePublicKeyHex, 'hex')
	if (rawPriv.length !== 32 || rawPub.length !== 32) return null

	const privateKey = createPrivateKey({
		key: Buffer.concat([X25519_PKCS8_PREFIX, rawPriv]),
		format: 'der',
		type: 'pkcs8',
	})
	const publicKey = createPublicKey({
		key: Buffer.concat([X25519_SPKI_PREFIX, rawPub]),
		format: 'der',
		type: 'spki',
	})
	const sharedSecret = diffieHellman({ privateKey, publicKey })
	if (sharedSecret.length !== 32 || sharedSecret.every(byte => byte === 0)) {
		return null
	}
	return createHash('sha256')
		.update(Buffer.concat([WAKE_KEY_DOMAIN, Buffer.from(pairId, 'utf8'), sharedSecret]))
		.digest()
}

function parseTimestampMs(rawTs) {
	if (typeof rawTs !== 'string') return null
	const trimmed = rawTs.trim()
	if (!/^\d+$/.test(trimmed)) return null
	const value = Number(trimmed)
	if (!Number.isSafeInteger(value) || value <= 0) return null
	return value < 1e12 ? value * 1000 : value
}

function verifyV2Hmac({ headers, method, path, profileDir, now }) {
	const rawPairId = typeof headers['x-narwal-pair-id'] === 'string' ? headers['x-narwal-pair-id'].trim() : ''
	const rawTs = typeof headers['x-narwal-ts'] === 'string' ? headers['x-narwal-ts'].trim() : ''
	const rawSig = typeof headers['x-narwal-sig'] === 'string' ? headers['x-narwal-sig'].trim() : ''
	const hasAnyV2Header = rawPairId !== '' || rawTs !== '' || rawSig !== ''
		|| headers['x-narwal-pair-id'] !== undefined
		|| headers['x-narwal-ts'] !== undefined
		|| headers['x-narwal-sig'] !== undefined
	if (!hasAnyV2Header) return { attempted: false, ok: false }
	if (!rawPairId || !rawTs || !rawSig) return { attempted: true, ok: false, reason: 'incomplete-v2-headers' }
	const pairId = rawPairId
	const sig = rawSig

	const tsMs = parseTimestampMs(rawTs)
	if (tsMs === null || Math.abs(now - tsMs) > STANDBY_MAX_SKEW_MS) {
		return { attempted: true, ok: false, reason: 'timestamp-expired' }
	}
	if (!/^[0-9a-f]{64}$/i.test(sig)) {
		return { attempted: true, ok: false, reason: 'invalid-signature' }
	}

	const dataDirs = resolveProfileDataDirs(profileDir)
	let lastReason = null
	for (const dataDir of dataDirs) {
		const pairings = readJsonSafe(join(dataDir, 'relay-v2', 'pairings.json'))
		const records = Array.isArray(pairings?.records) ? pairings.records : []
		const record = records.find(item => item && typeof item.id === 'string' && item.id === pairId)
		if (!record) continue

		// Fail-closed: only completed v2 pairings with a 64-char hex X25519 phoneKey may wake.
		if (typeof record.phoneKey !== 'string' || !HEX_64_RE.test(record.phoneKey)) {
			lastReason = 'pairing-unclaimed'
			continue
		}
		const desktopPrivateKey = pairings?.identity?.privateKey
		if (typeof desktopPrivateKey !== 'string' || !HEX_64_RE.test(desktopPrivateKey)) {
			lastReason = 'identity-key-unavailable'
			continue
		}

		let wakeKey = null
		try {
			wakeKey = deriveV2WakeKey({
				desktopPrivateKeyHex: desktopPrivateKey,
				phonePublicKeyHex: record.phoneKey,
				pairId,
			})
		} catch {
			lastReason = 'key-derivation-failed'
			continue
		}
		if (!wakeKey) {
			lastReason = 'invalid-shared-secret'
			continue
		}

		const message = `${pairId}\n${rawTs}\n${String(method || 'POST').toUpperCase()}\n${path}`
		const expectedBuf = createHmac('sha256', wakeKey).update(message).digest()
		const actualBuf = Buffer.from(sig, 'hex')
		if (safeEqualBytes(actualBuf, expectedBuf)) {
			return { attempted: true, ok: true, auth: 'v2-hmac', pairId }
		}
		lastReason = 'signature-mismatch'
	}
	return { attempted: true, ok: false, reason: lastReason ?? 'unknown-pair-id' }
}

function verifyV1Bearer({ headers, profileDir }) {
	if (headers.authorization === undefined) return { attempted: false, ok: false }
	const header = typeof headers.authorization === 'string' ? headers.authorization.trim() : ''
	const match = header.match(/^Bearer\s+([^\s]+)$/)
	if (!match) return { attempted: true, ok: false, reason: 'invalid-auth-scheme' }
	const providedBuf = Buffer.from(match[1], 'utf8')
	if (providedBuf.length === 0) return { attempted: true, ok: false, reason: 'empty-token' }

	for (const dataDir of resolveProfileDataDirs(profileDir)) {
		const data = readJsonSafe(join(dataDir, 'tokens.json'))
		const tokens = Array.isArray(data?.tokens) ? data.tokens : []
		for (const entry of tokens) {
			if (!entry || typeof entry.secret !== 'string' || !entry.secret) continue
			// Strictly accept completed v1 pairings only (deviceId must be present).
			if (typeof entry.deviceId !== 'string' || entry.deviceId.length === 0) continue
			const expectedBuf = Buffer.from(entry.secret, 'utf8')
			if (safeEqualBytes(providedBuf, expectedBuf)) {
				return { attempted: true, ok: true, auth: 'v1-bearer', tokenId: entry.id ?? null }
			}
		}
	}
	return { attempted: true, ok: false, reason: 'invalid-token' }
}

export function verifyStandbyWakeAuth({ headers = {}, method = 'POST', path = '/daemon/wake', profileDir, now = Date.now() } = {}) {
	if (!profileDir || typeof profileDir !== 'string') {
		return { ok: false, error: 'missing-profile-dir' }
	}
	const v2 = verifyV2Hmac({ headers, method, path, profileDir, now })
	if (v2.ok) return v2
	if (v2.attempted) return { ok: false, error: v2.reason ?? 'unauthorized' }

	const v1 = verifyV1Bearer({ headers, profileDir })
	if (v1.ok) return v1
	return { ok: false, error: v1.reason ?? 'unauthorized' }
}

function sendJson(res, payload, status = 200, onFlushed = null) {
	const body = JSON.stringify(payload)
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(body),
		'cache-control': 'no-store',
		connection: 'close',
	})
	if (onFlushed) res.end(body, onFlushed)
	else res.end(body)
}

/**
 * Lightweight LAN standby HTTP server that binds the bridge port only while DSH
 * is stopped. Must be closed and awaited BEFORE launching DSH to avoid EADDRINUSE.
 */
export async function createStandbyServer({
	profileDir,
	host = '0.0.0.0',
	port = DEFAULT_BRIDGE_PORT,
	version = 'unknown',
	clock = () => Date.now(),
	onWake,
	logger = null,
} = {}) {
	if (typeof onWake !== 'function') throw new Error('onWake handler is required')

	const sockets = new Set()
	let closed = false
	let closePromise = null
	let waking = false

	const server = createServer((req, res) => {
		try {
			const parsed = new URL(req.url || '/', 'http://127.0.0.1')
			const pathname = parsed.pathname
			const method = String(req.method || 'GET').toUpperCase()

			if (method === 'GET' && pathname === '/daemon/status') {
				sendJson(res, {
					ok: true,
					state: 'standby',
					dshRunning: false,
					host: hostname(),
					version,
				})
				return
			}

			if (method === 'POST' && pathname === '/daemon/wake') {
				const auth = verifyStandbyWakeAuth({
					headers: req.headers,
					method,
					path: pathname,
					profileDir,
					now: clock(),
				})
				if (!auth.ok) {
					logger?.warn(`standby wake rejected (${auth.error ?? 'unauthorized'})`)
					sendJson(res, { ok: false, error: 'unauthorized' }, 401)
					return
				}
				const meta = {
					source: 'lan',
					auth: auth.auth,
					...(auth.pairId ? { pairId: auth.pairId } : {}),
					...(auth.tokenId ? { tokenId: auth.tokenId } : {}),
				}
				const shouldTrigger = !waking
				waking = true
				sendJson(res, { ok: true, waking: true }, 200, () => {
					if (shouldTrigger) {
						setImmediate(() => {
							void Promise.resolve(onWake(meta)).catch(error => {
								logger?.error(`standby onWake failed: ${error?.message ?? error}`)
							})
						})
					}
				})
				return
			}

			sendJson(res, { ok: false, error: 'not-found' }, 404)
		} catch (error) {
			if (!res.headersSent) {
				sendJson(res, { ok: false, error: error?.message ?? 'internal-error' }, 500)
			}
		}
	})

	server.on('connection', socket => {
		sockets.add(socket)
		socket.on('close', () => sockets.delete(socket))
	})

	server.listen(port, host)
	await once(server, 'listening')
	const address = server.address()
	const boundPort = typeof address === 'object' && address ? address.port : port
	logger?.info(`standby server listening on ${host}:${boundPort}`)

	const close = () => {
		if (closePromise) return closePromise
		closed = true
		closePromise = new Promise(resolve => {
			for (const socket of sockets) {
				try { socket.destroy() } catch { /* ignore */ }
			}
			sockets.clear()
			server.close(() => {
				logger?.info(`standby server closed (port=${boundPort})`)
				resolve()
			})
		})
		return closePromise
	}

	return {
		host,
		port: boundPort,
		get closed() { return closed },
		close,
	}
}
