import { createServer, STATUS_CODES } from 'node:http'
import { hostname } from 'node:os'
import { createArtifactDownloads, supportsArtifactDownloads } from './artifact-downloads.js'
import { createRemoteTerminalManager } from './remote-terminal.js'
import { createRemoteTerminalPanel, TERMINAL_PANEL_BASE } from './remote-terminal-panel.js'
import { createSessionReadSync } from './session-read-sync.js'
import { deliverTerminalOutputOverRelay, flushTerminalRelayMeters, isRelayTransport } from './relay-billing-transfer.js'
import { AttachmentUploads } from './attachment-uploads.js'
import { configuredTailnetHost, handlePanelRequest } from './bridge-panel.js?websocket-preview'
import { pairHosts } from './bridge-pairing.js'
import { handleDeviceFrame } from './bridge-rpc.js?attachment-upload'
import { createGitHubProjectsInstaller } from './github-projects-install.js'
import { readDesktopAccount } from './desktop-account.js'
import { DeviceNameStore } from './device-name.js'
import {
	collectMaidInjectServices,
	detectDshVersion,
	hasMaidHostServices,
	hasMaidSessionServices,
	isHostFloorCompatible,
	MAID_REQUIRED_SERVICES,
	MIN_DSH_VERSION,
	mountPlugin,
	probeDshCapabilities,
} from './dsh-compat.js'
import { createResponseDrain } from './http-teardown.js'
import { closeAllLocalWeb, closeLocalWebDevice } from './local-web.js?websocket-preview'
import { startMaid } from './maid/host/start.js'
import { notificationTitles, sendLegacyNotice, taskTurnNotices } from './notification-content.js?final-reply'
import { createPushNotifications, listenForPushRequests } from './push-notifications.js?live-activity'
import { encodeArtifactReply, LOCAL_WEB_WIRE_FLAG } from './relay-secure-socket.js'
import { loadRelayV2 } from './relay-v2.js?attachment-upload'
// A linked DSH profile can still have the pre-pairing modules in its ESM cache.
import { TokenStore } from './token-store.js?device-pairing'
import { TrafficUsage } from './traffic-usage.js'
import { TodayTokenUsage } from './token-usage.js'
import { openQuestionEvents, watchPendingQuestions } from './user-questions.js?event-result-args'
import { WatchCompanionManager } from './watch-companion.js'
const SESSION_EVENTS = ['api-session/added', 'api-session/removed', 'api-session/status', 'api-session/activity', 'api-session/error']
const PUSH_FOREGROUND_FRESH_MS = 35_000
const PLUGIN_EVENTS = [
	'plugin-manager/changed',
	'plugin-manager/install-log',
	'plugin-manager/install-state',
	'plugin-manager/update-state',
	'plugin-market/changed',
	'settings/document-updated',
]

/**
 * #15 D1 hello capabilities. Thumbnails need the encrypted transport and a
 * working local backend; fidelity uploads are advertised independently and only
 * when the resumable upload path is present.
 */
export function helloCapabilities(bridge, transport) {
	const supported = Boolean(bridge.artifacts?.supports?.(bridge.ctx)) || supportsArtifactDownloads(bridge.ctx)
	const artifactDownloads = Boolean(transport) && supported
	const imageVariants = artifactDownloads && bridge.artifacts?.imageVariants === true
		&& bridge.artifacts?.thumbnails?.available !== false
	const resumable = Boolean(transport) && bridge.attachmentUploads.available === true
	const dshVersion = bridge.dshVersion ?? detectDshVersion(bridge.ctx)
	const pluginVersion = bridge.pluginVersion
	const hostIncompatible = bridge.hostIncompatible === true
	const dshCapabilities = hostIncompatible
		? { remoteTerminal: false, modelCatalog: false, maid: false, workspaceCreate: false, userQuestions: false }
		: probeDshCapabilities(bridge.ctx, { transport })
	return {
		artifactDownloads,
		...(imageVariants && { imageVariants: 1 }),
		...(resumable && { resumableUploads: true, binaryUploads: true, originalImageUploads: 1 }),
		...(dshVersion ? { dshVersion } : {}),
		...(pluginVersion ? { pluginVersion } : {}),
		minDshVersion: MIN_DSH_VERSION,
		...(hostIncompatible ? { hostIncompatible: true } : {}),
		dshCapabilities,
	}
}

class NarwalBridge {
	constructor(ctx, config, deps) {
		const { avatarVersion, ...account } = readDesktopAccount()
		this.account = account
		this.relayAccount = { ...account, avatar: null }
		this.lazyAvatarAccount = { ...this.relayAccount, avatarVersion }
		this.ctx = ctx
		this.config = config
		this.deps = deps
		this.store = deps.store
		this.deviceNameStore = new DeviceNameStore(this.store.dir)
		this.log = ctx.logger('narwal-server')
		this.tailnetHost = configuredTailnetHost(config?.tailnetHost, this.log)
		this.traffic = new TrafficUsage(this.store.dir, this.log)
		this.todayTokenUsage = new TodayTokenUsage(ctx)
		this.sessionReadSync = createSessionReadSync({
			ctx,
			onBroadcast: (event, payload) => {
				for (const device of this.devices.values()) {
					if (device.active) this.send(device, { event, payload })
				}
			},
			log: this.log,
		})
		this.attachmentUploads = new AttachmentUploads(this)
		this.artifacts = createArtifactDownloads()
		this.watchCompanion = new WatchCompanionManager(this)
		this.devices = new Map()
		this.terminalPanel = createRemoteTerminalPanel({
			remoteTerminal: null,
			authorize: () => this._terminalPanelAuth ?? this.ctx,
			logger: this.log,
		})
		this._terminalPanelAuth = null
		this._terminalPanelAuthDispose = null
		this._terminalPanelRouteDispose = null
		this.remoteTerminal = createRemoteTerminalManager(
			ctx,
			payload => {
				this.terminalPanel.publishOutput(payload)
				const dataBytes = typeof payload?.data === 'string' && payload.data.length > 0
					? Buffer.byteLength(payload.data, 'utf8')
					: 0
				for (const device of this.devices.values()) {
					if (!device.active || !device.transport || !device.peer) continue
					const subs = device.terminalSubscriptions
					let subscribed = false
					if (subs instanceof Map) {
						const entry = subs.get(payload.terminalId)
						if (typeof entry === 'number') {
							subscribed = typeof payload?.seq !== 'number' || payload.seq > entry
						} else if (entry && typeof entry === 'object') {
							const sameInstance = !entry.createdAt || !payload?.terminal?.createdAt
								|| String(entry.createdAt) === String(payload.terminal.createdAt)
							subscribed = sameInstance && (typeof payload?.seq !== 'number' || payload.seq > entry.minSeq)
						}
					} else if (subs instanceof Set) {
						subscribed = subs.has(payload.terminalId)
					} else {
						subscribed = !isRelayTransport(device)
					}
					if (!subscribed) continue
					if (isRelayTransport(device)) {
						deliverTerminalOutputOverRelay(this, device, payload, dataBytes)
					} else {
						this.send(device, { event: 'narwal/remoteTerminalOutput', payload })
					}
				}
			},
			payload => {
				this.terminalPanel.publishMeta(payload)
				for (const device of this.devices.values()) {
					if (device.active && device.transport && device.peer) {
						this.send(device, { event: 'narwal/remoteTerminalMeta', payload })
					}
				}
			},
			{
				stateDir: this.store.dir,
				getRemoteViewerCount: id => this.countRemoteTerminalViewers(id),
			},
		)
		this.terminalPanel = createRemoteTerminalPanel({
			remoteTerminal: this.remoteTerminal,
			authorize: () => this._terminalPanelAuth ?? this.ctx,
			logger: this.log,
		})
		this.#mountTerminalPanelRoute()
		this.maidRequests = new Set()
		this.stopping = false
		this.releaseStandby = typeof deps.releaseStandby === 'function' ? deps.releaseStandby : null
		this.listenRetryOptions = deps.listenRetryOptions ?? null
		this._listenRetryCancel = null
		this.fanoutOffs = []
		this._hostIncompatibleOverride = undefined
		this._maidIncompatibleOverride = undefined
		this._hostInjectDispose = null
		this._hostReadyHandled = false
		Object.defineProperties(this, {
			hostIncompatible: {
				enumerable: true,
				configurable: true,
				get: () => (this._hostIncompatibleOverride !== undefined
					? this._hostIncompatibleOverride
					: !isHostFloorCompatible(this.ctx)),
				set: (value) => {
					this._hostIncompatibleOverride = value
				},
			},
			maidIncompatible: {
				enumerable: true,
				configurable: true,
				get: () => (this._maidIncompatibleOverride !== undefined
					? this._maidIncompatibleOverride
					: (!this.ctx.get?.('maidConversation') || !hasMaidSessionServices(this.ctx))),
				set: (value) => {
					this._maidIncompatibleOverride = value
				},
			},
		})
		this._watchGateway = null
		this._watchPendingQuestions = null
		this.watchPendingQuestions = (enabled) => {
			if (!enabled) {
				this._watchPendingQuestions?.(false)
				return
			}
			const gateway = this.ctx.get?.('typertGateway') ?? null
			if (!gateway) return
			if (this._watchGateway !== gateway) {
				this._watchPendingQuestions?.(false)
				this._watchGateway = gateway
				this._watchPendingQuestions = watchPendingQuestions(gateway, sessionId => {
					sendLegacyNotice(this, { kind: 'agent-question', sessionId, ...notificationTitles(this.ctx, sessionId) })
				})
			}
			this._watchPendingQuestions?.(true)
		}
	}

	startRelayDialer(relay) {
		const url = String(relay?.url ?? '').trim()
		const ticket = String(relay?.ticket ?? '').trim()
		if (!this.deps.WS || !url || !ticket) {
			this.log.info('relay dialer not started (missing url/ticket/ws)')
			return
		}
		this.relay = { url, ticket, attempts: 0, timer: null, socket: null, closed: false, dial: null }
		const dial = () => {
			if (this.relay.closed) return
			const scheme = url.startsWith('wss://') ? 'wss' : 'ws'
			const rest = url.slice(url.indexOf('://') + 3)
			const target = `${scheme}:${rest}/ws/host?ticket=${encodeURIComponent(ticket)}`
			this.log.info('relay dial %s', url)
			let socket
			try {
				socket = new this.deps.WS(target)
			} catch (error) {
				this.log.warn('relay dial failed: %s', error?.message ?? String(error))
				this.scheduleRelayRetry()
				return
			}
			this.relay.socket = socket
			socket.on('open', () => {
				this.relay.attempts = 0
				void this.attach(socket, { id: 'relay', label: 'relay' }).then(() => {
					this.log.info('relay device attached')
				})
			})
			socket.on('close', () => {
				if (this.relay.socket !== socket) return
				this.relay.socket = null
				if (!this.relay.closed) this.scheduleRelayRetry()
			})
			socket.on('error', () => { /* close follows */ })
		}
		this.relay.dial = dial
		dial()
		this.relay.dispose = () => {
			if (this.relay) {
				this.relay.closed = true
				if (this.relay.timer) clearInterval(this.relay.timer)
				try { this.relay.socket?.terminate?.() } catch { /* nop */ }
			}
		}
	}

	scheduleRelayRetry() {
		if (!this.relay || this.relay.closed) return
		if (this.relay.attempts >= 8) {
			this.log.warn('relay retry cap reached')
			return
		}
		const delay = Math.min(1500 * 2 ** this.relay.attempts, 30000)
		this.relay.attempts++
		this.relay.timer = setTimeout(() => {
			if (this.relay && !this.relay.closed) this.relay.dial?.()
		}, delay)
	}

	async start() {
		/* 登记在写的响应：卸载时要等它们发完（见 closeServer / http-teardown.js）。 */
		this.responses = createResponseDrain()
		this.server = createServer((req, res) => {
			this.responses.track(req, res)
			/*
			 * 绝不留下未处理的 rejection：`handlePanelRequest` 是 async，而这里是
			 * 同步回调。抛出去会变成 unhandledRejection——有全局 handler 时请求悬挂，
			 * 没有时进程直接退出。面板端点自己会收敛并回错误，这里只兜住最后一道。
			 */
			void handlePanelRequest(this, req, res).catch((error) => {
				this.log.warn('panel request failed: %s', error?.stack ?? error?.message ?? String(error))
				try {
					if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end()
					else if (!res.writableEnded) res.destroy?.()
				} catch { /* socket already gone */ }
			})
		})
		this.wss = new this.deps.WebSocketServer({ noServer: true })
		if (this.relayV2) this.v2wss = new this.deps.WebSocketServer({
			noServer: true, maxPayload: 65535, maxFragments: 8, maxBufferedChunks: 128,
			maxPendingAutoPongs: 8, perMessageDeflate: false,
		})
		this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))

		const port = (this.config && Number(this.config.port)) || 48317
		await this.listenWithRetry(port)
		this.server.on('error', (err) => this.log.warn('bridge http error: %s', err?.message))
		this.log.info('narwal bridge listening on %d (ws /ws?token=...)', port)
		this.push = createPushNotifications(this)
		this.listenForHostEvents()

		/* heartbeat: 保活 NAT/WiFi 链路,杀掉死 socket */
		this.aliveFails = new Map()
		this.aliveLastInbound = new Map()
		this.alivePongPending = new Map()
		this.heartbeat = setInterval(() => this.heartbeatTick(), 30000)
		/* 清理统一由 disposeAll 负责：插件被热重载时 apply 不会重新执行，
		 * 挂在 ctx.effect 上会逐次累积，这里不再注册。 */
	}

	async listenWithRetry(port) {
		const opts = this.listenRetryOptions ?? {}
		const maxAttempts = Number.isInteger(opts.maxAttempts) && opts.maxAttempts > 0 ? opts.maxAttempts : 10
		const delays = Array.isArray(opts.delays) && opts.delays.length > 0
			? opts.delays
			: [150, 250, 400, 500, 600, 700, 800, 800, 800]

		try { await this.releaseStandby?.() } catch { /* fail-open */ }

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (this.stopping) {
				throw Object.assign(new Error('Narwal bridge is stopping'), { code: 'ABORT_ERR' })
			}
			try {
				await new Promise((resolve, reject) => {
					const cleanup = () => {
						this.server.off('listening', onListening)
						this.server.off('error', onError)
					}
					const onListening = () => {
						cleanup()
						resolve()
					}
					const onError = (err) => {
						cleanup()
						reject(err)
					}
					this.server.once('listening', onListening)
					this.server.once('error', onError)
					this.server.listen(port, '0.0.0.0')
				})
				return
			} catch (error) {
				if (error?.code !== 'EADDRINUSE' || this.stopping || attempt >= maxAttempts) {
					throw error
				}
				this.log.warn(
					'narwal bridge port %d busy (EADDRINUSE), waiting for standby/previous host to release (attempt %d/%d)',
					port,
					attempt,
					maxAttempts,
				)
				if (attempt === 1 || attempt % 3 === 0) {
					try { await this.releaseStandby?.() } catch { /* fail-open */ }
				}
				const delayMs = delays[Math.min(attempt - 1, delays.length - 1)]
				if (delayMs > 0 && !this.stopping) {
					await new Promise((resolve) => {
						const timer = setTimeout(() => {
							this._listenRetryCancel = null
							resolve()
						}, delayMs)
						timer.unref?.()
						this._listenRetryCancel = () => {
							clearTimeout(timer)
							this._listenRetryCancel = null
							resolve()
						}
					})
				}
				if (this.stopping) throw error
			}
		}
	}

	heartbeatTick() {
		this.push?.flushRevocations()
		for (const device of [...this.devices.values()]) {
			const id = device.sessionId
			const lastInbound = Math.max(device.lastInboundAt || 0, device.socket?.lastInboundAt || 0)
			const hadInboundBaseline = this.aliveLastInbound.has(id)
			const prevInbound = hadInboundBaseline ? this.aliveLastInbound.get(id) : lastInbound
			const hasInboundActivity = hadInboundBaseline && lastInbound > prevInbound
			if (lastInbound > prevInbound || !hadInboundBaseline) {
				this.aliveLastInbound.set(id, lastInbound)
			}
			const fails = hasInboundActivity ? 0 : (this.aliveFails.get(id) ?? 0) + 1
			this.aliveFails.set(id, fails)
			if (fails > 2) {
				this.clearPendingPong(device)
				this.aliveLastInbound.delete(id)
				try { device.socket.terminate() } catch { }
				continue
			}
			try {
				if (!this.alivePongPending.has(id) && typeof device.socket.once === 'function') {
					const onPong = () => {
						if (this.alivePongPending.get(id) === onPong) {
							this.alivePongPending.delete(id)
						}
						if (device.disposed || this.devices.get(id) !== device) return
						this.aliveFails.set(id, 0)
					}
					this.alivePongPending.set(id, onPong)
					try {
						device.socket.once('pong', onPong)
					} catch (err) {
						this.alivePongPending.delete(id)
						throw err
					}
				}
				device.socket.ping?.()
			} catch { /* closing */ }
		}
	}

	clearPendingPong(device) {
		const id = device?.sessionId
		if (!id) return
		const pending = this.alivePongPending?.get(id)
		if (!pending) return
		this.alivePongPending.delete(id)
		try {
			if (typeof device.socket?.off === 'function') device.socket.off('pong', pending)
			else device.socket?.removeListener?.('pong', pending)
		} catch { /* ignore */ }
	}

	/**
	 * 关掉 HTTP 服务。顺序不能颠倒（见 http-teardown.js）：停止接受新连接 → 只收
	 * 空闲的 → 等在写的响应收尾 → 才砍掉剩余连接。自更新路径下 `/plugin-update`
	 * 的 202 正是在这个瞬间发出去的，提前 `closeAllConnections()` 会让面板只看到网络错误。
	 */
	closeServer() {
		if (!this.server) return Promise.resolve()
		const server = this.server
		return new Promise((resolve) => {
			server.close(() => resolve())
			server.closeIdleConnections?.()
			void this.responses.drain().then(() => server.closeAllConnections?.())
		})
	}

	trackMaidRequest(task) {
		this.maidRequests.add(task)
		const settled = () => this.maidRequests.delete(task)
		void task.then(settled, settled)
		return task
	}

	disposeAll() {
		if (this.stopping) return this.stopTask
		this.stopping = true
		try { this._listenRetryCancel?.() } catch { /* ignore */ }
		this._listenRetryCancel = null
		let stopHostInject
		if (this._hostInjectDispose) {
			const disposeHostInject = this._hostInjectDispose
			this._hostInjectDispose = null
			stopHostInject = (async () => {
				try {
					if (typeof disposeHostInject === 'function') await disposeHostInject()
					else if (typeof disposeHostInject?.dispose === 'function') {
						await disposeHostInject.dispose()
						await disposeHostInject.await?.().catch(() => {})
					}
				} catch { /* ignore */ }
			})()
		}
		closeAllLocalWeb(this)
		this.watchPendingQuestions(false)
		this.push?.close()
		// 先关闭控制器准入，再排空全部在途/待入账计费，最后等待控制器停止并关闭计费句柄。
		try { this.relayV2?.controller?.stop?.() } catch { /* nop */ }
		try { this.watchCompanion?.dispose?.() } catch { /* nop */ }
		const drainTerminalMeters = flushTerminalRelayMeters(this)
		this.stopTask = this.closeServer()
		try { this.relay?.dispose?.() } catch { /* nop */ }
		const stopRelayV2 = drainTerminalMeters.then(
			() => this.relayV2?.stop?.(),
			() => this.relayV2?.stop?.(),
		)
		for (const off of this.fanoutOffs) {
			try { off?.() } catch { /* nop */ }
		}
		this.fanoutOffs = []
		if (this.heartbeat) clearInterval(this.heartbeat)
		this.aliveFails?.clear()
		this.aliveLastInbound?.clear()
		for (const device of [...this.devices.values()]) this.teardown(device)
		this.alivePongPending?.clear()
		this.devices.clear()
		for (const socket of this.wss?.clients ?? []) socket.terminate()
		this.v2wss?.close()
		try { this.wss?.close() } catch { /* nop */ }
		this.traffic.close()
		this.todayTokenUsage.close()
		this.sessionReadSync?.close()
		try { this._terminalPanelRouteDispose?.() } catch { /* ignore */ }
		this._terminalPanelRouteDispose = null
		try {
			if (typeof this._terminalPanelAuthDispose === 'function') this._terminalPanelAuthDispose()
			else this._terminalPanelAuthDispose?.dispose?.()
		} catch { /* ignore */ }
		this._terminalPanelAuthDispose = null
		this._terminalPanelAuth = null
		this.terminalPanel?.close?.()
		this.log.info('bridge stopped; devices disposed')
		return this.stopTask = Promise.allSettled([
			this.stopTask,
			stopRelayV2,
			this.attachmentUploads.close(),
			this.artifacts.close(),
			this.remoteTerminal.close(),
			...(stopHostInject ? [stopHostInject] : []),
			...this.maidRequests,
		])
			.then(([server, _meters, uploads, artifacts, terminal]) => {
				for (const result of [server, uploads, artifacts, terminal]) if (result.status === 'rejected') throw result.reason
			})
	}

	listenForHostEvents() {
		const listen = (name, receive, options) => {
			try {
				const off = this.ctx.on(name, receive, options)
				if (typeof off === 'function') this.fanoutOffs.push(off)
			} catch { /* event not declared in this composition */ }
		}
		for (const event of SESSION_EVENTS) {
			listen(event, payload => {
				for (const device of this.devices.values()) {
					if (device.active) this.send(device, { event, payload })
				}
			})
		}
		for (const event of PLUGIN_EVENTS) {
			listen(event, payload => {
				for (const device of this.devices.values()) {
					if (device.active) this.send(device, { event, payload })
				}
			})
		}
		listen('session/event', taskTurnNotices(this.ctx, payload => {
			sendLegacyNotice(this, payload)
			this.push?.publish(payload)
		}), { global: true })
		if (this.push) listenForPushRequests(this, listen)
	}

	refreshQuestionWatcher() {
		const observing = !this.stopping && [...this.devices.values()]
			.some(device => device.peer && !device.active && !device.disposed)
		this.watchPendingQuestions(observing)
	}

	findToken(secret) {
		return this.store.list().find((t) => t.secret === secret) ?? null
	}

	handleUpgrade(req, socket, head) {
		if (this.stopping) {
			socket.destroy()
			return
		}
		let url
		try {
			url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
		} catch {
			socket.destroy()
			return
		}
		if (url.pathname === '/v2/pair' || url.pathname === '/v2/ws') {
			if (!this.relayV2) return this.rejectUpgrade(socket, 503, 'Encrypted pairing unavailable')
			return this.relayV2.handleUpgrade(req, socket, head, url)
		}
		if (url.pathname !== '/ws') {
			this.rejectUpgrade(socket, 404, 'unknown path')
			return
		}
		const matched = this.findToken(url.searchParams.get('token') ?? '')
		if (!matched) {
			this.rejectUpgrade(socket, 401, 'invalid pairing token')
			return
		}
		const deviceId = url.searchParams.get('deviceId')
		const deviceError = this.store.checkDevice(matched, deviceId)
		if (deviceError) {
			this.rejectUpgrade(socket, 403, deviceError)
			return
		}
		this.wss.handleUpgrade(req, socket, head, (ws) => {
			try {
				this.store.claim(matched, deviceId)
			} catch {
				ws.close(1011, 'Could not save device binding')
				return
			}
			void this.attach(ws, matched, url.searchParams.get('notificationsOnly') !== '1')
		})
	}

	rejectUpgrade(socket, status, message) {
		socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: ${message.length}\r\n\r\n${message}`)
		socket.destroy()
	}

	/** 让已连接的设备感知吊销:立即踢线;其自动重连将因 401 拒绝而停止。 */
	killDevicesByTokenId(tokenId, reason) {
		for (const device of [...this.devices.values()]) {
			if (device.tokenId !== tokenId) continue
			this.log.info('device %s (%s) kicked: %s', device.sessionId, device.label, reason)
			device.socket?.close(4003, String(reason).slice(0, 100))
			this.teardown(device)
			this.devices.delete(device.sessionId)
		}
	}

	hostLabel() {
		if (this.deviceNameStore?.customDeviceName) return this.deviceNameStore.customDeviceName
		const configured = typeof this.config?.advertiseName === 'string' ? this.config.advertiseName.trim() : ''
		if (configured && configured.toLowerCase() !== 'narwal') return configured
		return this.deviceNameStore?.resolve() ?? 'Desktop'
	}

	deviceNameSnapshot() {
		const snap = this.deviceNameStore.snapshot()
		return { ...snap, deviceName: this.hostLabel() }
	}

	broadcastHostMeta() {
		const snap = this.deviceNameSnapshot()
		const payload = { name: snap.deviceName, isCustom: snap.isCustom }
		for (const device of this.devices.values()) {
			this.send(device, { event: 'narwal/hostMeta', payload })
		}
	}

	setDeviceName(raw) {
		const result = this.deviceNameStore.setCustomName(raw)
		if (!result.ok) return result
		const snapshot = this.deviceNameSnapshot()
		if (result.changed) this.broadcastHostMeta()
		return { ok: true, changed: result.changed, snapshot }
	}

	async attach(ws, tokenRecord, active = true) {
		if (this.stopping) {
			ws.terminate()
			return
		}
		const sessionId = `nv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
		let peer = null
		try {
			peer = this.deps.createPeer?.({ principal: { kind: 'owner' }, interactions: 'answer' }) ?? null
		} catch { peer = null }
		const { transport } = tokenRecord
		if (transport && !peer && !this.hostIncompatible) return ws.terminate()
		const connectedAt = Date.now()
		const device = {
			socket: ws, peer, label: tokenRecord.label ?? tokenRecord.id, tokenId: tokenRecord.id, sessionId, transport,
			active, activityRevision: 0, streams: new Map(), pendingUnsub: new Set(),
			terminalSubscriptions: new Map(), terminalUnsubEpochs: new Map(), explicitTerminalSubs: false, connectedAt,
			lastInboundAt: connectedAt,
			pushForeground: tokenRecord.pushForeground === true,
			focusedSessionId: null,
			pushPresenceAt: tokenRecord.pushForeground === true ? connectedAt : 0,
		}
		this.devices.set(sessionId, device)
		this.aliveLastInbound?.set(sessionId, Math.max(connectedAt, ws?.lastInboundAt || 0))
		this.refreshQuestionWatcher()

		ws.on('message', (data) => {
			device.lastInboundAt = Date.now()
			handleDeviceFrame(this, device, transport ? data : data.toString('utf8'))
		})
		ws.on('close', () => {
			if (this.devices.get(sessionId) === device) {
				this.teardown(device)
				this.devices.delete(sessionId)
			}
		})
		ws.on('error', () => { /* close follows */ })
		const maidReady = Boolean(transport && !this.hostIncompatible && !this.maidIncompatible && this.ctx.get('maidConversation'))
		const hostMeta = this.deviceNameSnapshot()
		const directLanHosts = transport ? pairHosts(this, this.tailnetHost) : undefined
		const directLanPort = transport ? (Number(this.config?.port) || 48317) : undefined
		this.send(device, {
			event: 'hello',
			payload: {
				sessionId, label: device.label, host: hostMeta.deviceName, hostName: hostMeta.deviceName,
				customHostName: hostMeta.customDeviceName, hostname: hostname(), platform: process.platform,
				...(directLanHosts?.length ? { lanHosts: directLanHosts } : {}),
				...(directLanPort ? { lanPort: directLanPort } : {}),
				...(transport && this.tailnetHost ? { tailnetHost: this.tailnetHost } : {}),
				account: active ? this.account : undefined, githubProjects: transport !== 'relay', sessionSummaries: true, filteredSessionControl: true, sessionTranscript: true, summaryGap: 1, workspaceExpansion: true, workspaceFollowRevision: true, compactHeartbeat: true, maid: maidReady, localWeb: Boolean(transport), localWebWire: transport ? 1 : undefined, desktopId: this.store.getDesktopId(),
				...helloCapabilities(this, transport),
				push: Boolean(transport && this.push), pushSink: Boolean(transport && this.push), liveActivity: Boolean(transport && this.push?.liveActivities?.enabled),
				maidSessionId: maidReady ? this.ctx.get('maidConversation')?.sessionId : undefined,
			},
		}, { compress: false })
		if (!transport) this.log.info('device %s (%s) connected', sessionId, device.label)
	}
	countRemoteTerminalViewers(id) {
		if (!id) return 0
		let count = 0
		for (const device of this.devices.values()) {
			if (device.disposed || !device.active || !device.transport || !device.peer) continue
			const subs = device.terminalSubscriptions
			if (subs instanceof Map || subs instanceof Set) {
				if (subs.has(id)) count += 1
			}
		}
		return count
	}

	#mountTerminalPanelRoute() {
		const webServer = this.ctx?.get?.('webServer') ?? this.ctx?.webServer
		if (!webServer || typeof webServer.register !== 'function') return
		try {
			if (typeof this.ctx?.inject === 'function') {
				this._terminalPanelAuthDispose = this.ctx.inject(['connection.authentication'], inner => {
					this._terminalPanelAuth = inner
					return () => { this._terminalPanelAuth = null }
				})
			}
		} catch { /* optional on pre-0.2.3 hosts */ }
		try {
			const unregister = webServer.register({
				kind: 'prefix',
				path: TERMINAL_PANEL_BASE,
				handler: (...args) => this.terminalPanel.handler(...args),
			})
			if (typeof unregister === 'function') this._terminalPanelRouteDispose = unregister
		} catch (error) {
			this.log?.warn?.('Failed to register %s route: %s', TERMINAL_PANEL_BASE, error?.message ?? String(error))
		}
	}

	teardown(device) {
		this.clearPendingPong(device)
		this.aliveFails?.delete(device?.sessionId)
		this.aliveLastInbound?.delete(device?.sessionId)
		if (device?.tokenId) void flushTerminalRelayMeters(this, device.tokenId)
		const affectedTerminals = device?.terminalSubscriptions
			? [...device.terminalSubscriptions.keys()]
			: []
		device?.terminalSubscriptions?.clear?.()
		closeLocalWebDevice(this, device)
		for (const [id, task] of device.streams) this.disposeStream(device, id, task)
		device.streams.clear()
		try { device.peer?.dispose?.() } catch { /* idempotent */ }
		device.disposed = true
		for (const tid of affectedTerminals) {
			void this.remoteTerminal?.notifyRemoteViewersChanged?.(tid)?.catch?.(() => {})
		}
		this.refreshQuestionWatcher()
		try { device.socket?.close?.() } catch { /* nop */ }
	}

	phonePushPresence(pairId, now = Date.now()) {
		if (!pairId) return { foreground: false, focusedSessionId: null }
		let foreground = false
		let focusedSessionId = null
		for (const device of this.devices.values()) {
			if (device.disposed || !device.transport || device.tokenId !== pairId || device.pushForeground !== true) continue
			const lastSeen = Math.max(device.pushPresenceAt || 0, device.socket?.lastInboundAt || 0, device.connectedAt || 0)
			if (now - lastSeen > PUSH_FOREGROUND_FRESH_MS) continue
			foreground = true
			if (typeof device.focusedSessionId === 'string' && device.focusedSessionId.length > 0) {
				focusedSessionId = device.focusedSessionId
			}
		}
		return { foreground, focusedSessionId }
	}

	setDeviceActive(device, id, active, lazyAvatar) {
		if (!device.peer || device.tokenId === 'relay' || typeof active !== 'boolean') {
			this.send(device, { id, ok: false, error: { code: 'narwal/device-role-unavailable', message: 'Device role is unavailable' } })
			return
		}
		const changed = device.active !== active
		if (changed) {
			device.active = active
			device.activityRevision++
			if (!active) {
				closeLocalWebDevice(this, device)
				for (const [streamId, task] of device.streams) {
					device.streams.delete(streamId)
					this.disposeStream(device, streamId, task)
				}
				device.pendingUnsub.clear()
				const affectedTerminals = device.terminalSubscriptions ? [...device.terminalSubscriptions.keys()] : []
				device.terminalSubscriptions?.clear()
				for (const tid of affectedTerminals) {
					void this.remoteTerminal?.notifyRemoteViewersChanged?.(tid)?.catch?.(() => {})
				}
			}
			this.refreshQuestionWatcher()
		}
		this.send(device, { id, ok: true, value: { active } })
		if (changed && active) {
			const account = device.transport === 'relay' ? this.relayAccount : lazyAvatar ? this.lazyAvatarAccount : this.account
			this.send(device, { event: 'narwal/active', payload: { account } }, { compress: false })
			const readSnapshot = this.sessionReadSync?.snapshot?.()
			if (readSnapshot?.available && Array.isArray(readSnapshot.items) && readSnapshot.items.length > 0) {
				this.send(device, { event: 'narwal/session-read', payload: { type: 'baseline', items: readSnapshot.items } })
			}
		}
	}

	disposeStream(device, id, task) {
		if (!task) return
		try { task.iterator?.return?.()?.catch?.(() => {}) } catch { /* ended */ }
		try { task.handle?.dispose?.() } catch { /* nop */ }
	}

	send(device, frame, { meter = true, unary = false, compress = true } = {}) {
		if (device.disposed) return
		try {
			const wire = device.transport && Buffer.isBuffer(frame.wire) ? frame.wire : undefined
			const payload = wire ?? (device.transport && Buffer.isBuffer(frame.value?.data)
				? encodeArtifactReply(frame.id, frame.value.data) : JSON.stringify(frame))
			const transport = device.transport ?? (device.socket === this.relay?.socket ? 'relay' : 'wifi')
			const bytes = meter ? Buffer.byteLength(payload) : 0
			const sent = (error, wireBytes) => {
				if (!error && bytes) this.traffic.record(transport, wireBytes ?? bytes)
			}
			if (device.transport) device.socket.send(payload, sent, unary && typeof frame.ok === 'boolean' && /^[ir][1-9]\d{0,15}$/.test(frame.id), wire ? LOCAL_WEB_WIRE_FLAG : undefined, { compress })
			else device.socket.send(payload, sent)
		} catch { /* closing */ }
	}
}

async function build(ctx, config, runtime) {
	const wsMod = runtime.ws
	if (!wsMod?.WebSocketServer || !wsMod?.WebSocket) throw new Error('ws module unavailable; bridge not started')
	const store = new TokenStore(process.env.NARWAL_PROFILE_HOME || process.env.DSH_HOME, config?.tokens)
	try {
		ctx.logger('narwal-server').info('token store: %s (%d tokens)', store.file, store.memory.length)
	} catch { /* logger unavailable */ }
	const getConnection = () => ctx.get?.('connection') ?? null
	const getGateway = () => ctx.get?.('typertGateway') ?? null
	const questionRpcCache = new WeakMap()
	const getQuestionRpc = () => {
		const conn = getConnection()
		if (!conn || (typeof conn !== 'object' && typeof conn !== 'function')) return undefined
		if (questionRpcCache.has(conn)) return questionRpcCache.get(conn)
		const rpc = conn.createSharedFetchHandler?.('/api')
		if (rpc != null) questionRpcCache.set(conn, rpc)
		return rpc
	}
	const bridge = new NarwalBridge(ctx, config, {
		WS: wsMod.WebSocket,
		WebSocketServer: wsMod.WebSocketServer,
		createPeer: (o) => getConnection()?.createPeer?.(o) ?? null,
		invoke: (request) => getGateway()?.invoke?.(request),
		stream: (request) => getGateway()?.stream?.(request),
		openQuestionEvents: (device) => openQuestionEvents(getGateway(), getQuestionRpc(), device),
		githubProjectsInstaller: createGitHubProjectsInstaller(() => ctx.get('pluginManager')),
		store,
		releaseStandby: runtime.releaseStandby,
		listenRetryOptions: runtime.listenRetryOptions,
	})
	/* 自更新控制器由引导壳创建（状态、兼容表与运行时热切换都在那里），桥只负责暴露给面板。 */
	bridge.updates = runtime.updates ?? null
	bridge.hostManagedUpdates = Boolean(runtime.hostManagedUpdates ?? runtime.updates?.snapshot?.()?.hostManaged)
	bridge.dshVersion = runtime.dshVersion ?? detectDshVersion(ctx)
	bridge.pluginVersion = runtime.version ?? null
	if (bridge.hostIncompatible) {
		ctx.logger?.('narwal-server')?.warn?.(
			'DeepSeek Harness host %s is below minimum required version %s (missing createPeer/typertGateway.invoke); running in degraded upgrade-notice mode',
			bridge.dshVersion ?? 'unknown', MIN_DSH_VERSION,
		)
	}
	try {
		const detectDefaultName = bridge.deviceNameStore.refreshDefault().then(changed => {
			if (changed && !bridge.stopping) bridge.broadcastHostMeta()
		}).catch(() => {})
		await Promise.race([detectDefaultName, new Promise(resolve => setTimeout(resolve, 800))])
		bridge.relayV2 = await loadRelayV2(bridge, runtime.bundledNoiseDirectory, runtime.requireNative, runtime.relayUpgradeOptions)
		await bridge.start()
		if (!bridge.stopping && !bridge._hostReadyHandled && typeof ctx.inject === 'function' && bridge.hostIncompatible) {
			let disposeHandle
			const onHostReady = () => {
				if (bridge._hostReadyHandled || bridge.stopping || bridge.hostIncompatible) return
				bridge._hostReadyHandled = true
				const toDispose = disposeHandle ?? bridge._hostInjectDispose
				bridge._hostInjectDispose = null
				if (toDispose) {
					try {
						if (typeof toDispose === 'function') void toDispose()
						else if (typeof toDispose?.dispose === 'function') void Promise.resolve(toDispose.dispose()).catch(() => {})
					} catch { /* ignore */ }
				}
				ctx.logger?.('narwal-server')?.info?.(
					'DeepSeek Harness host %s services (connection/typertGateway) are now ready; clearing degraded mode',
					bridge.dshVersion ?? 'unknown',
				)
				bridge.refreshQuestionWatcher()
				for (const device of [...bridge.devices.values()]) {
					if (device.disposed || device.peer) continue
					try {
						device.socket?.close?.(4000, 'host-ready')
					} catch { /* closing */ }
				}
			}
			try {
				disposeHandle = ctx.inject(['connection', 'typertGateway'], onHostReady)
				if (!bridge._hostReadyHandled) {
					bridge._hostInjectDispose = disposeHandle ?? null
				} else if (typeof disposeHandle === 'function') {
					try { void disposeHandle() } catch { /* ignore */ }
				} else if (typeof disposeHandle?.dispose === 'function') {
					try { void Promise.resolve(disposeHandle.dispose()).catch(() => {}) } catch { /* ignore */ }
				}
			} catch { /* ignore */ }
		}
		/*
		 * 拨号必须晚于迁移：`loadRelayV2` 已经通过 `RelayV2.open` 把旧 profile 的 format 2
		 * 原子迁移成 format 3 并重开 store，这里再读到的记录才不是迁移前快照。access
		 * 缺失/损坏时 `startDialer` 自己静默跳过，只保留 Noise 直连。
		 */
		bridge.relayV2?.resumeDialers()
		if (config?.relay?.enabled && String(config.relay?.url || '').trim() && String(config.relay?.ticket || '').trim()) {
			bridge.startRelayDialer(config.relay)
		}
		return bridge
	} catch (error) {
		try { await bridge.disposeAll() } catch { /* retain startup error */ }
		throw error
	}
}

export async function start(ctx, config, runtime) {
	let bridge, closeMaidAdmission, stopTask, maid, maidInjectDispose
	const maidServicesReady = hasMaidHostServices(ctx, runtime.maid)
	const stop = () => stopTask ??= (async () => {
		try {
			closeMaidAdmission?.()
			// The socket loses admission immediately, but accepted RPCs still need Maid's services.
			await bridge?.disposeAll()
		} finally {
			try {
				if (typeof maidInjectDispose === 'function') await maidInjectDispose()
				else if (typeof maidInjectDispose?.dispose === 'function') {
					await maidInjectDispose.dispose()
					await maidInjectDispose.await?.().catch(() => {})
				}
			} catch { /* ignore */ }
			if (maid) {
				await maid.dispose()
				// Cordis can already be disposing the child during parent teardown.
				await maid.await().catch(() => {})
			}
		}
	})()
	runtime.registerStop?.(stop)
	try {
		if (maidServicesReady) {
			try {
				// 显式在独立 Fiber 上声明 Maid 运行期需要的全部宿主服务，并将同步创建与 await 均纳入兼容降级隔离。
				const maidInject = collectMaidInjectServices(ctx)
				maid = mountPlugin(ctx, {
					name: 'narwal-maid-release',
					inject: maidInject,
					async apply(inner) {
						closeMaidAdmission = await startMaid(inner, runtime.maid, runtime.version, runtime.updates?.snapshot)
					},
				})
				await maid.await()
				if (!ctx.get('maidConversation')) throw new Error('Maid companion not ready')
			} catch (maidError) {
				// 路由冲突/热切回滚错误必须继续上抛以触发整代回滚；其它宿主服务缺失/注入不兼容则隔离降级，不阻断主桥监听。
				const msg = String(maidError?.message ?? '')
				if (/route collision|duplicate registration|Maid companion not ready/i.test(msg)) throw maidError
				try {
					ctx.logger?.('narwal-server')?.warn?.('Narwal assistant failed to mount on this host (%s); continuing with core bridge only', msg)
				} catch { /* ignore */ }
				if (maid) {
					await maid.dispose().catch(() => {})
					await maid.await().catch(() => {})
					maid = undefined
				}
			}
		} else {
			if (runtime.maid && typeof runtime.maid === 'object' && typeof ctx.inject === 'function') {
				maidInjectDispose = ctx.inject(MAID_REQUIRED_SERVICES, inner => {
					let disposed = false
					const sub = mountPlugin(inner, {
						name: 'narwal-maid-release',
						inject: collectMaidInjectServices(inner),
						async apply(scoped) {
							closeMaidAdmission = await startMaid(scoped, runtime.maid, runtime.version, runtime.updates?.snapshot)
							if (!disposed && bridge) bridge.maidIncompatible = !hasMaidSessionServices(scoped)
						},
					})
					void sub.await().catch(error => {
						try { ctx.logger?.('narwal-server')?.warn?.('Optional Narwal assistant mount skipped: %s', error?.message ?? String(error)) } catch { /* ignore */ }
					})
					return () => {
						disposed = true
						closeMaidAdmission?.()
						closeMaidAdmission = undefined
						if (bridge) bridge.maidIncompatible = true
						void sub.dispose().catch(() => {})
					}
				})
			}
			if (maidInjectDispose) {
				try {
					ctx.logger?.('narwal-server')?.info?.('Deferring Narwal assistant mount until DSH session services are ready')
				} catch { /* ignore */ }
			} else {
				try {
					ctx.logger?.('narwal-server')?.warn?.('Narwal assistant services unavailable on this DSH version; continuing with core bridge only')
				} catch { /* ignore */ }
			}
		}
		bridge = await build(ctx, config, runtime)
		// 同时交出运行时句柄：诊断与集成测试需要只读地看 relay/配对状态。
		return { stop, bridge }
	} catch (error) {
		try { await stop() } catch { /* retain startup error */ }
		throw error
	}
}
