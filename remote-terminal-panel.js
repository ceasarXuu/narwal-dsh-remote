/**
 * Local DSH desktop HTTP/SSE routes for Remote Terminal viewer (`/plugin/narwal-terminal`).
 * Strictly loopback + DSH browser peer authorized (mirrors `maid/host/routes.js`).
 */

export const TERMINAL_PANEL_BASE = '/plugin/narwal-terminal'
const MAX_BODY_BYTES = 128 * 1024
const MAX_INPUT_BYTES = 64 * 1024
const KEEPALIVE_MS = 15_000

class BadRequestError extends Error {
	constructor(message) {
		super(message)
		this.status = 400
	}
}

async function readJsonBody(req) {
	const ct = req.headers?.['content-type']?.split(';')[0].trim().toLowerCase()
	if (ct && ct !== 'application/json') throw new BadRequestError('请以 JSON 提交请求。')
	if (Number(req.headers?.['content-length']) > MAX_BODY_BYTES) throw new BadRequestError('请求内容过长。')
	const parts = []
	let size = 0
	const iter = typeof req.iterator === 'function' ? req.iterator({ destroyOnReturn: false }) : req
	for await (const part of iter) {
		const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
		size += buf.length
		if (size > MAX_BODY_BYTES) throw new BadRequestError('请求内容过长。')
		parts.push(buf)
	}
	if (size === 0) return {}
	let value
	try { value = JSON.parse(Buffer.concat(parts, size).toString('utf8')) }
	catch { throw new BadRequestError('请求内容无法解析。') }
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new BadRequestError('请求内容无效。')
	}
	return value
}

function isLoopbackAddress(address) {
	return address === '::1' || /^(?:::ffff:)?127\./i.test(address || '')
}

function writeJson(res, code, value) {
	res.writeHead(code, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
	})
	res.end(JSON.stringify(value))
}

function writeSse(res, event, data) {
	if (res.writableEnded || res.destroyed) return false
	try {
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
		return true
	} catch {
		return false
	}
}

function startSse(res) {
	res.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-store, must-revalidate',
		Connection: 'keep-alive',
		'X-Accel-Buffering': 'no',
		'X-Content-Type-Options': 'nosniff',
	})
	res.flushHeaders?.()
}

export function createRemoteTerminalPanel({ remoteTerminal, authorize, logger } = {}) {
	const listClients = new Set()
	const sessionClients = new Map()
	let closed = false

	function trackClient(set, res, onCleanup) {
		const timer = setInterval(() => {
			if (res.writableEnded || res.destroyed) { cleanup(); return }
			try { res.write(': keepalive\n\n') } catch { cleanup() }
		}, KEEPALIVE_MS)
		timer.unref?.()
		const cleanup = () => {
			clearInterval(timer)
			set.delete(entry)
			onCleanup?.()
		}
		const entry = { res, cleanup }
		set.add(entry)
		res.once?.('close', cleanup)
		res.once?.('error', cleanup)
		return entry
	}

	function publishOutput(payload) {
		if (closed || !payload?.terminalId) return
		const clients = sessionClients.get(payload.terminalId)
		if (!clients || clients.size === 0) return
		for (const entry of [...clients]) {
			if (!writeSse(entry.res, 'output', payload)) entry.cleanup()
		}
	}

	function publishMeta(payload) {
		if (closed || !payload) return
		for (const entry of [...listClients]) {
			if (!writeSse(entry.res, 'meta', payload)) entry.cleanup()
		}
		const tid = payload.terminal?.id ?? payload.terminalId
		if (!tid) return
		const clients = sessionClients.get(tid)
		if (!clients || clients.size === 0) return
		for (const entry of [...clients]) {
			if (!writeSse(entry.res, 'meta', payload)) entry.cleanup()
		}
	}

	function close() {
		if (closed) return
		closed = true
		for (const entry of [...listClients]) {
			entry.cleanup()
			try { entry.res.end() } catch { /* ignore */ }
		}
		for (const set of [...sessionClients.values()]) {
			for (const entry of [...set]) {
				entry.cleanup()
				try { entry.res.end() } catch { /* ignore */ }
			}
		}
		sessionClients.clear()
	}

	function checkAuth(req, res, peer) {
		if (peer === undefined) {
			const connection = authorize?.()?.connection
			if (!connection || typeof connection.admit !== 'function') {
				writeJson(res, 403, { error: 'DSH 未授权当前浏览器访问。' })
				return false
			}
			const admission = connection.admit(req)
			if (admission.rejection !== undefined) {
				writeJson(res, admission.rejection, { error: 'DSH 未授权当前浏览器访问。' })
				return false
			}
			if (admission.peer !== connection.browserPeer) {
				writeJson(res, 403, { error: 'Narwal 仅向本机的 DSH 浏览器界面开放。' })
				return false
			}
		}
		if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
			writeJson(res, 403, { error: 'Narwal 仅向本机的 DSH 浏览器界面开放。' })
			return false
		}
		return true
	}

	async function handler(req, res, peer) {
		if (closed) return writeJson(res, 503, { error: '远程终端服务已关闭。' })
		try {
			if (!checkAuth(req, res, peer)) return
			const url = new URL(req.url || '/', 'http://localhost')
			const rel = url.pathname.startsWith(TERMINAL_PANEL_BASE)
				? url.pathname.slice(TERMINAL_PANEL_BASE.length).replace(/^\/+/, '')
				: ''
			const method = req.method || 'GET'

			if (method === 'GET' && rel === 'sessions') {
				return writeJson(res, 200, { terminals: remoteTerminal.list() })
			}

			if (method === 'GET' && rel === 'events') {
				startSse(res)
				trackClient(listClients, res)
				writeSse(res, 'snapshot', { terminals: remoteTerminal.list() })
				return
			}

			if (method === 'POST' && rel === 'sessions') {
				const body = await readJsonBody(req)
				const value = await remoteTerminal.openForDesktop({
					workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : null,
					cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
				})
				return writeJson(res, 201, value)
			}

			const sessionMatch = rel.match(/^sessions\/([^/]+)(?:\/([^/]+))?$/)
			if (!sessionMatch) return writeJson(res, 404, { error: '找不到远程终端接口。' })
			let id
			try { id = decodeURIComponent(sessionMatch[1]).trim() }
			catch { return writeJson(res, 400, { error: '无效的终端 ID。' }) }
			const action = sessionMatch[2] || ''
			if (!id) return writeJson(res, 400, { error: '缺少终端 ID。' })

			if (method === 'GET' && action === 'events') {
				const sinceSeq = Number(url.searchParams.get('sinceSeq') ?? '0')
				const initial = remoteTerminal.readForDesktop(id, Number.isInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0)
				if (!initial) return writeJson(res, 404, { error: '该远程终端不存在或已关闭。' })
				startSse(res)
				let set = sessionClients.get(id)
				if (!set) { set = new Set(); sessionClients.set(id, set) }
				trackClient(set, res, () => {
					if (set.size === 0 && sessionClients.get(id) === set) sessionClients.delete(id)
				})
				writeSse(res, 'snapshot', {
					terminal: initial.terminal,
					seq: initial.latestSeq ?? 0,
					dormant: initial.dormant === true,
				})
				for (const chunk of initial.chunks || []) {
					writeSse(res, 'output', {
						terminalId: id,
						seq: chunk.seq,
						data: chunk.data,
						replay: true,
						state: initial.terminal.state,
						exitCode: initial.terminal.exitCode,
						cols: initial.terminal.cols,
						rows: initial.terminal.rows,
						terminal: initial.terminal,
					})
				}
				writeSse(res, 'replay-end', { seq: initial.latestSeq ?? 0 })
				return
			}

			if (method === 'POST' && action === 'revive') {
				const value = await remoteTerminal.reviveForDesktop(id)
				return writeJson(res, 200, value)
			}

			if (method === 'POST' && action === 'input') {
				const body = await readJsonBody(req)
				if (typeof body.data !== 'string') throw new BadRequestError('终端输入必须为字符串。')
				if (Buffer.byteLength(body.data, 'utf8') > MAX_INPUT_BYTES) {
					throw new BadRequestError('单次终端输入过大。')
				}
				const value = await remoteTerminal.invoke('writeRemoteTerminal', { terminalId: id, data: body.data })
				return writeJson(res, 200, value)
			}

			if (method === 'POST' && action === 'size') {
				const body = await readJsonBody(req)
				const mode = body.mode === 'desktop' ? 'desktop' : 'remote'
				const value = await remoteTerminal.resizeFromDesktop(id, {
					mode,
					cols: body.cols,
					rows: body.rows,
				})
				return writeJson(res, 200, value)
			}

			if (method === 'POST' && action === 'resume') {
				const value = await remoteTerminal.invoke('runRemoteTerminalResume', { terminalId: id })
				return writeJson(res, 200, value)
			}

			if (method === 'DELETE' && !action) {
				const value = await remoteTerminal.invoke('closeRemoteTerminal', { terminalId: id })
				return writeJson(res, 200, value)
			}

			return writeJson(res, 404, { error: '找不到远程终端接口。' })
		} catch (error) {
			if (error instanceof BadRequestError) return writeJson(res, error.status, { error: error.message })
			const code = String(error?.code || '')
			if (code === 'narwal/remote-terminal-not-found') return writeJson(res, 404, { error: error.message, code })
			if (code === 'narwal/remote-terminal-invalid-size'
				|| code === 'narwal/remote-terminal-bad-input'
				|| code === 'narwal/remote-terminal-no-resume'
				|| code === 'narwal/remote-terminal-stopped'
				|| code === 'narwal/remote-terminal-busy'
				|| code === 'narwal/remote-terminal-limit') {
				return writeJson(res, 400, { error: error.message, code })
			}
			logger?.warn?.('Narwal remote terminal route error: %s', error?.message ?? String(error))
			return writeJson(res, 500, { error: '远程终端操作失败，请检查 DSH 宿主日志。' })
		}
	}

	return { handler, publishOutput, publishMeta, close }
}
