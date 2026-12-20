import assert from 'node:assert/strict'
import test from 'node:test'

import {
	CODE_REVIEW_METHODS,
	handleCodeReviewRpc,
	hasCodeReviewCapability,
	isSafeForgeUrl,
} from '../code-review.js'

function asyncStream(frames, { onReturn, onDispose } = {}) {
	let index = 0
	const iterator = {
		async next() {
			if (index < frames.length) return { done: false, value: frames[index++] }
			return { done: true, value: undefined }
		},
		async return() {
			onReturn?.()
			return { done: true, value: undefined }
		},
		[Symbol.asyncIterator]() {
			return iterator
		},
	}
	return {
		[Symbol.asyncIterator]() {
			return iterator
		},
		dispose() {
			onDispose?.()
		},
	}
}

test('hasCodeReviewCapability detects mounted forgePanel service or gateway methods', () => {
	assert.equal(hasCodeReviewCapability(null), false)
	assert.equal(hasCodeReviewCapability({ get: () => undefined }), false)
	assert.equal(hasCodeReviewCapability({ get: (k) => k === 'forgePanel' ? {} : undefined }), true)
	assert.equal(hasCodeReviewCapability({
		get: (k) => k === 'typertGateway' ? { methods: new Set(['forgePanel/reviewLists']) } : undefined,
	}), true)
	assert.equal(hasCodeReviewCapability({
		get: (k) => k === 'typertGateway' ? { hasMethod: (m) => m === 'forgePanel/providerHosts' } : undefined,
	}), true)
})

test('isSafeForgeUrl allows https URLs and rejects unsafe schemes or credentials', () => {
	assert.equal(isSafeForgeUrl('https://github.com/org/repo/pull/42'), true)
	assert.equal(isSafeForgeUrl('https://gitlab.example.com/group/app/-/merge_requests/7'), true)
	assert.equal(isSafeForgeUrl('http://github.com/org/repo/pull/42'), false)
	assert.equal(isSafeForgeUrl('javascript:alert(1)'), false)
	assert.equal(isSafeForgeUrl('https://user:pass@github.com/org/repo/pull/42'), false)
	assert.equal(isSafeForgeUrl(''), false)
	assert.equal(isSafeForgeUrl('https://github.com/' + 'a'.repeat(2100)), false)
})

test('listCodeReviews waits for reading=false, normalizes query, and cleans up stream', async () => {
	let receivedArgs
	let returned = 0
	let disposed = 0
	const deps = {
		stream: async ({ namespace, method, args }) => {
			assert.equal(namespace, 'forgePanel')
			assert.equal(method, 'reviewLists')
			receivedArgs = args
			return asyncStream([
				{ reading: true, hosts: [{ forge: 'github', host: 'github.com', viewer: 'alice', signIn: null, lists: {} }] },
				{
					reading: false,
					hosts: [{
						forge: 'github',
						host: 'github.com',
						viewer: 'alice',
						signIn: null,
						lists: {
							'review-requested': {
								total: 1,
								items: [{
									ref: { repository: { forge: 'github', host: 'github.com', owner: 'acme', name: 'web' }, number: 12 },
									state: 'open',
									url: 'https://github.com/acme/web/pull/12',
									title: 'Fix login race',
									draft: false,
									author: 'bob',
									headSha: 'abc123',
									checksRollup: 'success',
									reviewDecision: 'review-required',
									viewerReview: null,
									viewerRequest: { team: null },
									updatedAt: '2026-12-19T10:00:00Z',
									createdAt: '2026-12-18T10:00:00Z',
								}],
							},
						},
					}],
				},
			], { onReturn: () => { returned += 1 }, onDispose: () => { disposed += 1 } })
		},
	}

	const res = await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'listCodeReviews',
		args: { states: ['open', 'bogus'], order: 'invalid' },
	})
	assert.deepEqual(receivedArgs.query, { repository: null, states: ['open'], order: 'updated', author: null })
	assert.equal(res.kind, 'lists')
	assert.equal(res.reading, false)
	assert.equal(res.hosts[0].lists['review-requested'].items[0].ref.number, 12)
	assert.equal(returned, 1)
	assert.equal(disposed, 1)
})

test('listCodeReviews degrades cleanly to unavailable when forgePanel bundle is disabled', async () => {
	const deps = {
		stream: async () => {
			throw Object.assign(new Error('unknown namespace: forgePanel'), { code: 'method-not-found' })
		},
	}
	const res = await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'listCodeReviews',
		args: {},
	})
	assert.deepEqual(res, { kind: 'unavailable', reason: 'not-enabled' })
})

test('getCodeReviewDetail polls when snapshot is missing and tolerates unsupported activity/checks', async () => {
	const calls = []
	let crCall = 0
	const deps = {
		stream: async ({ method }) => {
			calls.push(`stream:${method}`)
			crCall += 1
			if (crCall === 1) return asyncStream([{ url: 'https://github.com/acme/web/pull/9', update: null, snapshot: null }])
			return asyncStream([{
				url: 'https://github.com/acme/web/pull/9',
				ref: { repository: { forge: 'github', host: 'github.com', owner: 'acme', name: 'web' }, number: 9 },
				forge: { id: 'github', name: 'GitHub' },
				update: { kind: 'ready' },
				snapshot: { headSha: 'deadbeef', headBranch: 'feat/x', baseBranch: 'main', state: 'open', draft: false },
				reviewRevision: 2,
			}])
		},
		invoke: async ({ method, args }) => {
			calls.push(`invoke:${method}`)
			if (method === 'reviewPoll') return undefined
			if (method === 'reviewDescription') return { body: 'Hello PR', labels: [{ name: 'bug', color: '#ff0000' }] }
			if (method === 'reviewActivity') throw Object.assign(new Error('unsupported'), { code: 'forgePanel/activity-failed' })
			if (method === 'reviewChecks') {
				assert.equal(args.headSha, 'deadbeef')
				return { checks: [] }
			}
			throw new Error(`unexpected ${method}`)
		},
	}

	const res = await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'getCodeReviewDetail',
		args: { url: 'https://github.com/acme/web/pull/9' },
	})
	assert.equal(res.kind, 'detail')
	assert.equal(res.snapshot.headSha, 'deadbeef')
	assert.equal(res.description.body, 'Hello PR')
	assert.equal(res.activity, null)
	assert.equal(res.activityError, 'forgePanel/activity-failed')
	assert.deepEqual(res.checks, { checks: [] })
	assert.ok(calls.includes('invoke:reviewPoll'))
})

test('getCodeReviewDiff caps oversized hunks and marks truncated', async () => {
	const bigLines = Array.from({ length: 300 }, (_, i) => ({ kind: 'add', text: `line ${i}` }))
	const deps = {
		stream: async () => asyncStream([{ snapshot: { headSha: 'abc' } }]),
		invoke: async ({ method }) => {
			assert.equal(method, 'reviewDiff')
			return {
				headSha: 'abc',
				localAhead: 0,
				fileUrls: { 'src/a.ts': 'https://github.com/acme/web/blob/abc/src/a.ts', 'src/bad.ts': 'javascript:alert(1)' },
				files: [{
					path: 'src/a.ts',
					status: 'modified',
					binary: false,
					oversized: false,
					additions: 300,
					deletions: 0,
					hunks: [{ header: '@@ -1,1 +1,300 @@', lines: bigLines }],
				}],
			}
		},
	}
	const res = await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'getCodeReviewDiff',
		args: { url: 'https://github.com/acme/web/pull/9' },
	})
	assert.equal(res.kind, 'diff')
	assert.equal(res.truncated, true)
	assert.equal(res.files[0].hunks[0].lines.length, 240)
	assert.equal(res.fileUrls['src/a.ts'], 'https://github.com/acme/web/blob/abc/src/a.ts')
	assert.equal(res.fileUrls['src/bad.ts'], undefined)
})

test('getCodeReviewDetail and getCodeReviewDiff wait for snapshot frame before proceeding', async () => {
	let diffSawSnapshot = false
	let streamClosedBeforeSnapshot = false
	const frames = [
		{ url: 'https://github.com/acme/web/pull/15', update: null, snapshot: null },
		{
			url: 'https://github.com/acme/web/pull/15',
			ref: { repository: { forge: 'github', host: 'github.com', owner: 'acme', name: 'web' }, number: 15 },
			update: { snapshot: { headSha: 'cafebabe' } },
			snapshot: { headSha: 'cafebabe', state: 'open' },
			reviewRevision: 1,
		},
	]
	let latestSnapshot = null
	const deps = {
		stream: async ({ method }) => {
			assert.equal(method, 'reviewChangeRequest')
			const raw = asyncStream(frames)
			let count = 0
			const it = raw[Symbol.asyncIterator]()
			return {
				[Symbol.asyncIterator]() {
					return {
						async next() {
							const res = await it.next()
							count += 1
							if (!res.done && res.value?.snapshot) latestSnapshot = res.value.snapshot
							return res
						},
						async return() {
							if (count < 2) streamClosedBeforeSnapshot = true
							return it.return()
						},
					}
				},
				dispose() {
					raw.dispose()
				},
			}
		},
		invoke: async ({ method }) => {
			if (method === 'reviewDescription') return { body: 'desc', labels: [] }
			if (method === 'reviewActivity') return { items: [], truncated: false, viewerCanComment: false }
			if (method === 'reviewChecks') return { checks: [] }
			if (method === 'reviewDiff') {
				diffSawSnapshot = latestSnapshot !== null
				return {
					headSha: 'cafebabe',
					localAhead: null,
					fileUrls: {},
					files: [{
						path: 'src/fix.ts',
						status: 'modified',
						binary: false,
						oversized: false,
						additions: 1,
						deletions: 1,
						hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' ctx', '-old', '+new'] }],
					}],
				}
			}
			throw new Error(`unexpected ${method}`)
		},
	}

	const detail = await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'getCodeReviewDetail',
		args: { url: 'https://github.com/acme/web/pull/15' },
	})
	assert.equal(detail.snapshot.headSha, 'cafebabe')
	assert.equal(streamClosedBeforeSnapshot, false)

	latestSnapshot = null
	const diff = await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'getCodeReviewDiff',
		args: { url: 'https://github.com/acme/web/pull/15' },
	})
	assert.equal(diffSawSnapshot, true)
	assert.equal(diff.files[0].hunks[0].oldStart, 1)
	assert.deepEqual(diff.files[0].hunks[0].lines, [' ctx', '-old', '+new'])
})

test('stageCodeReviewSession, trackCodeReview, postCodeReviewComment validate inputs', async () => {
	const seen = []
	const deps = {
		invoke: async ({ method, args }) => {
			seen.push({ method, args })
			return { ok: true }
		},
	}
	await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'stageCodeReviewSession',
		args: { sessionId: 'sess-1', url: 'https://github.com/acme/web/pull/1' },
	})
	await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'trackCodeReview',
		args: { sessionId: 'sess-1', url: 'https://github.com/acme/web/pull/1' },
	})
	await handleCodeReviewRpc({
		ctx: { get: () => undefined },
		deps,
		peer: { id: 'p1' },
		method: 'postCodeReviewComment',
		args: { url: 'https://github.com/acme/web/pull/1', body: '  LGTM!  ' },
	})
	assert.deepEqual(seen, [
		{ method: 'reviewStage', args: { sessionId: 'sess-1', url: 'https://github.com/acme/web/pull/1' } },
		{ method: 'track', args: { sessionId: 'sess-1', url: 'https://github.com/acme/web/pull/1' } },
		{ method: 'reviewComment', args: { url: 'https://github.com/acme/web/pull/1', body: 'LGTM!' } },
	])

	await assert.rejects(
		() => handleCodeReviewRpc({ ctx: null, deps, peer: { id: 'p1' }, method: 'postCodeReviewComment', args: { url: 'https://github.com/a/b/pull/1', body: '   ' } }),
		{ code: 'narwal/bad-request' },
	)
	await assert.rejects(
		() => handleCodeReviewRpc({ ctx: null, deps, peer: { id: 'p1' }, method: 'trackCodeReview', args: { sessionId: '', url: 'https://github.com/a/b/pull/1' } }),
		{ code: 'narwal/bad-request' },
	)
	assert.ok(CODE_REVIEW_METHODS.includes('codeReviewStatus'))
})
