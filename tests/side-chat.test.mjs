import assert from 'node:assert/strict'
import test from 'node:test'

import {
	archiveUnusedSideChats,
	forkSideChat,
	invokeSideChatRpc,
	listSideChats,
	probeSideChatCapabilities,
	SIDE_CHAT_METHODS,
	sortSideChatItems,
} from '../side-chat.js'

function createBridge(handler, methods = []) {
	const methodSet = new Set(methods)
	return {
		ctx: {
			get(name) {
				if (name === 'typertGateway') {
					return {
						invoke: handler,
						methods: methodSet,
						hasMethod: name => methodSet.has(name),
					}
				}
				return undefined
			},
		},
		deps: {
			invoke: handler,
		},
	}
}

test('SIDE_CHAT_METHODS exposes expected RPC names', () => {
	assert.deepEqual(
		[...SIDE_CHAT_METHODS].sort(),
		['archiveUnusedSideChats', 'forkSideChat', 'listSideChats', 'sideChatCapabilities'],
	)
})

test('listSideChats keeps only origin=side, groups by parent without dropping orphans, and preserves projection order', async () => {
	const calls = []
	const bridge = createBridge(async ({ namespace, method, args }) => {
		calls.push({ namespace, method, args })
		if (namespace === 'session' && method === 'list') {
			return {
				items: [
					{ sessionId: 'root-1', updatedAt: 500, running: false, projections: { values: { title: 'Root' } } },
					{ sessionId: 'sub-1', parentSessionId: 'root-1', origin: 'subagent', updatedAt: 600, running: true },
					{ sessionId: 'side-b', parentSessionId: 'root-1', origin: 'side', updatedAt: 400, running: false, projections: { values: { title: 'Side B' } } },
					{ sessionId: 'side-a', parentSessionId: 'root-1', origin: 'side', updatedAt: 200, running: false, projections: { values: { title: 'Side A' } } },
					{ sessionId: 'side-other', parentSessionId: 'root-2', origin: 'side', updatedAt: 300, running: true },
					{ sessionId: 'side-orphan', parentSessionId: null, origin: 'side', updatedAt: 100, running: false },
					{ sessionId: 'rewind-1', parentSessionId: 'root-1', origin: 'rewind', updatedAt: 700, running: false },
				],
			}
		}
		if (namespace === 'session' && method === 'projections') {
			return {
				values: {
					sideConversations: [{ sessionId: 'side-a' }, { sessionId: 'side-b' }],
				},
			}
		}
		throw new Error(`unexpected ${namespace}/${method}`)
	}, ['session/list', 'session/fork', 'session/projections'])

	const all = await listSideChats(bridge, { peer: {} })
	assert.deepEqual(all.items.map(i => i.sessionId), ['side-other', 'side-b', 'side-a', 'side-orphan'])
	assert.deepEqual(Object.keys(all.byParent).sort(), ['root-1', 'root-2'])
	assert.deepEqual(all.orphans.map(i => i.sessionId), ['side-orphan'])
	assert.equal(all.capabilities.coreFork, true)
	assert.equal(all.capabilities.sidechatPlugin, false)

	const scoped = await listSideChats(bridge, { peer: {} }, { parentSessionId: 'root-1' })
	assert.deepEqual(scoped.items.map(i => i.sessionId), ['side-a', 'side-b'])
	assert.deepEqual(scoped.byParent['root-1'].map(i => i.sessionId), ['side-a', 'side-b'])
	assert.deepEqual(scoped.orphans, [])
	assert.ok(calls.some(c => c.namespace === 'session' && c.method === 'projections'))
})

test('forkSideChat falls back to core session/fork with origin=side and rejects nesting', async () => {
	const calls = []
	const bridge = createBridge(async ({ namespace, method, args }) => {
		calls.push({ namespace, method, args })
		if (namespace === 'session' && method === 'list') {
			return {
				items: [
					{ sessionId: 'root-1', running: false },
					{ sessionId: 'side-1', parentSessionId: 'root-1', origin: 'side', running: false },
					{ sessionId: 'sub-1', parentSessionId: 'root-1', origin: 'subagent', running: false },
				],
			}
		}
		if (namespace === 'session' && method === 'fork') {
			return { sessionId: 'side-new' }
		}
		throw new Error(`unexpected ${namespace}/${method}`)
	}, ['session/list', 'session/fork'])

	const forked = await forkSideChat(bridge, { peer: {} }, { sessionId: 'root-1', atSeq: 42 })
	assert.deepEqual(forked, {
		sessionId: 'side-new',
		parentSessionId: 'root-1',
		origin: 'side',
		via: 'session-fork',
	})
	const forkCall = calls.find(c => c.method === 'fork')
	assert.deepEqual(forkCall.args, { request: { sessionId: 'root-1', atSeq: 42, origin: 'side' } })

	await assert.rejects(
		() => forkSideChat(bridge, { peer: {} }, { sessionId: 'side-1' }),
		err => err.code === 'side-chat/nesting-not-allowed',
	)
	await assert.rejects(
		() => forkSideChat(bridge, { peer: {} }, { sessionId: 'sub-1' }),
		err => err.code === 'side-chat/nesting-not-allowed',
	)
	await assert.rejects(
		() => forkSideChat(bridge, { peer: {} }, { sessionId: 'root-1', atSeq: -1 }),
		err => err.code === 'gateway/bad-request',
	)
	await assert.rejects(
		() => forkSideChat(bridge, { peer: {} }, { sessionId: '  ' }),
		err => err.code === 'gateway/bad-request',
	)
})

test('forkSideChat prefers sidechat/fork when plugin is present and falls back on method-not-found', async () => {
	const bridgePlugin = createBridge(async ({ namespace, method, args }) => {
		if (namespace === 'session' && method === 'list') return { items: [{ sessionId: 'root-1' }] }
		if (namespace === 'sidechat' && method === 'fork') {
			assert.deepEqual(args, { request: { sessionId: 'root-1' } })
			return { sessionId: 'side-from-plugin' }
		}
		throw new Error(`unexpected ${namespace}/${method}`)
	}, ['session/list', 'session/fork', 'sidechat/fork'])

	const pluginResult = await forkSideChat(bridgePlugin, { peer: {} }, { sessionId: 'root-1' })
	assert.equal(pluginResult.via, 'sidechat-plugin')
	assert.equal(pluginResult.sessionId, 'side-from-plugin')

	const bridgeFallback = createBridge(async ({ namespace, method }) => {
		if (namespace === 'session' && method === 'list') return { items: [{ sessionId: 'root-1' }] }
		if (namespace === 'sidechat' && method === 'fork') {
			throw Object.assign(new Error('unknown method sidechat/fork'), { code: 'method-not-found' })
		}
		if (namespace === 'session' && method === 'fork') return { sessionId: 'side-fallback' }
		throw new Error(`unexpected ${namespace}/${method}`)
	}, ['session/list', 'session/fork', 'sidechat/fork'])

	const fallbackResult = await forkSideChat(bridgeFallback, { peer: {} }, { sessionId: 'root-1' })
	assert.equal(fallbackResult.via, 'session-fork')
	assert.equal(fallbackResult.sessionId, 'side-fallback')
})

test('archiveUnusedSideChats archives only blank idle side chats on fallback and uses plugin when mounted', async () => {
	const archived = []
	const bridgeFallback = createBridge(async ({ namespace, method, args }) => {
		if (namespace === 'session' && method === 'list') {
			return {
				items: [
					{ sessionId: 'side-blank', parentSessionId: 'root-1', origin: 'side', blank: true, running: false },
					{ sessionId: 'side-busy', parentSessionId: 'root-1', origin: 'side', blank: true, running: true },
					{ sessionId: 'side-used', parentSessionId: 'root-1', origin: 'side', blank: false, running: false },
					{ sessionId: 'side-other', parentSessionId: 'root-2', origin: 'side', blank: true, running: false },
				],
			}
		}
		if (namespace === 'workspace' && method === 'archiveSession') {
			archived.push(args.request.sessionId)
			return { ok: true }
		}
		return {}
	}, ['session/list', 'session/fork'])

	const res = await archiveUnusedSideChats(bridgeFallback, { peer: {} }, { parentSessionId: 'root-1' })
	assert.equal(res.via, 'workspace-archive')
	assert.deepEqual(res.archivedSessionIds, ['side-blank'])
	assert.deepEqual(archived, ['side-blank'])

	const bridgePlugin = createBridge(async ({ namespace, method, args }) => {
		if (namespace === 'sidechat' && method === 'archiveUnused') {
			assert.deepEqual(args, { request: { parentSessionId: 'root-1' } })
			return { archivedSessionIds: ['side-blank', 'side-old'] }
		}
		throw new Error(`unexpected ${namespace}/${method}`)
	}, ['session/list', 'sidechat/archiveUnused'])

	const pluginRes = await invokeSideChatRpc(bridgePlugin, { peer: {} }, 'archiveUnusedSideChats', { parentSessionId: 'root-1' })
	assert.equal(pluginRes.via, 'sidechat-plugin')
	assert.deepEqual(pluginRes.archivedSessionIds, ['side-blank', 'side-old'])
})

test('probeSideChatCapabilities and sortSideChatItems handle empty inputs deterministically', () => {
	assert.deepEqual(probeSideChatCapabilities(undefined), {
		coreFork: false,
		sidechatPlugin: false,
		archiveUnused: false,
	})
	const sorted = sortSideChatItems([
		{ sessionId: 'z', updatedAt: 100, running: false },
		{ sessionId: 'a', updatedAt: 100, running: false },
		{ sessionId: 'm', updatedAt: 50, running: true },
	])
	assert.deepEqual(sorted.map(i => i.sessionId), ['m', 'a', 'z'])
})
