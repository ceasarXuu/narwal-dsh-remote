import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
	configuredTailnetHost, pairHosts, replyJson, v1PairingRequest, v2PairingPinRequest, v2PairingRequest,
} from './bridge-pairing.js'
import { buildCompatSnapshot } from './dsh-compat.js'
import { grantLocalWeb, revokeLocalWeb } from './local-web.js?websocket-preview'
import { handleRelayAccess, handleTokens, readBody } from './pairing-panel.js'
import { PAIR_ID } from './relay-pairing-store.js'
import { MAX_WORKSPACE_EXPANSION_BYTES, publishWorkspaceExpansion } from './workspace-expansion.js'

/* 地址与二维码职责已拆到 bridge-pairing.js；保持既有导出名不变。 */
export { configuredTailnetHost, pairHosts }

const requirePkg = createRequire(import.meta.url)
const VERSION = (() => {
	try {
		return requirePkg('./package.json').version
	} catch {
		return 'unknown'
	}
})()

/** 只有本机回环才允许「首次创建令牌」的引导路径。 */
function isLoopback(addr) {
	return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/**
 * 本机面板是否可信。
 *
 * 设置面板跑在 DSH 自己的渲染进程里，它需要读/写令牌列表 —— 但没有令牌时
 * 拿不到 secret，会形成死锁（创建按钮点了没反应）。所以对 loopback 请求放行，
 * 但要求 Origin 必须是 DSH 自己：
 *   - dsh-app://…（Electron 渲染进程）
 *   - http://127.0.0.1:<port> / http://localhost:<port>（浏览器打开同一 GUI）
 *   - 无 Origin（curl、本机脚本）
 * 其它 Origin（例如本机浏览器里的第三方网页）一律拒绝，避免 CSRF。
 */
function isTrustedLocal(req) {
	if (!isLoopback(req.socket?.remoteAddress ?? '')) return false
	const origin = String(req.headers?.origin ?? '')
	if (!origin) return true
	if (/^dsh-app:\/\//.test(origin)) return true
	if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return true
	return false
}

function isLocalWebPanel(bridge, origin) {
	if (!origin || origin === 'dsh-app://app') return true
	const web = bridge.ctx?.get?.('webServer')
	let port = web?.port
	if (!port && typeof web?.getOrigin === 'function') {
		try {
			const u = new URL(web.getOrigin())
			port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
		} catch { /* ignore */ }
	}
	if (!port) return false
	return ['127.0.0.1', '[::1]', 'localhost'].some(host => origin === `http://${host}:${port}`)
}

async function updateLocalWeb(bridge, req, res, corsHeaders) {
	if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return res.writeHead(415, corsHeaders).end()
	try {
		const { action, id, port } = JSON.parse(await readBody(req, 768))
		if (bridge.stopping || res.destroyed) return
		if (typeof id !== 'string' || !PAIR_ID.test(id)) return res.writeHead(400, corsHeaders).end()
		if (action === 'grant') return replyJson(res, corsHeaders, grantLocalWeb(bridge, id, port))
		if (action === 'revoke') {
			revokeLocalWeb(bridge, id)
			return res.writeHead(204, corsHeaders).end()
		}
		return res.writeHead(400, corsHeaders).end()
	} catch (error) {
		return replyJson(res, corsHeaders, { error: error?.code ?? 'invalid-request' }, error instanceof RangeError ? 413 : 400)
	}
}

function auditLine(ctx, event, details) {
	try {
		const line = `${new Date().toISOString()} AUDIT ${event} :: ${JSON.stringify(details ?? {})}\n`
		import('node:fs').then((fs) => fs.appendFileSync('/tmp/narwal-audit.log', line)).catch(() => {})
		ctx.logger('narwal-server.audit').info('%s :: %o', event, details ?? {})
	} catch { /* logger missing in test harness */ }
}

/**
 * 面板自更新端点。
 *
 * - 只接受本机回环 + 合法 Host/Origin（`localPanel`），不接受配对令牌；
 * - GET 读状态；POST 只收 `{action:'set-auto'|'check'|'apply'}` 的小 JSON；
 * - 一律 `no-store`。`apply` 只在**运行时热切换**真正受理时回 202 并异步执行
 *   （切换会停掉当前桥，绝不能等它跑完再回响应，否则响应会随旧桥一起消失）。
 *   需要整包更新的候选回 409 + `manual`，由面板引导用户去 DSH 插件管理里安装。
 *
 * **202 必须先于启动**：热切换会停掉当前桥，响应还没 flush 就 `activate`，客户端
 * 只会看到一个被截断的请求。所以受理之后先把响应写完，再放行控制器里的启动闸门。
 */
async function pluginUpdateRequest(bridge, req, res, corsHeaders) {
	const noStore = { ...corsHeaders, 'cache-control': 'no-store' }
	const updates = bridge.updates
	if (!updates) return res.writeHead(503, noStore).end()
	if (req.method === 'GET') return replyJson(res, noStore, updates.snapshot())
	if (req.method !== 'POST') return res.writeHead(405, noStore).end()
	if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return res.writeHead(415, noStore).end()
	let body
	try {
		body = JSON.parse(await readBody(req, 1024))
	} catch (error) {
		return res.writeHead(error instanceof RangeError ? 413 : 400, noStore).end()
	}
	if (bridge.stopping || res.destroyed) return
	if (body?.action === 'set-auto') {
		const result = updates.setAuto(body.enabled)
		if (!result.ok) {
			const status = (result.error === 'locked-by-config' || result.error === 'host-managed') ? 409
				: result.error === 'state-unwritable' ? 503 : 400
			return replyJson(res, noStore, { ok: false, error: result.error, state: updates.snapshot() }, status)
		}
		return replyJson(res, noStore, { ok: true, state: updates.snapshot() })
	}
	if (body?.action === 'check') {
		/* 面板上的按钮是显式意图，跳过节流。 */
		await updates.check(true)
		if (res.destroyed) return
		return replyJson(res, noStore, updates.snapshot())
	}
	if (body?.action === 'apply') {
		/*
		 * 控制器把两个并列的出口交回来：`start`（响应真的写完了）与 `abort`（写不出去）。
		 * 只有 202 真的 finish 之后才放行 `start`，客户端因此一定先拿到 202；
		 * 连接中途断开时走 `abort`，事务收敛成一次明确的「没开始」，绝不换运行时——
		 * 换了也只会把客户端那条请求截断，用户看不到任何结果。
		 */
		let start
		let abort
		const accepted = await updates.requestApply({
			beforeStart: (release, abandon) => { start = release; abort = abandon },
		})
		/*
		 * 202 只在「热切换真的受理并落盘」时给出。写失败、没候选、已有切换正在解析候选、
		 * 「已落盘只等重启」，以及需要整包更新的候选（插件不安装），都必须让面板看到
		 * 失败：回 202 加一次状态刷新，用户会以为更新已在跑，重启后却什么都没有。
		 */
		const status = accepted.ok ? 202 : accepted.error === 'state-unwritable' ? 503 : 409
		const payload = { ...accepted, state: updates.snapshot() }
		delete payload.start
		if (!accepted.ok) {
			/* 只有受理成功才有闸门要放行；失败路径一个事务都没建起来。 */
			if (!res.destroyed) replyJson(res, noStore, payload, status)
			return
		}
		if (res.destroyed) {
			/* 请求方已经走了：事务不能悬着，但也绝不能启动。 */
			abort?.('the request socket was already gone')
			return
		}
		/* `end()` 的回调在响应数据交给内核之后触发：这时 202 已经在 wire 上了。 */
		res.writeHead(status, { ...noStore, 'content-type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify(payload), () => {
			/*
			 * 回调触发不等于客户端收到了：socket 可能在写之前/之中断掉。这里再核一次
			 * 响应是否真的 finish（`res.writableFinished`）且连接还在，否则放弃启动。
			 */
			if (!res.writableFinished || res.destroyed) {
				abort?.('the 202 response did not reach the client')
				return
			}
			start?.()
		})
		res.once('close', () => {
			if (!res.writableFinished) abort?.('the client closed the connection before the 202 was written')
		})
		return
	}
	return res.writeHead(400, noStore).end()
}

function sleepMs(ms) {
	return new Promise(resolve => setTimeout(resolve, ms))
}

function defaultDaemonControl(bridge) {
	// Keep this helper self-contained with Node built-ins so hot-swappable runtime
	// overlays (which exclude daemon/) never fail static import resolution.
	const profileHome = process.env.NARWAL_PROFILE_HOME || process.env.DSH_HOME || join(homedir(), '.dsh')
	const daemonHome = process.env.NARWAL_DAEMON_HOME || join(profileHome, 'narwal-server', 'daemon')
	const stateFile = join(daemonHome, 'daemon.json')

	const readIpcState = () => {
		try {
			const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
			const ipcPort = Number(parsed?.ipcPort)
			const ipcToken = typeof parsed?.ipcToken === 'string' ? parsed.ipcToken : ''
			if (!Number.isInteger(ipcPort) || ipcPort <= 0 || !ipcToken) return null
			return { ipcPort, ipcToken }
		} catch {
			return null
		}
	}

	const ipcRequest = async (method, path, body) => {
		const ipc = readIpcState()
		if (!ipc) return null
		const res = await fetch(`http://127.0.0.1:${ipc.ipcPort}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${ipc.ipcToken}`,
				...(body !== undefined ? { 'content-type': 'application/json' } : {}),
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(1200),
		})
		if (!res.ok) return null
		return res.json()
	}

	const getStatus = async () => {
		try {
			const res = await ipcRequest('GET', '/v1/status')
			if (res?.ok) {
				const s = res.status && typeof res.status === 'object' ? res.status : res
				return {
					ok: true,
					running: true,
					pid: s.daemonPid ?? s.pid ?? null,
					trayActive: Boolean(s.trayHelper?.active ?? s.trayActive),
					autostartEnabled: Boolean(s.autostartEnabled),
					preventSleepOnAc: s.preventSleepOnAc !== false,
					wakeReconnectEnabled: s.wakeReconnectEnabled !== false,
				}
			}
		} catch { /* daemon not running */ }
		return { ok: true, running: false }
	}

	const start = async () => {
		const current = await getStatus()
		if (current.running) return { ...current, alreadyRunning: true }
		const cliPath = fileURLToPath(new URL('./daemon/cli.js', import.meta.url))
		if (!existsSync(cliPath)) return { ok: false, error: 'daemon-cli-missing', running: false }

		const port = Number(bridge.config?.port) || 48317
		const extraEnv = (process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE === '1')
			? { ELECTRON_RUN_AS_NODE: '1' }
			: {}
		const args = [cliPath, 'start', '--foreground', '--no-launch-dsh']
		if (Number.isInteger(port) && port > 0) args.push('--port', String(port))

		let spawnFailed = false
		try {
			const child = spawn(process.execPath, args, {
				detached: true,
				stdio: 'ignore',
				windowsHide: true,
				env: { ...process.env, NARWAL_DAEMON_HOME: daemonHome, ...extraEnv },
			})
			child.once?.('error', error => {
				spawnFailed = true
				bridge.log?.warn?.('daemon spawn failed: %s', error?.message ?? String(error))
			})
			child.unref?.()
		} catch (error) {
			bridge.log?.warn?.('daemon spawn threw: %s', error?.message ?? String(error))
			return { ok: false, error: 'daemon-start-failed', running: false }
		}

		for (let i = 0; i < 16; i += 1) {
			await sleepMs(250)
			if (spawnFailed) return { ok: false, error: 'daemon-start-failed', running: false }
			const snap = await getStatus()
			if (snap.running) return { ...snap, started: true }
		}
		return { ok: true, running: false, starting: true }
	}

	const stop = async () => {
		try {
			await ipcRequest('POST', '/v1/action', { action: 'quit-daemon' })
		} catch { /* already stopped */ }
		for (let i = 0; i < 12; i += 1) {
			await sleepMs(200)
			const snap = await getStatus()
			if (!snap.running) return { ok: true, running: false, stopped: true }
		}
		const snap = await getStatus()
		return { ok: true, running: snap.running, stopped: !snap.running }
	}

	return { getStatus, start, stop }
}

async function daemonRequest(bridge, req, res, corsHeaders) {
	const noStore = { ...corsHeaders, 'cache-control': 'no-store' }
	const control = bridge.daemonControl ?? defaultDaemonControl(bridge)
	if (req.method === 'GET') {
		return replyJson(res, noStore, await control.getStatus())
	}
	if (req.method !== 'POST') return res.writeHead(405, noStore).end()
	if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return res.writeHead(415, noStore).end()
	let body
	try {
		body = JSON.parse(await readBody(req, 512))
	} catch (error) {
		return res.writeHead(error instanceof RangeError ? 413 : 400, noStore).end()
	}
	if (bridge.stopping || res.destroyed) return
	const action = body?.action
	if (action !== 'start' && action !== 'stop') {
		return replyJson(res, noStore, { ok: false, error: 'invalid-action' }, 400)
	}
	const result = action === 'start' ? await control.start() : await control.stop()
	if (bridge.stopping || res.destroyed) return
	return replyJson(res, noStore, result, result?.ok === false ? 503 : 200)
}

function buildPairedDevices(bridge, v2) {
	const activeById = new Map()
	const relaySocket = bridge.relay?.socket ?? null
	for (const d of bridge.devices?.values?.() ?? []) {
		if (!d || typeof d.tokenId !== 'string' || !d.tokenId) continue
		const mode = (d.transport === 'relay' || (!d.transport && relaySocket && d.socket === relaySocket)) ? 'relay' : 'lan'
		const connectedAt = Number.isFinite(d.connectedAt) ? d.connectedAt : null
		const prev = activeById.get(d.tokenId)
		if (!prev) {
			activeById.set(d.tokenId, { label: d.label, mode, connectedAt })
			continue
		}
		const nextMode = (prev.mode === 'lan' || mode === 'lan') ? 'lan' : 'relay'
		const nextConnectedAt = connectedAt !== null && (prev.connectedAt === null || connectedAt > prev.connectedAt)
			? connectedAt
			: prev.connectedAt
		activeById.set(d.tokenId, { label: prev.label || d.label, mode: nextMode, connectedAt: nextConnectedAt })
	}

	const seen = new Set()
	const out = []
	const pushEntry = (id, label) => {
		if (typeof id !== 'string' || !id || seen.has(id)) return
		seen.add(id)
		const active = activeById.get(id)
		out.push({
			id,
			label: String(label || active?.label || id).trim().slice(0, 80) || id,
			connected: Boolean(active),
			connectionMode: active ? active.mode : 'offline',
			connectedAt: active ? active.connectedAt : null,
		})
	}

	for (const record of v2?.pairings?.list?.() ?? []) {
		if (!record || typeof record.id !== 'string') continue
		// Authoritative completed v2 pairing requires phoneKey (or currently connected).
		if (!record.phoneKey && !activeById.has(record.id)) continue
		pushEntry(record.id, record.label)
	}
	for (const token of bridge.store?.list?.() ?? []) {
		if (!token || typeof token.id !== 'string') continue
		// Authoritative completed v1 pairing requires deviceId (or currently connected).
		if (!token.deviceId && !activeById.has(token.id)) continue
		pushEntry(token.id, token.label)
	}
	return out
}

export async function handlePanelRequest(bridge, req, res) {
	if (bridge.stopping) {
		res.writeHead(503).end()
		return
	}
	let url
	try {
		url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
	} catch {
		res.writeHead(400).end()
		return
	}
	const localPanel = isTrustedLocal(req) && /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(req.headers?.host ?? '')
	const origin = req.headers.origin
	const localWebPanel = localPanel && isLocalWebPanel(bridge, origin)
	/* CORS: 面板跨端口号取路由；/device-name、/local-web 与 /daemon 仅对同源 DSH 面板（含 OPTIONS 预检）放行 CORS。 */
	const strictPanelRoute = url.pathname === '/device-name' || url.pathname === '/local-web' || url.pathname === '/daemon' || url.pathname === '/daemon/system-wake'
	const corsHeaders = {}
	const originAllowed = typeof origin === 'string' && (strictPanelRoute
		? localWebPanel
		: (/^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})$/.test(origin) || /^dsh-app:\/\/[^/]*$/.test(origin)))
	if (originAllowed) {
		corsHeaders['access-control-allow-origin'] = origin
		corsHeaders['access-control-allow-methods'] = 'GET,POST,OPTIONS'
		corsHeaders['access-control-allow-headers'] = 'content-type'
		corsHeaders['vary'] = 'origin'
	}
	if (req.method === 'OPTIONS') {
		if (strictPanelRoute && !localWebPanel) {
			res.writeHead(403, { 'cache-control': 'no-store' })
			res.end()
			return
		}
		res.writeHead(204, corsHeaders)
		res.end()
		return
	}
	if (url.pathname === '/relay-access') {
		if (!localPanel) return res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end()
		try { await handleRelayAccess(bridge, req, res, { corsHeaders }) }
		catch (error) {
			bridge.log.warn('relay access request failed: %s', error?.message ?? String(error))
			if (!res.headersSent) replyJson(res, { ...corsHeaders, 'cache-control': 'no-store' }, { ok: false, error: 'relay-access-failed' }, 503)
		}
		return
	}
	if (url.pathname === '/daemon/system-wake') {
		const noStore = { ...corsHeaders, 'cache-control': 'no-store' }
		if (!localWebPanel) return res.writeHead(403, noStore).end()
		if (req.method !== 'POST') return res.writeHead(405, noStore).end()
		const result = bridge.relayV2?.reconnectDialers?.() ?? { ok: true, reconnected: 0, probed: 0, started: 0 }
		return replyJson(res, noStore, { ok: true, ...result })
	}
	if (url.pathname === '/daemon') {
		if (!localWebPanel) return res.writeHead(403, { ...corsHeaders, 'cache-control': 'no-store' }).end()
		try {
			await daemonRequest(bridge, req, res, corsHeaders)
		} catch (error) {
			bridge.log?.warn?.('daemon panel request failed: %s', error?.message ?? String(error))
			if (!res.headersSent) {
				replyJson(res, { ...corsHeaders, 'cache-control': 'no-store' }, { ok: false, error: 'daemon-endpoint-failed' }, 503)
			} else if (!res.writableEnded) {
				res.destroy?.()
			}
		}
		return
	}
	if (req.method === 'POST' && url.pathname === '/local-web') {
		if (!localWebPanel) return res.writeHead(403, corsHeaders).end()
		return updateLocalWeb(bridge, req, res, corsHeaders)
	}
	if (req.method === 'POST' && url.pathname === '/device-name') {
		if (!localWebPanel) return res.writeHead(403, corsHeaders).end()
		if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return res.writeHead(415, corsHeaders).end()
		let body
		try {
			body = JSON.parse(await readBody(req, 512))
		} catch (error) {
			return replyJson(res, corsHeaders, { ok: false, error: 'invalid-device-name' }, error instanceof RangeError ? 413 : 400)
		}
		if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'name')) {
			return replyJson(res, corsHeaders, { ok: false, error: 'invalid-device-name' }, 400)
		}
		if (bridge.stopping || res.destroyed) return
		try {
			const result = bridge.setDeviceName(body.name)
			if (!result.ok) return replyJson(res, corsHeaders, { ok: false, error: result.error }, 400)
			return replyJson(res, corsHeaders, { ok: true, ...result.snapshot })
		} catch (error) {
			bridge.log.warn('Could not save device name: %s', error?.message ?? String(error))
			return replyJson(res, corsHeaders, { ok: false, error: 'device-name-save-failed' }, 503)
		}
	}
	if (req.method === 'POST' && url.pathname === '/workspace-expansion') {
		if (!localPanel) return res.writeHead(403, corsHeaders).end()
		try {
			const value = JSON.parse(await readBody(req, MAX_WORKSPACE_EXPANSION_BYTES))
			if (bridge.stopping || res.destroyed) return
			publishWorkspaceExpansion(bridge, value)
			return res.writeHead(204, corsHeaders).end()
		} catch (error) {
			const code = error instanceof RangeError ? 413 : error instanceof TypeError || error instanceof SyntaxError ? 400 : 503
			if (code === 503) bridge.log.warn('Could not save workspace expansion: %s', error?.message)
			return res.writeHead(code, corsHeaders).end()
		}
	}
	if (req.method === 'GET' && ['/v2/qr.svg', '/v2/pairing-uri'].includes(url.pathname)) {
		try { await v2PairingRequest(bridge, req, res, url, corsHeaders, localPanel) }
		catch { if (!res.headersSent) res.writeHead(500).end() }
		return
	}
	if (req.method === 'GET' && url.pathname === '/v2/pairing-pin') {
		try { await v2PairingPinRequest(bridge, req, res, url, corsHeaders, localPanel) }
		catch { if (!res.headersSent) res.writeHead(500).end() }
		return
	}
	if (url.pathname === '/plugin-update') {
		/* 只走本机回环 + 合法 Host/Origin；配对令牌一律不参与（它属于手机侧凭据）。 */
		if (!localPanel) return res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end()
		/*
		 * 这条分流在通用 try/catch **之前**，所以必须自带兜底：`updates.check()` /
		 * `requestApply()` 会真的碰网络与磁盘，任何没被控制器收敛的异常都会变成
		 * 未处理的 rejection（`impl.js` 是 `void handlePanelRequest(...)`）。
		 */
		try {
			await pluginUpdateRequest(bridge, req, res, corsHeaders)
		} catch (error) {
			bridge.log.warn('plugin update request failed: %s', error?.message ?? String(error))
			/* 头已发出时只能截断，交给客户端按失败处理；否则给一个明确的 503。 */
			if (!res.headersSent) {
				replyJson(res, { ...corsHeaders, 'cache-control': 'no-store' }, { ok: false, error: 'update-endpoint-failed' }, 503)
			} else if (!res.writableEnded) {
				res.destroy?.()
			}
		}
		return
	}
	const allowed = req.method === 'GET' ? ['/qr.svg', '/stats', '/tokens', '/relay-status'] : req.method === 'POST' ? ['/tokens', '/devices', '/reload'] : []
	if (!allowed.includes(url.pathname)) {
		res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
		res.end('narwal server: /ws (socket), /qr.svg + /stats + /tokens (HTTP)\n')
		return
	}
	let matched = bridge.findToken(url.searchParams.get('token') ?? '')
	const isPairingProbe = url.pathname === '/stats' && url.searchParams.has('deviceId')
	if (!matched && !isPairingProbe && url.pathname !== '/qr.svg' && isTrustedLocal(req)) {
		/* 本机面板：可信，但仍记录一次审计 */
		matched = { id: 'local-panel', label: 'local-panel', secret: '' }
		auditLine(bridge.ctx, 'panel/local-access', { path: url.pathname, at: Date.now() })
	}
	if (!matched) {
		res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
		res.end('invalid token\n')
		return
	}
	if (isPairingProbe) {
		const deviceError = bridge.store.checkDevice(matched, url.searchParams.get('deviceId'))
		if (deviceError) replyJson(res, corsHeaders, { ok: false, error: deviceError }, 403)
		else replyJson(res, corsHeaders, { ok: true })
		return
	}
	const v2 = localPanel ? bridge.relayV2 : null
	try {
		if (url.pathname === '/relay-status') {
			const relay = bridge.relay
			const state = !relay
				? 'off'
				: relay.closed
					? 'off'
					: relay.socket
						? 'connected'
						: `retrying (${relay.attempts})`
			replyJson(res, corsHeaders, {
				enabled: Boolean(bridge.config?.relay?.enabled),
				url: String(bridge.config?.relay?.url || '').replace(/^[a-z]+:\/\//, ''),
				hasTicket: Boolean(String(bridge.config?.relay?.ticket || '').trim()),
				state,
			})
			return
		}
		if (url.pathname === '/stats') {
			const nameSnap = typeof bridge.deviceNameSnapshot === 'function'
				? bridge.deviceNameSnapshot()
				: { deviceName: bridge.hostLabel(), defaultDeviceName: bridge.hostLabel(), customDeviceName: null }
			replyJson(res, corsHeaders, {
				version: VERSION,
				pairHost: pairHosts(bridge)[0],
				port: Number(bridge.config?.port) || 48317,
				advertiseName: nameSnap.deviceName,
				deviceName: nameSnap.deviceName,
				defaultDeviceName: nameSnap.defaultDeviceName,
				customDeviceName: nameSnap.customDeviceName,
				tokens: bridge.store.list().length + (v2?.pairings.list().length ?? 0),
				...(localPanel ? {
					encryptedPairing: Boolean(v2),
					compat: buildCompatSnapshot(bridge),
					pairedDevices: buildPairedDevices(bridge, v2),
				} : {}),
				traffic: bridge.traffic.snapshot(),
				devices: [...bridge.devices.values()].filter(d => !d.transport || localPanel).map((d) => ({
					sessionId: d.sessionId,
					tokenId: d.tokenId ?? null,
					label: d.label,
					streams: d.streams.size,
					connectedAt: d.connectedAt ?? null,
				})),
			})
			return
		}
		if (url.pathname === '/reload' && req.method === 'POST') {
			auditLine(bridge.ctx, 'bridge/reload', { byToken: matched.id, at: Date.now() })
		replyJson(res, corsHeaders, { ok: true, action: 'reloadscheduled' })
			/* 给 res 写完瞬息再重建(自桥替换:关闭 + 新建覆盖同一端口) */
			setTimeout(() => {
				if (!bridge.stopping && typeof bridge.onReloadRequest === 'function') {
					try { bridge.disposeAll() } catch { }
					if (typeof bridge.reuseBuildRef === 'function') bridge.reuseBuildRef()
				}
			}, 200)
			return
		}
		if (url.pathname === '/devices' && req.method === 'POST') {
			let body = {}
			try {
				body = JSON.parse(await readBody(req))
			} catch { body = {} }
			if (bridge.stopping || res.destroyed) return
			if (typeof body?.sessionId === 'string') {
				const device = bridge.devices.get(body.sessionId)
				if (!device) {
					replyJson(res, corsHeaders, { ok: false, error: 'no such device' })
					return
				}
				if (device.transport && !localPanel) return replyJson(res, corsHeaders, { ok: false, error: 'local-panel-required' }, 403)
				if (!device.transport) auditLine(bridge.ctx, 'device/kick', { sessionId: device.sessionId, label: device.label, byToken: matched.id, at: Date.now() })
				bridge.teardown(device)
				bridge.devices.delete(device.sessionId)
				if (!device.transport) bridge.log.info('device %s (%s) kicked by panel', device.sessionId, device.label)
				replyJson(res, corsHeaders, { ok: true })
				return
			}
			res.writeHead(400, corsHeaders)
			res.end()
			return
		}
		if (url.pathname === '/tokens') {
			await handleTokens(bridge, req, res, { corsHeaders, localPanel, localWebPanel, v2,
				audit: (event, details) => auditLine(bridge.ctx, event, details) })
			return
		}
		/* /qr.svg */
		await v1PairingRequest(bridge, res, matched)
	} catch (error) {
		bridge.log.warn('http %s failed: %s', url.pathname, error?.message ?? String(error))
		res.writeHead(500).end()
	}
}
