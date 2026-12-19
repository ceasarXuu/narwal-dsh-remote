// 配对二维码与主机的 LAN/Tailnet 地址（从 bridge-panel.js 拆出的 QR 职责）。
//
// 只负责「把一次配对变成可扫描的 SVG」：v2（Noise，format 3）邀请里只有直连字段，
// 绝不含任何 relay 邀请或凭据；v1（旧令牌）保持原契约。
import { isIPv4 } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'

import { PAIR_ID } from './relay-pairing-store.js'
import { configuredRelayUrl } from './relay-origin.js'

const MAX_PAIRING_HOSTS = 3
const PIN_REFRESH_MARGIN_MS = 15_000
const PIN_FETCH_TIMEOUT_MS = 6_000
const SIX_DIGIT_PIN = /^\d{6}$/
const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const TAILNET_DNS = new RegExp(`^${DNS_LABEL}\\.${DNS_LABEL}\\.ts\\.net$`)

/** 扁平位矩阵 → 方格 SVG(黑模块白底);手机相机可读。 */
export function renderQrSvg(data, size) {
	const one = 8
	const pad = 16
	const total = size * one + pad * 2
	let rects = ''
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			if (data[y * size + x]) rects += `<rect x="${pad + x * one}" y="${pad + y * one}" width="${one}" height="${one}"/>`
		}
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}">` +
		`<rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#000000">${rects}</g></svg>`
}

/** 优先选择可用的直连 IPv4，只有隧道可用时才使用隧道地址。 */
function autoLanIps() {
	try {
		const addresses = []
		let tunnelAddress = null
		for (const [name, nets] of Object.entries(networkInterfaces())) {
			const tunnel = /^(?:utun|tun|tap|wg|ppp|ipsec)\d*$/i.test(name)
			for (const net of nets ?? []) {
				if (net.family !== 'IPv4' || net.internal || net.address.startsWith('127.') || net.address.startsWith('169.254.')) continue
				if (tunnel) tunnelAddress ??= net.address
				else addresses.push(net.address)
			}
		}
		if (!addresses.length && tunnelAddress) addresses.push(tunnelAddress)
		return addresses
	} catch { /* frozen env */ }
	return []
}

function loadToqr(bridge) {
	bridge.toqrp ||= import('./vendor/toqr.mjs').catch(async () => {
		const argv1 = process.argv[1] ?? ''
		const cutAt = argv1.indexOf('/node_modules/')
		if (cutAt > 0) {
			try {
				return await import(`file://${argv1.slice(0, cutAt)}/node_modules/toqr/dist/toqr.mjs`)
			} catch { /* nop */ }
		}
		throw new Error('toqr unavailable')
	})
	return bridge.toqrp
}

export function isTailnetIp(host) {
	if (!isIPv4(host)) return false
	const [first, second] = host.split('.').map(Number)
	return first === 100 && second >= 64 && second <= 127
}

export function configuredTailnetHost(value, log) {
	if (value == null) return undefined
	if (typeof value === 'string') {
		const host = value.trim().toLowerCase()
		if (!host) return undefined
		if (isTailnetIp(host)) return host
		const name = host.replace(/\.$/, '')
		if (TAILNET_DNS.test(name)) return name
	}
	log.warn('Ignoring invalid tailnetHost. Use a Tailscale IPv4 address or full MagicDNS name.')
	return undefined
}

export function pairHosts(bridge, tailnetHost) {
	const lan = String(bridge.config?.lanHost ?? '').trim()
	const detected = autoLanIps()
	const addresses = tailnetHost ? detected.filter(address => !isTailnetIp(address)) : detected
	if (lan) addresses.unshift(lan)
	if (!addresses.length) addresses.push(hostname() || 'localhost')
	return [...new Set(addresses)].slice(0, MAX_PAIRING_HOSTS)
}

/**
 * 面板的中继摘要：来自独立 access 存储，只保留 origin 与到期时间。
 *
 * 损坏的 access 只表示「这台设备暂时没有中继」，绝不影响 Noise 直连或面板其它字段。
 */
export function relaySummary(v2, record) {
	// 迁移未收敛时 access 里的归档还不是已发布授权：绝不在面板上把它显示成「中继已启用」。
	if (!v2?.converged || !record?.phoneKey) return null
	let access
	try { access = v2.access.verify() } catch { return null }
	const device = access?.devices?.[record.id]
	if (device?.phoneKey !== record.phoneKey || device.allowRelay !== true) return null
	const legacy = device.legacy
	if (!legacy || legacy.expiresAt <= Date.now()) return null
	return { url: legacy.origin, expiresAt: legacy.expiresAt }
}

function buildV2PairingUri(bridge, id) {
	const pairing = PAIR_ID.test(id) && bridge.relayV2?.pairings.pending(id)
	if (!pairing) return { status: 404 }
	// 冻结/只读装配可能没有身份：没有公钥就没有可扫描的邀请。
	const publicKey = bridge.relayV2.pairings.identity?.publicKey
	if (!publicKey) return { status: 503 }
	const [host, ...alternateHosts] = pairHosts(bridge, bridge.tailnetHost)
	const params = new URLSearchParams({
		v: '2', host, port: String(Number(bridge.config?.port) || 48317), id,
		key: publicKey, secret: pairing.secret, name: bridge.hostLabel(),
	})
	for (const alternate of alternateHosts) params.append('hostAlt', alternate)
	if (bridge.tailnetHost) params.set('tailnetHost', bridge.tailnetHost)
	return { status: 200, uri: `narwal://pair?${params}` }
}

/**
 * v2 配对邀请（`narwal://pair?v=2`）。
 *
 * 白名单字段固定为 `v/host/port/id/key/secret`，可选 `name/tailnetHost` 与重复的
 * `hostAlt`；任何 relay 邀请或凭据都不在邀请里（D2-A 起配对与中继彻底解耦）。
 */
export async function v2PairingRequest(bridge, req, res, url, corsHeaders, local) {
	if (!local) return res.writeHead(403).end()
	const built = buildV2PairingUri(bridge, url.searchParams.get('id'))
	if (built.status !== 200) return res.writeHead(built.status).end()
	const { uri } = built
	if (url.pathname === '/v2/pairing-uri') return replyJson(res, corsHeaders, { uri })
	const { toQR } = await loadToqr(bridge)
	if (bridge.stopping || res.destroyed) return
	const data = toQR(uri, 1)
	res.writeHead(200, {
		'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
	})
	res.end(renderQrSvg(data, Math.round(Math.sqrt(data.length)) || 0))
}

/**
 * 6 位纯数字配对 PIN 码（#32）：向 Relay 注册一次性短时效 PIN，供手机端免扫码输入配对。
 *
 * 仅服务本机回环面板；同一待配对 ID 在有效期内复用缓存，避免面板刷新耗尽 Relay 限额。
 */
export async function v2PairingPinRequest(bridge, req, res, url, corsHeaders, local) {
	if (!local) return res.writeHead(403).end()
	const id = url.searchParams.get('id') ?? ''
	const built = buildV2PairingUri(bridge, id)
	if (built.status !== 200) return res.writeHead(built.status).end()
	const forceRefresh = url.searchParams.get('refresh') === '1'
	bridge._pairingPinCache ||= new Map()
	const now = Date.now()
	const cached = bridge._pairingPinCache.get(id)
	if (!forceRefresh && cached && cached.uri === built.uri && cached.expiresAt - now > PIN_REFRESH_MARGIN_MS) {
		return replyJson(res, corsHeaders, {
			ok: true,
			pin: cached.pin,
			expiresAt: cached.expiresAt,
			ttlSeconds: Math.max(1, Math.floor((cached.expiresAt - now) / 1000)),
		})
	}
	const relayOrigin = configuredRelayUrl(bridge)
	if (!relayOrigin) {
		return replyJson(res, corsHeaders, { ok: false, error: 'pin-unavailable' }, 503)
	}
	const fetchImpl = bridge.fetchImpl ?? globalThis.fetch
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), PIN_FETCH_TIMEOUT_MS)
	try {
		const response = await fetchImpl(`${relayOrigin}/v3/pairing-pins`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ uri: built.uri }),
			signal: controller.signal,
		})
		if (bridge.stopping || res.destroyed) return
		const payload = await response.json().catch(() => null)
		if (response.status === 429) {
			return replyJson(res, corsHeaders, { ok: false, error: 'pin-rate-limited' }, 429)
		}
		if (!response.ok || !payload?.ok || !SIX_DIGIT_PIN.test(String(payload.pin ?? ''))) {
			return replyJson(res, corsHeaders, { ok: false, error: 'pin-unavailable' }, 503)
		}
		const ttlSeconds = Number.isFinite(payload.ttlSeconds) && payload.ttlSeconds > 0 ? Math.floor(payload.ttlSeconds) : 300
		const expiresAt = Number.isFinite(payload.expiresAt) && payload.expiresAt > now ? payload.expiresAt : now + ttlSeconds * 1000
		const entry = { pin: String(payload.pin), uri: built.uri, expiresAt }
		bridge._pairingPinCache.set(id, entry)
		// 顺手回收已过期的缓存项，避免长跑累积
		for (const [key, item] of bridge._pairingPinCache) {
			if (item.expiresAt <= now) bridge._pairingPinCache.delete(key)
		}
		return replyJson(res, corsHeaders, { ok: true, pin: entry.pin, expiresAt: entry.expiresAt, ttlSeconds })
	} catch {
		if (!bridge.stopping && !res.destroyed) {
			return replyJson(res, corsHeaders, { ok: false, error: 'pin-unavailable' }, 503)
		}
	} finally {
		clearTimeout(timer)
	}
}

/** 旧 v1 令牌二维码（`narwal://pair?v=1`），保持原契约。 */
export async function v1PairingRequest(bridge, res, matched) {
	const { toQR } = await loadToqr(bridge)
	if (bridge.stopping || res.destroyed) return
	const [host, ...alternateHosts] = pairHosts(bridge)
	const port = Number(bridge.config?.port) || 48317
	const name = bridge.hostLabel()
	const params = new URLSearchParams({ v: '1', host, port: String(port), token: matched.secret, name })
	const desktopId = bridge.store.getDesktopId()
	if (desktopId) {
		params.set('desktopId', desktopId)
		for (const alternate of alternateHosts) params.append('hostAlt', alternate)
	}
	const data = toQR(`narwal://pair?${params}`, 1)
	res.writeHead(200, {
		'content-type': 'image/svg+xml; charset=utf-8',
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
	})
	res.end(renderQrSvg(data, Math.round(Math.sqrt(data.length)) || 0))
}

/** 面板 JSON 响应；与 bridge-panel 共用同一约定（no-store 由调用方决定）。 */
export function replyJson(res, extra, body, status = 200) {
	res.writeHead(status, { ...extra, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
	res.end(JSON.stringify(body))
}
