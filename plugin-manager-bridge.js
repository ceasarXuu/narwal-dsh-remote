/**
 * DSH 0.3.0-rc.4 official plugin management bridge helpers.
 *
 * Keeps the running Narwal remote bridge protected from self-disable/removal,
 * exposes host UI classification lists with safe static fallbacks, and proxies
 * authenticated plugin/market detail images as bounded base64 data URLs.
 */

export const SELF_BUNDLE_NAMES = new Set(['narwal-dsh-remote', '@narwalapp/dsh-server'])

export const SELF_ROW_TOKENS = Object.freeze([
	'narwal-server',
	'narwal-dsh-remote',
	'@narwalapp/dsh-server',
])

export const MAX_DETAIL_IMAGE_BYTES = 1_048_576

const ALLOWED_IMAGE_MIME_TYPES = new Set([
	'image/png',
	'image/jpeg',
	'image/webp',
	'image/gif',
	'image/svg+xml',
])

const ALLOWED_DETAIL_SOURCES = new Set(['jsdelivr', 'unpkg', 'npmmirror'])

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

const SELF_PROTECTED_MESSAGE = '无法从移动端停用当前正在提供远程连接的 Narwal 插件。'

/**
 * Static fallback lists used only when `@deepseek-ai/dsh-official-bundles`
 * cannot be imported in the running environment (for example standalone tests
 * or older host layouts). Keep empty rather than guessing unverified names.
 */
const FALLBACK_PLUGIN_UI_LISTS = Object.freeze({
	hiddenBundles: Object.freeze([]),
	desktopOnlyBundles: Object.freeze([]),
	extensionBundles: Object.freeze([]),
	moreBundles: Object.freeze([]),
	experimentalBundles: Object.freeze([]),
})

const sharedFetchByConnection = new WeakMap()

function bridgeError(code, message, details = {}) {
	return Object.assign(new Error(message), { code, details })
}

function selfProtectedError(details = {}) {
	return bridgeError('narwal/bridge-self-protected', SELF_PROTECTED_MESSAGE, details)
}

function isSelfRowTokenMatch(id) {
	if (typeof id !== 'string' || id.length === 0) return false
	return SELF_ROW_TOKENS.some(token => id === token || id.includes(token))
}

function toStringList(value) {
	if (!value) return []
	if (Array.isArray(value)) return value.filter(item => typeof item === 'string')
	if (value instanceof Set) return [...value].filter(item => typeof item === 'string')
	return []
}

function getService(ctx, name) {
	if (!ctx) return undefined
	if (typeof ctx.get === 'function') {
		try {
			return ctx.get(name)
		} catch {
			return undefined
		}
	}
	try {
		return ctx[name]
	} catch {
		return undefined
	}
}

function matchBundlesForSelfEntry(bundles, id) {
	if (!Array.isArray(bundles)) return null
	for (const bundle of bundles) {
		const isSelfBundle = SELF_BUNDLE_NAMES.has(bundle?.name)
		const rows = Array.isArray(bundle?.rows) ? bundle.rows : []
		for (const row of rows) {
			const rowMatchesId = row?.entryId === id || (row?.entryId == null && row?.rowId === id)
			if (!rowMatchesId) continue
			if (isSelfBundle || SELF_BUNDLE_NAMES.has(row?.moduleName)) {
				return { bundle: bundle?.name, id }
			}
		}
	}
	return null
}

function matchPluginsForSelfEntry(plugins, id) {
	if (!Array.isArray(plugins)) return null
	for (const entry of plugins) {
		if (entry?.entryId === id && SELF_BUNDLE_NAMES.has(entry?.moduleName)) {
			return { id, moduleName: entry.moduleName }
		}
	}
	return null
}

/**
 * Guard mutating `pluginManager/*` calls so mobile clients cannot disable or
 * remove the active Narwal bridge itself. Re-enabling (`enabled: true`) is allowed.
 */
export async function guardPluginManagerCall(bridge, device, method, args) {
	const name = args?.name
	if (method === 'setBundleEnabled') {
		if (SELF_BUNDLE_NAMES.has(name) && args?.enabled === false) {
			throw selfProtectedError({ bundle: name })
		}
		return
	}
	if (method === 'removeBundle' || method === 'updateBundle') {
		if (SELF_BUNDLE_NAMES.has(name)) {
			throw selfProtectedError({ bundle: name })
		}
		return
	}
	if (method !== 'setPluginEnabled' || args?.enabled !== false) return

	const id = args?.id
	if (isSelfRowTokenMatch(id)) {
		throw selfProtectedError({ id })
	}

	const invoke = bridge?.deps?.invoke
	if (typeof invoke !== 'function' || typeof id !== 'string' || id.length === 0) {
		throw selfProtectedError({ id, reason: 'identity-unavailable' })
	}

	const peer = device?.peer
	let checkedBundles = false
	let checkedPlugins = false
	try {
		const bundles = await invoke({
			namespace: 'pluginManager',
			method: 'listBundles',
			args: {},
			peer,
		})
		if (Array.isArray(bundles)) {
			checkedBundles = true
			const match = matchBundlesForSelfEntry(bundles, id)
			if (match) throw selfProtectedError(match)
		}
	} catch (error) {
		if (error?.code === 'narwal/bridge-self-protected') throw error
		/* fall through to listPlugins */
	}

	try {
		const plugins = await invoke({
			namespace: 'pluginManager',
			method: 'listPlugins',
			args: {},
			peer,
		})
		if (Array.isArray(plugins)) {
			checkedPlugins = true
			const match = matchPluginsForSelfEntry(plugins, id)
			if (match) throw selfProtectedError(match)
		}
	} catch (error) {
		if (error?.code === 'narwal/bridge-self-protected') throw error
	}

	// Fail closed: never allow disabling an entry if authoritative identity checks could not complete.
	if (!checkedBundles && !checkedPlugins) {
		throw bridgeError(
			'narwal/bridge-self-protected',
			SELF_PROTECTED_MESSAGE,
			{ id, reason: 'identity-verification-failed' },
		)
	}
}

/**
 * Load official plugin UI classification lists from the running DSH host when
 * available, falling back to static defaults with `source: 'fallback'`.
 */
export async function getPluginUiLists(_bridge) {
	let mod = null
	try {
		mod = await import('@deepseek-ai/dsh-official-bundles')
	} catch {
		mod = null
	}
	if (mod && typeof mod === 'object') {
		return {
			source: 'host',
			selfBundleNames: [...SELF_BUNDLE_NAMES],
			platform: process.platform,
			hiddenBundles: toStringList(mod.HIDDEN_BUNDLES),
			desktopOnlyBundles: toStringList(mod.DESKTOP_ONLY_BUNDLES),
			extensionBundles: toStringList(mod.EXTENSION_BUNDLES),
			moreBundles: toStringList(mod.MORE_BUNDLES),
			experimentalBundles: toStringList(mod.EXPERIMENTAL_BUNDLES),
		}
	}
	return {
		source: 'fallback',
		selfBundleNames: [...SELF_BUNDLE_NAMES],
		platform: process.platform,
		hiddenBundles: [...FALLBACK_PLUGIN_UI_LISTS.hiddenBundles],
		desktopOnlyBundles: [...FALLBACK_PLUGIN_UI_LISTS.desktopOnlyBundles],
		extensionBundles: [...FALLBACK_PLUGIN_UI_LISTS.extensionBundles],
		moreBundles: [...FALLBACK_PLUGIN_UI_LISTS.moreBundles],
		experimentalBundles: [...FALLBACK_PLUGIN_UI_LISTS.experimentalBundles],
	}
}

function isNonEmptySafeString(value) {
	return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0')
}

function isSafeRelativeDetailPath(value) {
	if (typeof value !== 'string' || value.length === 0) return false
	let decoded
	try {
		decoded = decodeURIComponent(value)
	} catch {
		return false
	}
	for (const candidate of [value, decoded]) {
		if (candidate.length === 0 || candidate.includes('\0')) return false
		if (candidate.startsWith('/') || candidate.startsWith('\\')) return false
		if (URL_SCHEME_RE.test(candidate)) return false
		const segments = candidate.split(/[\\/]/)
		if (segments.some(segment => segment === '..')) return false
	}
	return true
}

function buildDetailFileUrl(args) {
	const kind = args?.kind
	if (kind !== 'bundle' && kind !== 'market') {
		throw bridgeError('narwal/detail-file-invalid', 'Invalid detail file kind.', { kind })
	}
	const document = args?.document
	if (!isNonEmptySafeString(document)) {
		throw bridgeError('narwal/detail-file-invalid', 'Invalid detail file document.')
	}
	const path = args?.path
	if (!isSafeRelativeDetailPath(path)) {
		throw bridgeError('narwal/detail-file-invalid', 'Invalid detail file path.')
	}

	const params = new URLSearchParams()
	let pathname
	if (kind === 'bundle') {
		const bundle = args?.bundle
		if (!isNonEmptySafeString(bundle)) {
			throw bridgeError('narwal/detail-file-invalid', 'Invalid bundle name.')
		}
		pathname = '/api/plugin-manager/detail-file'
		params.set('bundle', bundle)
		params.set('document', document)
		params.set('path', path)
		if (Array.isArray(args?.sources)) {
			const sources = args.sources.filter(item => typeof item === 'string' && ALLOWED_DETAIL_SOURCES.has(item))
			if (sources.length > 0) params.set('sources', sources.join(','))
		}
	} else {
		pathname = '/api/plugin-market/detail-file'
		params.set('document', document)
		params.set('path', path)
	}
	return `http://narwal.local${pathname}?${params.toString()}`
}

function resolveSharedFetch(bridge) {
	if (typeof bridge?.deps?.fetch === 'function') {
		return (request, peer) => bridge.deps.fetch(request, peer)
	}
	if (typeof bridge?.deps?.sharedFetch?.fetch === 'function') {
		return (request, peer) => bridge.deps.sharedFetch.fetch(request, peer)
	}
	const connection = getService(bridge?.ctx, 'connection')
	if (connection && typeof connection.createSharedFetchHandler === 'function') {
		let handler = sharedFetchByConnection.get(connection)
		if (!handler) {
			try {
				handler = connection.createSharedFetchHandler('/api')
			} catch {
				return null
			}
			if (handler) sharedFetchByConnection.set(connection, handler)
		}
		if (typeof handler?.fetch === 'function') {
			return (request, peer) => handler.fetch(request, peer)
		}
		if (typeof handler === 'function') {
			return (request, peer) => handler(request, peer)
		}
	}
	const web = getService(bridge?.ctx, 'web')
	if (typeof web?.fetch === 'function') {
		return (request, peer) => web.fetch(request, peer)
	}
	const webServer = getService(bridge?.ctx, 'webServer')
	if (typeof webServer?.fetch === 'function') {
		return (request, peer) => webServer.fetch(request, peer)
	}
	return null
}

async function cancelBody(response) {
	try {
		await response?.body?.cancel?.()
	} catch { /* ignore */ }
}

async function readBoundedBytes(response, maxBytes) {
	const contentLengthRaw = response?.headers?.get?.('content-length')
	if (contentLengthRaw !== null && contentLengthRaw !== undefined && contentLengthRaw !== '') {
		const declared = Number(contentLengthRaw)
		if (Number.isFinite(declared) && declared > maxBytes) {
			await cancelBody(response)
			throw bridgeError('narwal/detail-file-too-large', 'Detail image exceeds size limit.', {
				maxBytes,
				byteLength: declared,
			})
		}
	}

	const getReader = response?.body?.getReader
	if (typeof getReader === 'function') {
		const reader = response.body.getReader()
		const chunks = []
		let total = 0
		try {
			while (true) {
				const { done, value } = await reader.read()
				if (done) break
				const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
				total += chunk.length
				if (total > maxBytes) {
					await reader.cancel().catch(() => {})
					throw bridgeError('narwal/detail-file-too-large', 'Detail image exceeds size limit.', {
						maxBytes,
						byteLength: total,
					})
				}
				chunks.push(chunk)
			}
		} finally {
			try { reader.releaseLock?.() } catch { /* ignore */ }
		}
		return Buffer.concat(chunks, total)
	}

	throw bridgeError(
		'narwal/detail-file-unavailable',
		'Host detail-file response does not support bounded streaming reads.',
	)
}

/**
 * Fetch a plugin bundle or market detail image through the Host's internal
 * `/api` shared fetch handler and encode it as a bounded base64 data URL.
 */
export async function readPluginDetailFile(bridge, args, device) {
	const url = buildDetailFileUrl(args)
	const fetchFn = resolveSharedFetch(bridge)
	if (!fetchFn) {
		throw bridgeError('narwal/detail-file-unavailable', 'Host detail-file fetch handler is unavailable.')
	}

	const request = new Request(url, { method: 'GET' })
	let response
	try {
		response = await fetchFn(request, device?.peer)
	} catch (error) {
		if (error?.code?.startsWith?.('narwal/detail-file-')) throw error
		throw bridgeError('narwal/detail-file-unavailable', error?.message ?? 'Failed to fetch detail file.')
	}
	if (!response || typeof response.ok !== 'boolean') {
		throw bridgeError('narwal/detail-file-unavailable', 'Host returned an invalid detail file response.')
	}
	if (!response.ok) {
		await cancelBody(response)
		throw bridgeError('narwal/detail-file-http-error', `Detail file request failed with status ${response.status}.`, {
			status: response.status,
		})
	}

	const rawContentType = response.headers?.get?.('content-type') ?? ''
	const contentType = rawContentType.split(';', 1)[0].trim().toLowerCase()
	if (!ALLOWED_IMAGE_MIME_TYPES.has(contentType)) {
		await cancelBody(response)
		throw bridgeError('narwal/detail-file-unsupported-type', 'Unsupported detail file content type.', {
			contentType,
		})
	}

	const buf = await readBoundedBytes(response, MAX_DETAIL_IMAGE_BYTES)
	return {
		contentType,
		dataUrl: `data:${contentType};base64,${buf.toString('base64')}`,
		byteLength: buf.length,
	}
}
