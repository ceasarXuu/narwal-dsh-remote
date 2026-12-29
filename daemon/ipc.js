import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readJsonSafe } from './paths.js'

export const ALLOWED_IPC_ACTIONS = new Set([
	'start-dsh',
	'open-dsh',
	'restart-dsh',
	'stop-dsh',
	'reset-breaker',
	'toggle-autostart',
	'toggle-prevent-sleep',
	'toggle-wake-reconnect',
	'system-wake',
	'check-plugin-update',
	'apply-plugin-update',
	'release-standby',
	'quit-daemon',
])

export function generateIpcToken() {
	return randomBytes(24).toString('hex')
}

function isLoopbackAddress(address) {
	return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function verifyBearer(headerValue, expectedToken) {
	if (typeof headerValue !== 'string' || !expectedToken) return false
	const match = headerValue.match(/^Bearer\s+([A-Za-z0-9._-]+)$/)
	if (!match) return false
	const actualBuf = Buffer.from(match[1], 'utf8')
	const expectedBuf = Buffer.from(expectedToken, 'utf8')
	if (actualBuf.length !== expectedBuf.length) return false
	return timingSafeEqual(actualBuf, expectedBuf)
}

function readSmallJson(req, limitBytes = 4096) {
	return new Promise((resolve, reject) => {
		const chunks = []
		let total = 0
		req.on('data', chunk => {
			total += chunk.length
			if (total > limitBytes) {
				req.destroy()
				reject(Object.assign(new Error('payload too large'), { status: 413 }))
				return
			}
			chunks.push(chunk)
		})
		req.on('end', () => {
			if (!chunks.length) {
				resolve({})
				return
			}
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
			} catch {
				reject(Object.assign(new Error('invalid json'), { status: 400 }))
			}
		})
		req.on('error', reject)
	})
}

function sendJson(res, payload, status = 200) {
	const body = JSON.stringify(payload)
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(body),
		'cache-control': 'no-store',
	})
	res.end(body)
}

export async function createIpcServer({
	token = generateIpcToken(),
	port = 0,
	getStatus,
	onAction,
} = {}) {
	if (typeof getStatus !== 'function') throw new Error('getStatus handler is required')
	if (typeof onAction !== 'function') throw new Error('onAction handler is required')

	const server = createServer(async (req, res) => {
		try {
			if (!isLoopbackAddress(req.socket?.remoteAddress ?? '')) {
				sendJson(res, { ok: false, error: 'forbidden' }, 403)
				return
			}
			if (!verifyBearer(req.headers.authorization, token)) {
				sendJson(res, { ok: false, error: 'unauthorized' }, 401)
				return
			}

			const url = new URL(req.url || '/', 'http://127.0.0.1')
			if (req.method === 'GET' && url.pathname === '/v1/status') {
				const locale = url.searchParams.get('locale') || req.headers['accept-language'] || undefined
				const status = await getStatus(locale ? { locale } : {})
				sendJson(res, { ok: true, status })
				return
			}

			if (req.method === 'POST' && url.pathname === '/v1/action') {
				const body = await readSmallJson(req)
				const action = typeof body?.action === 'string' ? body.action.trim() : ''
				if (!ALLOWED_IPC_ACTIONS.has(action)) {
					sendJson(res, { ok: false, error: 'unknown-action', action }, 400)
					return
				}
				const result = await onAction(action, body)
				const ok = result?.ok !== false
				// Respond cleanly before quitting daemon so the caller receives confirmation.
				sendJson(res, {
					ok,
					...(ok ? {} : { error: result?.error ?? 'action-failed' }),
					action,
					result: result ?? {},
				})
				return
			}

			sendJson(res, { ok: false, error: 'not-found' }, 404)
		} catch (error) {
			const code = Number(error?.status) || 500
			if (!res.headersSent) {
				sendJson(res, { ok: false, error: error?.message ?? 'internal-error' }, code)
			}
		}
	})

	server.listen(port, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	const boundPort = typeof address === 'object' && address ? address.port : port
	const url = `http://127.0.0.1:${boundPort}`

	return {
		port: boundPort,
		url,
		token,
		close: () => new Promise(resolve => server.close(() => resolve())),
	}
}

export function createIpcClient({
	stateFile,
	ipcUrl = null,
	ipcToken = null,
	fetchImpl = globalThis.fetch,
	timeoutMs = 3000,
} = {}) {
	const resolveTarget = () => {
		if (ipcUrl && ipcToken) return { url: ipcUrl.replace(/\/$/, ''), token: ipcToken }
		const state = stateFile ? readJsonSafe(stateFile) : null
		if (!state?.ipcPort || !state?.ipcToken) return null
		return { url: `http://127.0.0.1:${state.ipcPort}`, token: state.ipcToken, pid: state.pid ?? null }
	}

	const request = async (method, path, body) => {
		const target = resolveTarget()
		if (!target) return { ok: false, error: 'daemon-not-running' }
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), timeoutMs)
		try {
			const response = await fetchImpl(`${target.url}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${target.token}`,
					...(body ? { 'content-type': 'application/json' } : {}),
					accept: 'application/json',
				},
				...(body ? { body: JSON.stringify(body) } : {}),
				signal: controller.signal,
			})
			const json = await response.json().catch(() => null)
			if (!response.ok) {
				return { ok: false, error: json?.error ?? `http-${response.status}`, status: response.status }
			}
			return json ?? { ok: true }
		} catch (error) {
			return {
				ok: false,
				error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error),
			}
		} finally {
			clearTimeout(timer)
		}
	}

	return {
		resolveTarget,
		getStatus: ({ locale } = {}) => {
			const query = locale ? `?locale=${encodeURIComponent(String(locale))}` : ''
			return request('GET', `/v1/status${query}`)
		},
		sendAction: (action, extra = {}) => request('POST', '/v1/action', { ...extra, action }),
	}
}
