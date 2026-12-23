import { isMethodNotFoundError } from './dsh-compat.js'

export const CODE_REVIEW_METHODS = [
	'codeReviewStatus',
	'listCodeReviews',
	'getCodeReviewDetail',
	'getCodeReviewDiff',
	'refreshCodeReviews',
	'stageCodeReviewSession',
	'trackCodeReview',
	'postCodeReviewComment',
	'submitCodeReview',
	'mergeCodeReview',
	'markCodeReviewReady',
	'rerunCodeReviewChecks',
	'setCodeReviewAutoMerge',
	'getLocalDiff',
	'getWorktreeBases',
	'requestWorktree',
]

const VALID_STATES = new Set(['open', 'closed', 'merged'])
const VALID_ORDERS = new Set(['updated', 'newest', 'oldest'])
const VALID_MERGE_METHODS = new Set(['merge', 'squash', 'rebase'])
const VALID_REVIEW_EVENTS = new Set(['comment', 'approve', 'request-changes'])
const VALID_DIFF_SIDES = new Set(['L', 'R'])
const VALID_LOCAL_DIFF_SCOPES = new Set(['uncommitted', 'unstaged', 'staged'])
const VALID_LIST_KINDS = ['review-requested', 'authored', 'involved']
const MAX_URL_LENGTH = 2048
const MAX_SESSION_ID_LENGTH = 256
const MAX_COMMENT_LENGTH = 65_536
const MAX_LIST_ITEMS_PER_BUCKET = 100
const MAX_LIST_FRAMES = 8
const MAX_DIFF_FILES = 120
const MAX_HUNK_LINES = 240
const MAX_ACTIVITY_ITEMS = 80
const DEFAULT_TIMEOUT_MS = 25_000

const KNOWN_FORGE_ERRORS = new Set([
	'forgePanel/unrecognized-url',
	'forgePanel/not-bound',
	'forgePanel/stale-head',
	'forgePanel/action-failed',
	'forgePanel/action-unknown',
	'forgePanel/diff-too-large',
	'forgePanel/diff-failed',
	'forgePanel/checks-failed',
	'forgePanel/description-failed',
	'forgePanel/activity-failed',
	'forgePanel/review-unsupported',
	'forgePanel/review-failed',
	'forgePanel/worktrees-unavailable',
	'forgePanel/session-busy',
	'forgePanel/invalid-branch',
	'forgePanel/invalid-name',
	'forgePanel/branch-exists',
	'forgePanel/session-started',
	'forgePanel/no-worktree',
	'forgePanel/restore-failed',
	'forgePanel/not-a-checkout',
	'forgePanel/base-missing',
	'forgePanel/head-missing',
	'forgePanel/commits-missing',
	'forgePanel/commits-not-linear',
	'forgePanel/filter-config-failed',
	'forgePanel/no-fork-point',
])

function safeService(ctx, key) {
	if (!ctx) return undefined
	if (typeof ctx.get === 'function') {
		try {
			return ctx.get(key)
		} catch {
			return undefined
		}
	}
	try {
		return ctx[key]
	} catch {
		return undefined
	}
}

function codeReviewError(code, message, details = {}) {
	return Object.assign(new Error(message), { code, details })
}

export function isSafeForgeUrl(value) {
	if (typeof value !== 'string') return false
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false
	try {
		const url = new URL(trimmed)
		if (url.protocol !== 'https:') return false
		if (url.username || url.password) return false
		if (!url.hostname) return false
		return true
	} catch {
		return false
	}
}

function requireForgeUrl(value) {
	if (!isSafeForgeUrl(value)) {
		throw codeReviewError('narwal/bad-request', '需要有效的 HTTPS 代码审查链接。', { field: 'url' })
	}
	return value.trim()
}

function requireSessionId(value) {
	const trimmed = typeof value === 'string' ? value.trim() : ''
	if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH) {
		throw codeReviewError('narwal/bad-request', '缺少有效的会话标识。', { field: 'sessionId' })
	}
	return trimmed
}

function optionalSessionId(value) {
	if (value === undefined || value === null) return null
	return requireSessionId(value)
}

function requireNonEmptyString(value, field, maxLen = 512) {
	const trimmed = typeof value === 'string' ? value.trim() : ''
	if (!trimmed || trimmed.length > maxLen) {
		throw codeReviewError('narwal/bad-request', `缺少有效的 ${field}。`, { field })
	}
	return trimmed
}

function requireMergeMethod(value, field = 'method') {
	if (typeof value !== 'string' || !VALID_MERGE_METHODS.has(value)) {
		throw codeReviewError('narwal/bad-request', '无效的合并方式。', { field })
	}
	return value
}

function normalizeInlineComment(raw, fieldPrefix = 'request') {
	if (!raw || typeof raw !== 'object') {
		throw codeReviewError('narwal/bad-request', '无效的行内评论。', { field: fieldPrefix })
	}
	const path = requireNonEmptyString(raw.path, `${fieldPrefix}.path`, 1024)
	if (typeof raw.side !== 'string' || !VALID_DIFF_SIDES.has(raw.side)) {
		throw codeReviewError('narwal/bad-request', '无效的差异侧标记。', { field: `${fieldPrefix}.side` })
	}
	const startLine = raw.startLine
	const endLine = raw.endLine
	if (!Number.isSafeInteger(startLine) || startLine < 1) {
		throw codeReviewError('narwal/bad-request', '无效的起始行号。', { field: `${fieldPrefix}.startLine` })
	}
	if (!Number.isSafeInteger(endLine) || endLine < startLine) {
		throw codeReviewError('narwal/bad-request', '无效的结束行号。', { field: `${fieldPrefix}.endLine` })
	}
	const body = requireNonEmptyString(raw.body, `${fieldPrefix}.body`, MAX_COMMENT_LENGTH)
	return { path, side: raw.side, startLine, endLine, body }
}

function normalizeSubmitReviewRequest(raw) {
	if (!raw || typeof raw !== 'object') {
		throw codeReviewError('narwal/bad-request', '缺少有效的审查提交内容。', { field: 'request' })
	}
	const headSha = requireNonEmptyString(raw.headSha, 'request.headSha', 128)
	if (raw.kind === 'comment') {
		return {
			kind: 'comment',
			headSha,
			...normalizeInlineComment(raw, 'request'),
		}
	}
	if (raw.kind === 'review') {
		if (typeof raw.event !== 'string' || !VALID_REVIEW_EVENTS.has(raw.event)) {
			throw codeReviewError('narwal/bad-request', '无效的审查结论。', { field: 'request.event' })
		}
		if (typeof raw.body !== 'string' || raw.body.length > MAX_COMMENT_LENGTH) {
			throw codeReviewError('narwal/bad-request', '无效的审查说明。', { field: 'request.body' })
		}
		const rawComments = raw.comments === undefined ? [] : raw.comments
		if (!Array.isArray(rawComments)) {
			throw codeReviewError('narwal/bad-request', '无效的审查行内评论列表。', { field: 'request.comments' })
		}
		return {
			kind: 'review',
			headSha,
			event: raw.event,
			body: raw.body,
			comments: rawComments.map((item, idx) => normalizeInlineComment(item, `request.comments[${idx}]`)),
		}
	}
	throw codeReviewError('narwal/bad-request', '无效的审查提交类型。', { field: 'request.kind' })
}

function normalizeAutoMergeRequest(raw) {
	if (!raw || typeof raw !== 'object' || typeof raw.enabled !== 'boolean') {
		throw codeReviewError('narwal/bad-request', '无效的自动合并配置。', { field: 'request' })
	}
	if (!raw.enabled) return { enabled: false }
	return {
		enabled: true,
		method: requireMergeMethod(raw.method, 'request.method'),
		headSha: requireNonEmptyString(raw.headSha, 'request.headSha', 128),
	}
}

function normalizeLocalDiffCommits(commits) {
	if (commits === null || commits === undefined) return null
	if (Array.isArray(commits)) {
		if (!commits.every(c => typeof c === 'string' && c.trim().length > 0 && c.length <= 128)) {
			throw codeReviewError('narwal/bad-request', '无效的提交列表。', { field: 'scope.commits' })
		}
		return commits.map(c => c.trim())
	}
	if (typeof commits === 'object') {
		const out = {}
		for (const [key, value] of Object.entries(commits)) {
			if (value === null || value === undefined) out[key] = value
			else if (typeof value === 'string' && value.trim().length > 0 && value.length <= 128) out[key] = value.trim()
			else throw codeReviewError('narwal/bad-request', '无效的提交范围。', { field: 'scope.commits' })
		}
		return out
	}
	throw codeReviewError('narwal/bad-request', '无效的提交范围。', { field: 'scope.commits' })
}

function normalizeLocalDiffScope(scope) {
	if (!scope || typeof scope !== 'object' || typeof scope.kind !== 'string') {
		throw codeReviewError('narwal/bad-request', '无效的本地差异范围。', { field: 'scope' })
	}
	const hasHead = scope.head !== undefined
	const head = hasHead ? requireNonEmptyString(scope.head, 'scope.head', 128) : undefined
	if (scope.kind === 'branch') {
		const base = scope.base === null || scope.base === undefined
			? null
			: requireNonEmptyString(scope.base, 'scope.base', 256)
		const commits = normalizeLocalDiffCommits(scope.commits)
		return {
			kind: 'branch',
			...(hasHead ? { head } : {}),
			base,
			commits,
		}
	}
	if (VALID_LOCAL_DIFF_SCOPES.has(scope.kind)) {
		return {
			kind: scope.kind,
			...(hasHead ? { head } : {}),
		}
	}
	throw codeReviewError('narwal/bad-request', '无效的本地差异范围类型。', { field: 'scope.kind' })
}

function normalizeQuery(args) {
	const rawStates = Array.isArray(args?.states) ? args.states : ['open']
	const states = [...new Set(rawStates.filter(s => typeof s === 'string' && VALID_STATES.has(s)))]
	const order = typeof args?.order === 'string' && VALID_ORDERS.has(args.order) ? args.order : 'updated'
	const author = typeof args?.author === 'string' && args.author.trim() ? args.author.trim().slice(0, 128) : null
	let repository = null
	if (args?.repository && typeof args.repository === 'object') {
		const host = typeof args.repository.host === 'string' ? args.repository.host.trim() : ''
		const owner = typeof args.repository.owner === 'string' ? args.repository.owner.trim() : ''
		const name = typeof args.repository.name === 'string' ? args.repository.name.trim() : ''
		if (host && owner && name && host.length <= 256 && owner.length <= 128 && name.length <= 256) {
			repository = { host, owner, name }
		}
	}
	return {
		repository,
		states: states.length > 0 ? states : ['open'],
		order,
		author,
	}
}

function isWorktreeUiUnavailable(error) {
	if (isMethodNotFoundError(error)) return true
	const code = typeof error?.code === 'string' ? error.code : ''
	if (code === 'gateway/unknown-namespace' || code === 'gateway/unknown-method') {
		return true
	}
	const message = typeof error?.message === 'string' ? error.message : ''
	return /\bworktreeUi\b[^\n]*(?:not\s+found|unknown|unavailable|not\s+registered)/i.test(message)
}

function isUnavailableError(error) {
	if (isMethodNotFoundError(error)) return true
	const code = typeof error?.code === 'string' ? error.code : ''
	if (code === 'narwal/dsh-upgrade-required' || code === 'gateway/unknown-namespace' || code === 'gateway/unknown-method') {
		return true
	}
	const message = typeof error?.message === 'string' ? error.message : ''
	return /\b(?:forgePanel|worktreeUi)\b[^\n]*(?:not\s+found|unknown|unavailable|not\s+registered)/i.test(message)
}

function normalizeForgeError(error) {
	const code = typeof error?.code === 'string' ? error.code : ''
	if (KNOWN_FORGE_ERRORS.has(code) || code === 'narwal/bad-request') {
		return codeReviewError(code, error?.message ?? '代码审查请求失败。', error?.details ?? {})
	}
	if (code.startsWith('worktreeUi/')) {
		const mapped = `forgePanel/${code.slice('worktreeUi/'.length)}`
		if (KNOWN_FORGE_ERRORS.has(mapped)) {
			const baseDetails = error?.details && typeof error.details === 'object' ? error.details : {}
			return codeReviewError(mapped, error?.message ?? '工作树操作失败。', {
				...baseDetails,
				causeCode: code,
			})
		}
	}
	return codeReviewError('narwal/code-review', error?.message ?? '桌面端无法读取代码审查数据。', {
		causeCode: code || 'unknown',
	})
}

export function hasCodeReviewCapability(ctx) {
	const gateway = safeService(ctx, 'typertGateway')
	if (safeService(ctx, 'forgePanel')) return true
	if (!gateway) return false
	const probes = ['forgePanel/reviewLists', 'forgePanel/providerHosts']
	if (typeof gateway.hasMethod === 'function') {
		return probes.some(name => Boolean(gateway.hasMethod(name)))
	}
	if (gateway.methods instanceof Set) {
		return probes.some(name => gateway.methods.has(name))
	}
	if (Array.isArray(gateway.methods)) {
		return probes.some(name => gateway.methods.includes(name))
	}
	return false
}

async function withTimeout(promise, timeoutMs, message = '桌面端读取代码审查数据超时。') {
	let timer
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(codeReviewError('narwal/timeout', message, { reason: 'timeout' })), timeoutMs)
				timer.unref?.()
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

async function closeStream(iterator, handle) {
	try { await iterator?.return?.() } catch { /* ignore */ }
	try { handle?.dispose?.() } catch { /* ignore */ }
}

async function readStreamFrames(deps, peer, method, args, { maxFrames = 1, timeoutMs = DEFAULT_TIMEOUT_MS, stopWhen } = {}) {
	if (typeof deps?.stream !== 'function') {
		throw codeReviewError('narwal/bridge', 'stream() bridge not wired')
	}
	const handle = await withTimeout(
		deps.stream({ namespace: 'forgePanel', method, args, peer }),
		timeoutMs,
	)
	const iterator = handle?.[Symbol.asyncIterator]?.()
	if (!iterator) {
		await closeStream(null, handle)
		throw codeReviewError('narwal/bridge', `forgePanel/${method} returned no async iterator`)
	}
	const frames = []
	const deadline = Date.now() + timeoutMs
	try {
		while (frames.length < maxFrames) {
			const remaining = Math.max(100, deadline - Date.now())
			const next = await withTimeout(iterator.next(), remaining)
			if (next?.done) break
			frames.push(next.value)
			if (stopWhen && stopWhen(next.value)) break
		}
		return frames
	} finally {
		await closeStream(iterator, handle)
	}
}

function invokeForge(deps, peer, method, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
	if (typeof deps?.invoke !== 'function') {
		return Promise.reject(codeReviewError('narwal/bridge', 'invoke() bridge not wired'))
	}
	return withTimeout(
		deps.invoke({ namespace: 'forgePanel', method, args, peer }),
		timeoutMs,
	)
}

async function invokeWorktree(deps, peer, method, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
	if (typeof deps?.invoke !== 'function') {
		throw codeReviewError('narwal/bridge', 'invoke() bridge not wired')
	}
	try {
		return await withTimeout(
			deps.invoke({ namespace: 'worktreeUi', method, args, peer }),
			timeoutMs,
		)
	} catch (error) {
		if (!isWorktreeUiUnavailable(error)) throw error
		return await invokeForge(deps, peer, method, args, timeoutMs)
	}
}

function normalizeSummary(item) {
	if (!item || typeof item !== 'object') return null
	const ref = item.ref
	const repo = ref?.repository
	if (!repo || typeof repo.owner !== 'string' || typeof repo.name !== 'string' || !Number.isSafeInteger(ref?.number)) {
		return null
	}
	const url = isSafeForgeUrl(item.url) ? item.url.trim() : null
	if (!url) return null
	return {
		ref: {
			repository: {
				forge: typeof repo.forge === 'string' ? repo.forge : 'github',
				host: typeof repo.host === 'string' ? repo.host : '',
				owner: repo.owner,
				name: repo.name,
			},
			number: ref.number,
		},
		state: typeof item.state === 'string' ? item.state : 'open',
		url,
		title: typeof item.title === 'string' ? item.title : '',
		draft: item.draft === true,
		author: typeof item.author === 'string' ? item.author : null,
		headSha: typeof item.headSha === 'string' ? item.headSha : null,
		checksRollup: typeof item.checksRollup === 'string' ? item.checksRollup : 'none',
		reviewDecision: typeof item.reviewDecision === 'string' ? item.reviewDecision : 'none',
		viewerReview: item.viewerReview && typeof item.viewerReview === 'object' ? {
			verdict: typeof item.viewerReview.verdict === 'string' ? item.viewerReview.verdict : 'commented',
			reviewedSha: typeof item.viewerReview.reviewedSha === 'string' ? item.viewerReview.reviewedSha : null,
		} : null,
		viewerRequest: item.viewerRequest && typeof item.viewerRequest === 'object'
			? { team: typeof item.viewerRequest.team === 'string' ? item.viewerRequest.team : null }
			: null,
		updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
		createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
	}
}

function normalizeReviewFrame(frame) {
	const rawHosts = Array.isArray(frame?.hosts) ? frame.hosts : []
	const hosts = rawHosts.map((entry) => {
		const rawLists = entry?.lists && typeof entry.lists === 'object' ? entry.lists : {}
		const lists = {}
		for (const kind of VALID_LIST_KINDS) {
			const bucket = rawLists[kind]
			if (!bucket || typeof bucket !== 'object') continue
			const rawItems = Array.isArray(bucket.items) ? bucket.items : null
			const normalized = rawItems
				? rawItems.slice(0, MAX_LIST_ITEMS_PER_BUCKET).map(normalizeSummary).filter(Boolean)
				: null
			lists[kind] = {
				items: normalized,
				total: Number.isSafeInteger(bucket.total) ? bucket.total : (normalized?.length ?? 0),
				truncated: Boolean(bucket.truncated || (rawItems && rawItems.length > MAX_LIST_ITEMS_PER_BUCKET)),
				...(typeof bucket.error === 'string' ? { error: bucket.error } : {}),
			}
		}
		return {
			forge: typeof entry?.forge === 'string' ? entry.forge : 'github',
			host: typeof entry?.host === 'string' ? entry.host : '',
			viewer: typeof entry?.viewer === 'string' ? entry.viewer : null,
			signIn: typeof entry?.signIn === 'string' ? entry.signIn : null,
			lists,
		}
	})
	return {
		kind: 'lists',
		hosts,
		reading: frame?.reading === true,
		generatedAt: new Date().toISOString(),
	}
}

function hasSnapshotOrError(frame) {
	return Boolean(frame?.snapshot) || Boolean(frame?.update && typeof frame.update === 'object' && 'error' in frame.update)
}

async function ensureChangeRequestSnapshot(deps, peer, url, timeoutMs) {
	const frames = await readStreamFrames(
		deps,
		peer,
		'reviewChangeRequest',
		{ url },
		{
			maxFrames: 8,
			timeoutMs,
			stopWhen: hasSnapshotOrError,
		},
	)
	let changeRequest = frames.at(-1) ?? null
	if (changeRequest?.snapshot) return changeRequest

	const pollPromise = Promise.resolve()
		.then(() => invokeForge(deps, peer, 'reviewPoll', { url }, timeoutMs))
		.catch(() => undefined)
	const polledFrames = await readStreamFrames(
		deps,
		peer,
		'reviewChangeRequest',
		{ url },
		{
			maxFrames: 8,
			timeoutMs,
			stopWhen: hasSnapshotOrError,
		},
	).catch(() => [])
	await pollPromise
	const latestPolled = polledFrames.at(-1)
	if (latestPolled) changeRequest = latestPolled
	return changeRequest
}

function capDiffFiles(rawDiff) {
	const files = Array.isArray(rawDiff?.files) ? rawDiff.files : []
	const truncatedFiles = files.length > MAX_DIFF_FILES
	let anyHunkTruncated = false
	const cappedFiles = files.slice(0, MAX_DIFF_FILES).map((file) => {
		const hunks = Array.isArray(file?.hunks) ? file.hunks : []
		let remaining = MAX_HUNK_LINES
		const keptHunks = []
		for (const hunk of hunks) {
			if (remaining <= 0) {
				anyHunkTruncated = true
				break
			}
			const lines = Array.isArray(hunk?.lines) ? hunk.lines : []
			if (lines.length > remaining) {
				anyHunkTruncated = true
				keptHunks.push({
					...hunk,
					...(typeof hunk?.oldStart === 'number' ? { oldStart: hunk.oldStart } : {}),
					...(typeof hunk?.oldLines === 'number' ? { oldLines: hunk.oldLines } : {}),
					...(typeof hunk?.newStart === 'number' ? { newStart: hunk.newStart } : {}),
					...(typeof hunk?.newLines === 'number' ? { newLines: hunk.newLines } : {}),
					...(typeof hunk?.header === 'string' ? { header: hunk.header } : {}),
					lines: lines.slice(0, remaining),
					truncated: true,
				})
				remaining = 0
			} else {
				keptHunks.push({
					...hunk,
					...(typeof hunk?.oldStart === 'number' ? { oldStart: hunk.oldStart } : {}),
					...(typeof hunk?.oldLines === 'number' ? { oldLines: hunk.oldLines } : {}),
					...(typeof hunk?.newStart === 'number' ? { newStart: hunk.newStart } : {}),
					...(typeof hunk?.newLines === 'number' ? { newLines: hunk.newLines } : {}),
					...(typeof hunk?.header === 'string' ? { header: hunk.header } : {}),
					lines,
				})
				remaining -= lines.length
			}
		}
		return {
			path: typeof file?.path === 'string' ? file.path : '',
			previousPath: typeof file?.previousPath === 'string' ? file.previousPath : null,
			status: typeof file?.status === 'string' ? file.status : 'modified',
			binary: file?.binary === true,
			oversized: file?.oversized === true,
			untracked: file?.untracked === true,
			submodule: file?.submodule === true,
			additions: Number.isSafeInteger(file?.additions) ? file.additions : 0,
			deletions: Number.isSafeInteger(file?.deletions) ? file.deletions : 0,
			hunks: keptHunks,
		}
	})
	const rawFileUrls = rawDiff?.fileUrls && typeof rawDiff.fileUrls === 'object' ? rawDiff.fileUrls : {}
	const fileUrls = {}
	for (const file of cappedFiles) {
		const candidate = rawFileUrls[file.path]
		if (isSafeForgeUrl(candidate)) fileUrls[file.path] = candidate
	}
	return {
		kind: 'diff',
		headSha: typeof rawDiff?.headSha === 'string' ? rawDiff.headSha : null,
		files: cappedFiles,
		localAhead: Number.isSafeInteger(rawDiff?.localAhead) ? rawDiff.localAhead : null,
		fileUrls,
		truncated: truncatedFiles || anyHunkTruncated,
	}
}

function normalizeActivity(raw) {
	if (!raw || typeof raw !== 'object') return null
	const items = Array.isArray(raw.items) ? raw.items : []
	return {
		items: items.slice(-MAX_ACTIVITY_ITEMS),
		truncated: Boolean(raw.truncated || items.length > MAX_ACTIVITY_ITEMS),
		viewerCanComment: raw.viewerCanComment === true,
	}
}

export async function handleCodeReviewRpc({ ctx, deps, peer, method, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
	if (!CODE_REVIEW_METHODS.includes(method)) {
		throw codeReviewError('narwal/bad-request', `未知代码审查方法：${String(method)}`, { method })
	}
	if (!peer) {
		return { kind: 'unavailable', reason: 'not-supported' }
	}
	try {
		switch (method) {
			case 'codeReviewStatus': {
				const frames = await readStreamFrames(deps, peer, 'providerHosts', {}, { maxFrames: 1, timeoutMs })
				const providers = Array.isArray(frames[0]?.providers) ? frames[0].providers : []
				let reviewRequested = null
				try {
					const countFrames = await readStreamFrames(deps, peer, 'reviewCount', {}, { maxFrames: 1, timeoutMs: Math.min(timeoutMs, 8000) })
					if (typeof countFrames[0]?.reviewRequested === 'number') reviewRequested = countFrames[0].reviewRequested
				} catch { /* optional */ }
				return { kind: 'ready', providers, reviewRequested }
			}
			case 'listCodeReviews': {
				const query = normalizeQuery(args)
				const frames = await readStreamFrames(
					deps,
					peer,
					'reviewLists',
					{ query },
					{
						maxFrames: MAX_LIST_FRAMES,
						timeoutMs,
						stopWhen: frame => frame?.reading === false,
					},
				)
				const latest = frames.at(-1)
				if (!latest) return normalizeReviewFrame({ hosts: [], reading: false })
				return normalizeReviewFrame(latest)
			}
			case 'refreshCodeReviews': {
				await invokeForge(deps, peer, 'reviewRefresh', {}, timeoutMs)
				return { kind: 'ok' }
			}
			case 'getCodeReviewDetail': {
				const url = requireForgeUrl(args?.url)
				const changeRequest = await ensureChangeRequestSnapshot(deps, peer, url, timeoutMs)
				const headSha = typeof changeRequest?.snapshot?.headSha === 'string' ? changeRequest.snapshot.headSha : null
				const [descriptionResult, activityResult, checksResult] = await Promise.allSettled([
					invokeForge(deps, peer, 'reviewDescription', { url }, timeoutMs),
					invokeForge(deps, peer, 'reviewActivity', { url }, timeoutMs),
					headSha ? invokeForge(deps, peer, 'reviewChecks', { url, headSha }, timeoutMs) : Promise.resolve(null),
				])
				return {
					kind: 'detail',
					url,
					ref: changeRequest?.ref ?? null,
					forge: changeRequest?.forge ?? null,
					update: changeRequest?.update ?? null,
					snapshot: changeRequest?.snapshot ?? null,
					reviewRevision: typeof changeRequest?.reviewRevision === 'number' ? changeRequest.reviewRevision : 0,
					description: descriptionResult.status === 'fulfilled' ? descriptionResult.value ?? null : null,
					descriptionError: descriptionResult.status === 'rejected' ? normalizeForgeError(descriptionResult.reason).code : null,
					activity: activityResult.status === 'fulfilled' ? normalizeActivity(activityResult.value) : null,
					activityError: activityResult.status === 'rejected' ? normalizeForgeError(activityResult.reason).code : null,
					checks: checksResult.status === 'fulfilled' ? checksResult.value ?? null : null,
					checksError: checksResult.status === 'rejected' ? normalizeForgeError(checksResult.reason).code : null,
				}
			}
			case 'getCodeReviewDiff': {
				const url = requireForgeUrl(args?.url)
				await ensureChangeRequestSnapshot(deps, peer, url, timeoutMs)
				const diff = await invokeForge(deps, peer, 'reviewDiff', { url, commits: null }, timeoutMs)
				return capDiffFiles(diff)
			}
			case 'stageCodeReviewSession': {
				const sessionId = requireSessionId(args?.sessionId)
				const url = args?.url === null ? null : requireForgeUrl(args?.url)
				await invokeForge(deps, peer, 'reviewStage', { sessionId, url }, timeoutMs)
				return { kind: 'ok', sessionId, url }
			}
			case 'trackCodeReview': {
				const session = requireSessionId(args?.session ?? args?.sessionId)
				const url = requireForgeUrl(args?.url)
				await invokeForge(deps, peer, 'track', { sessionId: session, url }, timeoutMs)
				return { kind: 'ok', sessionId: session, url }
			}
			case 'postCodeReviewComment': {
				const url = requireForgeUrl(args?.url)
				const body = typeof args?.body === 'string' ? args.body.trim() : ''
				if (!body || body.length > MAX_COMMENT_LENGTH) {
					throw codeReviewError('narwal/bad-request', '评论内容不能为空且不可超过长度限制。', { field: 'body' })
				}
				const result = await invokeForge(deps, peer, 'reviewComment', { url, body }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			case 'submitCodeReview': {
				const url = requireForgeUrl(args?.url)
				const sessionId = optionalSessionId(args?.sessionId)
				const request = normalizeSubmitReviewRequest(args?.request)
				const result = sessionId
					? await invokeForge(deps, peer, 'submitReview', { sessionId, url, request }, timeoutMs)
					: await invokeForge(deps, peer, 'reviewSubmit', { url, request }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			case 'mergeCodeReview': {
				const url = requireForgeUrl(args?.url)
				const sessionId = optionalSessionId(args?.sessionId)
				const mergeMethod = requireMergeMethod(args?.method)
				const headSha = requireNonEmptyString(args?.headSha, 'headSha', 128)
				const result = sessionId
					? await invokeForge(deps, peer, 'merge', { sessionId, url, method: mergeMethod, headSha }, timeoutMs)
					: await invokeForge(deps, peer, 'reviewMerge', { url, method: mergeMethod, headSha }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			case 'markCodeReviewReady': {
				const url = requireForgeUrl(args?.url)
				const sessionId = optionalSessionId(args?.sessionId)
				const result = sessionId
					? await invokeForge(deps, peer, 'markReady', { sessionId, url }, timeoutMs)
					: await invokeForge(deps, peer, 'reviewMarkReady', { url }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			case 'rerunCodeReviewChecks': {
				const url = requireForgeUrl(args?.url)
				const sessionId = optionalSessionId(args?.sessionId)
				const headSha = requireNonEmptyString(args?.headSha, 'headSha', 128)
				const request = { headSha }
				const result = sessionId
					? await invokeForge(deps, peer, 'rerunChecks', { sessionId, url, request }, timeoutMs)
					: await invokeForge(deps, peer, 'reviewRerunChecks', { url, request }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			case 'setCodeReviewAutoMerge': {
				const url = requireForgeUrl(args?.url)
				const sessionId = optionalSessionId(args?.sessionId)
				const request = normalizeAutoMergeRequest(args?.request)
				const result = sessionId
					? await invokeForge(deps, peer, 'setAutoMerge', { sessionId, url, request }, timeoutMs)
					: await invokeForge(deps, peer, 'reviewSetAutoMerge', { url, request }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			case 'getLocalDiff': {
				const sessionId = requireSessionId(args?.sessionId)
				const scope = normalizeLocalDiffScope(args?.scope)
				const diff = await invokeForge(deps, peer, 'localDiff', { sessionId, scope }, timeoutMs)
				return capDiffFiles(diff)
			}
			case 'getWorktreeBases': {
				const sessionId = requireSessionId(args?.sessionId)
				if (args?.query !== undefined && args?.query !== null && (typeof args.query !== 'string' || args.query.length > 256)) {
					throw codeReviewError('narwal/bad-request', '无效的分支搜索关键字。', { field: 'query' })
				}
				const query = typeof args?.query === 'string' ? args.query : ''
				const result = await invokeWorktree(deps, peer, 'worktreeBases', { sessionId, query }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			case 'requestWorktree': {
				const sessionId = requireSessionId(args?.sessionId)
				const from = args?.from === null || args?.from === undefined
					? null
					: requireNonEmptyString(args.from, 'from', 256)
				const name = args?.name === null || args?.name === undefined
					? null
					: requireNonEmptyString(args.name, 'name', 256)
				const result = await invokeWorktree(deps, peer, 'requestWorktree', { sessionId, from, name }, timeoutMs)
				return { kind: 'ok', result: result ?? null }
			}
			default:
				throw codeReviewError('narwal/bad-request', `未知代码审查方法：${String(method)}`)
		}
	} catch (error) {
		if (error?.code === 'narwal/bad-request' || error?.code === 'narwal/timeout') throw error
		if (isUnavailableError(error)) {
			return { kind: 'unavailable', reason: 'not-enabled' }
		}
		throw normalizeForgeError(error)
	}
}
