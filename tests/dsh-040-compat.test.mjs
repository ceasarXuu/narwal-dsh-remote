import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { handleCodeReviewRpc } from '../code-review.js'
import { createWorkspaceBranchIndex } from '../github-projects/branch-index.js'
import { createProjectEvidence } from '../maid/host/project-evidence.js'
import { createRuntime } from '../maid/host/runtime.js'

function makeError(code, message) {
	const err = new Error(message)
	err.code = code
	return err
}

test('package.json declares 0.6.31 and DSH <0.5.0-0 range for 0.4.0-alpha.1', () => {
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	assert.equal(pkg.version, '0.6.31')
	assert.equal(pkg.engines?.dsh, '>=0.2.1-rc.1 <0.5.0-0')
	for (const dep of [
		'@deepseek-ai/dsh-deepseek-auth',
		'@deepseek-ai/dsh-storage-domain',
		'@deepseek-ai/dsh-tools',
	]) {
		assert.equal(pkg.peerDependencies?.[dep], '>=0.2.1-rc.1 <0.5.0-0', dep)
	}
})

test('code-review prefers worktreeUi namespace on DSH 0.4.0 for getWorktreeBases and requestWorktree', async () => {
	const calls = []
	const deps = {
		invoke: async req => {
			calls.push(req)
			if (req.namespace === 'worktreeUi' && req.method === 'worktreeBases') {
				return { current: 'main', local: ['main'], remotes: [] }
			}
			if (req.namespace === 'worktreeUi' && req.method === 'requestWorktree') {
				return { ok: true }
			}
			throw new Error(`unexpected call ${req.namespace}/${req.method}`)
		},
	}

	const bases = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p1',
		method: 'getWorktreeBases',
		args: { sessionId: 'sess-1', query: 'ma' },
	})
	assert.deepEqual(bases, { kind: 'ok', result: { current: 'main', local: ['main'], remotes: [] } })

	const reqRes = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p1',
		method: 'requestWorktree',
		args: { sessionId: 'sess-1', from: 'main', name: 'feat/test' },
	})
	assert.deepEqual(reqRes, { kind: 'ok', result: { ok: true } })

	assert.deepEqual(
		calls.map(c => `${c.namespace}/${c.method}`),
		['worktreeUi/worktreeBases', 'worktreeUi/requestWorktree'],
	)
})

test('code-review falls back to forgePanel when worktreeUi is unavailable (DSH 0.3.x)', async () => {
	const calls = []
	const deps = {
		invoke: async req => {
			calls.push(`${req.namespace}/${req.method}`)
			if (req.namespace === 'worktreeUi') {
				throw makeError('gateway/unknown-namespace', 'worktreeUi not found')
			}
			if (req.namespace === 'forgePanel' && req.method === 'worktreeBases') {
				return { current: 'dev', local: ['dev'], remotes: [] }
			}
			if (req.namespace === 'forgePanel' && req.method === 'requestWorktree') {
				return { created: false }
			}
			throw new Error(`unexpected call ${req.namespace}/${req.method}`)
		},
	}

	const bases = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p2',
		method: 'getWorktreeBases',
		args: { sessionId: 'sess-2', query: '' },
	})
	assert.deepEqual(bases, { kind: 'ok', result: { current: 'dev', local: ['dev'], remotes: [] } })

	const reqRes = await handleCodeReviewRpc({
		ctx: {},
		deps,
		peer: 'p2',
		method: 'requestWorktree',
		args: { sessionId: 'sess-2', from: null, name: 'fix/legacy' },
	})
	assert.deepEqual(reqRes, { kind: 'ok', result: { created: false } })

	assert.deepEqual(calls, [
		'worktreeUi/worktreeBases',
		'forgePanel/worktreeBases',
		'worktreeUi/requestWorktree',
		'forgePanel/requestWorktree',
	])
})

test('code-review normalizes worktreeUi error codes to forgePanel equivalents with causeCode', async () => {
	for (const suffix of ['branch-exists', 'not-a-checkout', 'restore-failed']) {
		const deps = {
			invoke: async () => {
				throw makeError(`worktreeUi/${suffix}`, `boom ${suffix}`)
			},
		}
		await assert.rejects(
			() => handleCodeReviewRpc({
				ctx: {},
				deps,
				peer: 'p3',
				method: 'requestWorktree',
				args: { sessionId: 'sess-3', from: 'main', name: 'x' },
			}),
			err => {
				assert.equal(err.code, `forgePanel/${suffix}`)
				assert.equal(err.details?.causeCode, `worktreeUi/${suffix}`)
				return true
			},
		)
	}
})

test('maid project-evidence and runtime support DSH 0.4.0 environments.mainDirectory and legacy workspace.path', async () => {
	const dirs = new Map([['env-1', '/tmp/narwal-v4-ws']])
	const workspaceRegistry = {
		environments: {
			mainDirectory: id => dirs.get(id),
		},
		list: () => [
			{ id: 'ws-v4', title: '', defaultEnvironmentId: 'env-1', sessionIds: [] },
			{ id: 'ws-v3', title: '', path: '/tmp/narwal-v3-ws', sessionIds: [] },
			{ id: 'ws-empty', title: '', sessionIds: [] },
		],
	}
	const store = {
		read: () => ({ sessionId: 'maid-main', tasks: [] }),
	}
	const ctx = { workspaceRegistry, logger: { warn() {} } }

	const evidence = createProjectEvidence(ctx, store)
	const scanned = await evidence.scan()
	assert.deepEqual(
		scanned.map(p => ({ id: p.id, title: p.title, path: p.path })),
		[
			{ id: 'ws-v4', title: '/tmp/narwal-v4-ws', path: '/tmp/narwal-v4-ws' },
			{ id: 'ws-v3', title: '/tmp/narwal-v3-ws', path: '/tmp/narwal-v3-ws' },
			{ id: 'ws-empty', title: 'ws-empty', path: '' },
		],
	)

	const runtime = createRuntime(ctx, { store, persona: {}, memory: {}, profile: {} })
	assert.deepEqual(runtime.workspaces(), [
		{ id: 'ws-v4', title: '/tmp/narwal-v4-ws' },
		{ id: 'ws-v3', title: '/tmp/narwal-v3-ws' },
		{ id: 'ws-empty', title: 'ws-empty' },
	])
})

test('github-projects branch-index resolves workspace directories from DSH 0.4.0 environments and legacy path', async () => {
	const seenDirs = []
	const registry = {
		environments: {
			mainDirectory: id => (id === 'env-a' ? '/repo/v4-app' : undefined),
		},
		list: () => [
			{ id: 'w-v4', defaultEnvironmentId: 'env-a' },
			{ id: 'w-v3', path: '/repo/v3-app' },
		],
	}
	const index = createWorkspaceBranchIndex({
		getRegistry: () => registry,
		reader: {
			async read(directories) {
				seenDirs.push(...directories)
				return {
					'/repo/v4-app': { path: '/repo/v4-app', repo: true, branch: 'main', detached: false, commit: 'abc123', readAt: '2026-12-23T00:00:00Z' },
					'/repo/v3-app': { path: '/repo/v3-app', repo: true, branch: 'dev', detached: false, commit: 'def456', readAt: '2026-12-23T00:00:00Z' },
				}
			},
		},
	})
	const snap = await index.read()
	assert.deepEqual(seenDirs, ['/repo/v4-app', '/repo/v3-app'])
	assert.equal(snap.workspaces['w-v4']?.branch, 'main')
	assert.equal(snap.workspaces['w-v4']?.path, '/repo/v4-app')
	assert.equal(snap.workspaces['w-v3']?.branch, 'dev')
	assert.equal(snap.workspaces['w-v3']?.path, '/repo/v3-app')
})
