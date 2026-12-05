// 中继访问材料（access-v1.json）与发布水位（access-watermark-v1.json），设计见
// /tmp/9-relay-decouple-design-v2.md §3.1：durable 候选 → durable 水位 → rename →
// fsync 目录，摘要吻合才算发布；重启只前滚精确匹配的候选，不降号、不猜数据。纯加法。
import { randomBytes } from 'node:crypto'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
	anchorProfile, assertPrivateDirectory, readPrivateFile, readdirNames, sha256Hex, syncDirectory,
	withStateLock, writeFileDurableSync,
} from './relay-pairing-store.js'

export const ACCESS_FORMAT = 1
export const ACCESS_FILE = 'access-v1.json'
export const WATERMARK_FILE = 'access-watermark-v1.json'
export const ACCESS_DIR = 'relay-v2'
const PAIR_ID = /^[0-9a-f]{32}$/
const KEY = /^[0-9a-f]{64}$/
const AUTHORITY_ID = /^[0-9a-f]{32}$/
const SERVER_ID = /^[A-Za-z0-9._~-]{1,128}$/
const MAX_ORIGIN = 512
const RECEIPTS_LIMIT = 16

export const ACCESS_STATES = Object.freeze([
	'unconfigured', 'provisioning', 'ready', 'legacy-retained', 'legacy-ready',
	'paused', 'quota_exhausted', 'expired', 'revoked', 'unavailable',
])
const STATE_SET = new Set(ACCESS_STATES)
const MIGRATION_PHASES = new Set(['prepared', 'committed'])
const DECISION_PHASES = new Set(['preparing', 'awaiting_phone', 'committed'])
const DECISION_KINDS = new Set(['keep_legacy', 'keep_current', 'use_account', 'migrate_to_account'])
const ROUTE_KINDS = new Set(['route-create', 'route-state'])
const ROUTE_STATE_SET = new Set(['active', 'paused', 'revoked'])

// pendingOps 只接受这几种操作；候选按 kind 白名单收，邀请码永不落盘。
export const OPERATION_KINDS = Object.freeze([
	'redeem', 'recover', 'rotate-desktop', 'rotate-account', 'route-create', 'route-state',
])
export const OPERATION_CANDIDATES = Object.freeze({
	redeem: ['accountToken', 'desktopToken'],
	recover: ['accountToken', 'desktopToken'],
	'rotate-desktop': ['desktopToken'],
	'rotate-account': ['accountToken'],
	'route-create': ['phoneToken', 'resume'],
	'route-state': [],
})

export class RelayAccessError extends Error {
	constructor(code, message, detail = {}) {
		super(message)
		this.name = 'RelayAccessError'
		this.code = code
		Object.assign(this, detail)
	}
}

const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const broken = (code, message) => new RelayAccessError(code, message)
const fail = message => { throw broken('ACCESS_INVALID', message) }

/* ------------------------------ 字段校验 ------------------------------ */

const matches = pattern => value => typeof value === 'string' && pattern.test(value)
const isToken = matches(KEY)
const isPairId = matches(PAIR_ID)
const isAuthority = matches(AUTHORITY_ID)
const isServerId = matches(SERVER_ID)
const isBool = value => typeof value === 'boolean'
const isText = value => typeof value === 'string'
const isPlain = value => plain(value)
const isList = value => Array.isArray(value)
const isCount = value => Number.isSafeInteger(value) && value >= 0
const isPositive = value => Number.isSafeInteger(value) && value >= 1
const nullable = rule => value => value === null || rule(value)
const oneOf = (choices, where) => value => choices.includes(value) || fail(`${where} is not allowed`)
const isState = oneOf(ACCESS_STATES, 'state')
const isOrigin = value => (canonicalOrigin(value) === value ? true : fail('origin must be canonical'))

/** 键名带 `?` 表示可选；未列出的字段一律视为损坏，避免凭据混入或被静默改写。 */
function shape(value, spec, where) {
	if (!plain(value)) fail(`${where} must be an object`)
	const allowed = new Set(Object.keys(spec).map(key => key.replace(/\?$/, '')))
	for (const key of Object.keys(value)) if (!allowed.has(key)) fail(`${where} has an unknown field`)
	for (const [raw, rule] of Object.entries(spec)) {
		const key = raw.replace(/\?$/, '')
		if (value[key] === undefined) { if (!raw.endsWith('?')) fail(`${where}.${key} is required`) } else if (!rule(value[key])) fail(`${where}.${key} is invalid`)
	}
	return value
}

/** 只接受完整根 origin；明文仅回环，canonical 统一为 https（回环保留 http）。 */
export function canonicalOrigin(value) {
	const bad = message => new RelayAccessError('ACCESS_ORIGIN_INVALID', message)
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ORIGIN) {
		throw bad('relay origin must be a non-empty string')
	}
	let url
	try { url = new URL(value) } catch { throw bad('relay origin is not a URL') }
	const secure = url.protocol === 'https:' || url.protocol === 'wss:'
	const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
	if (!secure && !(loopback && (url.protocol === 'http:' || url.protocol === 'ws:'))) throw bad('relay origin must be HTTPS')
	if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw bad('relay origin must be a bare origin')
	return `${secure ? 'https' : 'http'}://${url.host}`
}

const phoneRule = v => shape(v, { origin: isOrigin, token: isToken, resume: isToken, expiresAt: isPositive }, 'pendingPhone')
const legacyRule = v => shape(v, { origin: isOrigin, hostToken: isToken, hostResume: isToken, expiresAt: isPositive, 'pendingPhone?': phoneRule }, 'legacy')
const routeRule = v => shape(v, { origin: isOrigin, routeId: isPairId, routeEpoch: isPositive, phoneToken: isToken,
	'resume?': isToken, phase: isState, 'remoteState?': isState }, 'route')
const selectedRule = v => {
	shape(v, { kind: oneOf(['legacy', 'access'], 'selectedRoute.kind'), origin: isOrigin, 'routeId?': isPairId }, 'selectedRoute')
	if (v.kind === 'access' && v.routeId === undefined) fail('access selectedRoute requires a routeId')
	return true
}
const decisionRule = v => shape(v, { kind: oneOf([...DECISION_KINDS], 'routeDecision.kind'), 'sourceRef?': isText,
	'targetOrigin?': isOrigin, 'targetOwnerId?': isServerId, 'migrationId?': isPairId, 'phase?': oneOf([...DECISION_PHASES], 'routeDecision.phase') }, 'routeDecision')
const accountRule = v => shape(v, { ownerId: isServerId, relayDesktopId: isServerId, accountToken: isToken, desktopToken: isToken,
	accountEpoch: isPositive, desktopEpoch: isPositive, verificationState: oneOf(['unverified', 'verified'], 'verificationState') }, 'account')
const deviceRule = v => shape(v, { 'phoneKey?': isToken, allowRelay: isBool, 'authorityId?': isAuthority, revision: isPositive,
	'authorityState?': isState, 'selectedRoute?': selectedRule, 'routeDecision?': decisionRule,
	'legacy?': legacyRule, 'route?': routeRule }, 'device')
const receiptRule = v => shape(v, { operationId: isPairId, requestHash: isToken, committedAt: isCount,
	account: nullable(r => shape(r, { origin: isOrigin, ownerId: isServerId, relayDesktopId: isServerId }, 'receipt.account')),
	route: nullable(r => shape(r, { device: isPairId, origin: isOrigin, routeId: isPairId }, 'receipt.route')) }, 'receipt')

const subjectRule = v => shape(v, { 'pairId?': isPairId, 'phoneKey?': isToken, 'ownerId?': isServerId }, 'pendingOp.subject')
function operationRule(v) {
	shape(v, { operationId: isPairId, kind: oneOf([...OPERATION_KINDS], 'pendingOp.kind'), opOrigin: isOrigin,
		subject: subjectRule, expectedEpoch: isCount, requestHash: isToken, phase: oneOf(['prepared'], 'pendingOp.phase'),
		expectedRevision: isCount, 'routeId?': isPairId, 'state?': oneOf([...ROUTE_STATE_SET], 'pendingOp.state'),
		'routeDecision?': decisionRule, candidates: plain => plain }, 'pendingOp')
	if (Object.keys(v.subject).length === 0) fail('pendingOp.subject must name a pairId/phoneKey/ownerId')
	if (v.state !== undefined && v.kind !== 'route-state') fail('pendingOp.state is only for route-state')
	if (ROUTE_KINDS.has(v.kind) && v.subject.pairId === undefined) fail('route operations must bind a pairId')
	shape(v.candidates, Object.fromEntries(OPERATION_CANDIDATES[v.kind].map(name => [name, isToken])), 'pendingOp.candidates')
	return true
}

const migrationRule = v => shape(v, { sourceFormat: oneOf([2], 'migration.sourceFormat'), sourceSha256: isToken,
	transactionId: isAuthority, phase: oneOf([...MIGRATION_PHASES], 'migration.phase') }, 'migration')

/** 校验整个状态；任何白名单外字段都视为损坏。 */
export function validateAccessState(state) {
	shape(state, { format: oneOf([ACCESS_FORMAT], 'access.format'), migration: nullable(migrationRule),
		policy: r => shape(r, { enabled: isBool, defaultAllowRelay: isBool, targetOrigin: nullable(isOrigin) }, 'policy'),
		accounts: isPlain, devices: isPlain, pendingOps: isList, receipts: isList }, 'access')
	for (const [key, value] of Object.entries(state.accounts)) {
		isOrigin(key)
		accountRule(value)
	}
	for (const [key, value] of Object.entries(state.devices)) {
		isPairId(key)
		deviceRule(value)
	}
	for (const [list, where, validate] of [[state.pendingOps, 'pendingOps', operationRule], [state.receipts, 'receipts', receiptRule]]) {
		const seen = new Set()
		for (const item of list) {
			validate(item)
			if (seen.has(item.operationId)) fail(`${where} duplicates an operationId`)
			seen.add(item.operationId)
		}
	}
	return state
}

export function validateWatermark(watermark) {
	shape(watermark, { format: oneOf([1], 'watermark.format'), commitSeq: isCount, transactionId: nullable(isAuthority),
		accessSha256: nullable(isToken), bindings: isPlain }, 'watermark')
	for (const [pairId, entry] of Object.entries(watermark.bindings)) {
		isPairId(pairId)
		shape(entry, { phoneKey: nullable(isToken), authorityId: isAuthority, maxRevision: isPositive }, 'watermark.bindings entry')
	}
	return watermark
}

export const newAuthorityId = () => randomBytes(16).toString('hex')

/** 空状态：全新安装、未发生任何迁移，策略默认关闭中继。 */
export function emptyAccessState() {
	return { format: ACCESS_FORMAT, migration: null, policy: { enabled: false, defaultAllowRelay: false, targetOrigin: null },
		accounts: {}, devices: {}, pendingOps: [], receipts: [] }
}

/** 未发布过的水位：commitSeq=0、无事务、无摘要。 */
export function emptyWatermark() {
	return { format: 1, commitSeq: 0, transactionId: null, accessSha256: null, bindings: {} }
}

/** 影响候选或偏好的内容投影；只有它变化才递增持久 revision。 */
export function deviceProjection(device) {
	return JSON.stringify([device.phoneKey ?? null, device.allowRelay, device.legacy ?? null, device.route ?? null,
		device.selectedRoute ?? null, device.routeDecision ?? null, device.authorityState ?? null])
}

function assertExpected(base, expected) {
	for (const [pairId, revision] of Object.entries(expected?.devices ?? {})) {
		if (base.devices[pairId]?.revision === revision) continue
		throw new RelayAccessError('ACCESS_REVISION_CONFLICT', `stale revision for ${pairId}`, { pairId, expected: revision })
	}
	if (expected?.migrationPhase !== undefined && base.migration?.phase !== expected.migrationPhase) {
		throw new RelayAccessError('ACCESS_REVISION_CONFLICT', 'stale migration phase')
	}
}

/** 补齐 authorityId 并递增 revision：新设备从 1 开始；内容变化 +1；不得回退或换 authorityId。 */
export function applyRevisionBumps(base, next) {
	for (const [pairId, device] of Object.entries(next.devices)) {
		const previous = base.devices[pairId]
		if (!previous) {
			if (!isAuthority(device.authorityId ?? '')) device.authorityId = newAuthorityId()
			if (!isPositive(device.revision)) device.revision = 1
			continue
		}
		if (!isAuthority(device.authorityId ?? '')) device.authorityId = previous.authorityId
		if (device.authorityId !== previous.authorityId) {
			throw new RelayAccessError('ACCESS_AUTHORITY_CONFLICT', `authorityId for ${pairId} may not be replaced`, { pairId })
		}
		if (device.revision < previous.revision) throw new RelayAccessError('ACCESS_REVISION_CONFLICT', `revision for ${pairId} went backwards`, { pairId })
		if (device.revision === previous.revision && deviceProjection(previous) !== deviceProjection(device)) device.revision += 1
	}
}

function stable(value) {
	if (Array.isArray(value)) return `[${value.map(item => stable(item)).join(',')}]`
	if (plain(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
	return JSON.stringify(value)
}

const bindingsFrom = state => Object.fromEntries(Object.entries(state.devices).map(([pairId, d]) =>
	[pairId, { phoneKey: d.phoneKey ?? null, authorityId: d.authorityId, maxRevision: d.revision }]))

function operationFrom(input) {
	const content = { kind: input?.kind, opOrigin: input?.opOrigin, subject: { ...(input?.subject ?? {}) },
		expectedEpoch: input?.expectedEpoch, routeId: input?.routeId, state: input?.state,
		routeDecision: input?.routeDecision, candidates: input?.candidates ?? {} }
	for (const key of Object.keys(content)) if (content[key] === undefined) delete content[key]
	return { operationId: input?.operationId ?? randomBytes(16).toString('hex'), ...content,
		requestHash: input?.requestHash ?? sha256Hex(Buffer.from(stable(content), 'utf8')),
		phase: 'prepared', expectedRevision: input?.expectedRevision ?? 0 }
}

export class RelayAccessStore {
	constructor(profileDir, options = {}) {
		this.profile = anchorProfile(profileDir)
		this.dir = join(this.profile, ACCESS_DIR)
		this.file = join(this.dir, ACCESS_FILE)
		this.watermarkFile = join(this.dir, WATERMARK_FILE)
		this.lockPath = join(this.dir, 'state.lock')
		this.hooks = options.hooks ?? {}
		this.waitMs = options.waitMs ?? 2_000
	}

	#read(file) {
		try { return readPrivateFile(file) } catch (error) {
			if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
			throw new RelayAccessError('ACCESS_UNSAFE', `access state file is not safe: ${error.message}`, { cause: error })
		}
	}

	#parse(raw, watermark = false) {
		let state
		try { state = JSON.parse(raw.toString('utf8')) } catch {
			throw new RelayAccessError(watermark ? 'ACCESS_RESET_REQUIRED' : 'ACCESS_INVALID', 'access state is not valid JSON')
		}
		return watermark ? validateWatermark(state) : validateAccessState(state)
	}

	/** 读取并校验 access；不存在返回 null，损坏/越权抛错（调用方不得静默覆盖）。 */
	load() {
		const raw = this.#read(this.file)
		return raw === null ? null : this.#parse(raw)
	}

	loadWatermark() {
		const raw = this.#read(this.watermarkFile)
		return raw === null ? emptyWatermark() : this.#parse(raw, true)
	}

	#candidatePath(transactionId) {
		return transactionId ? join(this.dir, `${ACCESS_FILE}.${transactionId}.candidate`) : null
	}
	/** access 必须与水位属于同一次发布；匹配的暂存候选会被前滚落盘（adopt=false 仅校验）。 */
	#verify(watermark, { adopt = true } = {}) {
		const reset = (message, missing = false) => new RelayAccessError('ACCESS_RESET_REQUIRED', message, { missing })
		const hasDigest = watermark.accessSha256 !== null && watermark.transactionId !== null
		let bytes = this.#read(this.file)
		if (bytes === null && !hasDigest) return null
		if (bytes === null || sha256Hex(bytes) !== watermark.accessSha256) {
			const candidate = this.#candidatePath(watermark.transactionId)
			if (!hasDigest || candidate === null || !existsSync(candidate)) {
				// 先解析现状：损坏的 JSON 报 ACCESS_INVALID，否则才是水位不匹配。
				if (bytes !== null) this.#parse(bytes)
				throw reset('access state does not match its watermark', bytes === null)
			}
			bytes = readPrivateFile(candidate)
			if (sha256Hex(bytes) !== watermark.accessSha256) throw reset('staged candidate does not match its watermark')
			if (adopt) {
				renameSync(candidate, this.file)
				syncDirectory(this.dir)
			}
		}
		const state = this.#parse(bytes)
		for (const [pairId, device] of Object.entries(state.devices)) {
			const entry = watermark.bindings[pairId]
			if (!entry || entry.authorityId !== device.authorityId || entry.phoneKey !== (device.phoneKey ?? null)) {
				throw reset(`access binding for ${pairId} does not match its watermark`)
			}
			if (device.revision > entry.maxRevision) throw reset(`revision for ${pairId} is ahead of its watermark`)
		}
		return state
	}

	/** 水位校验并前滚后的视图：null 表示从未发布；摘要/事务不匹配抛 ACCESS_RESET_REQUIRED。 */
	verify() {
		return this.#verify(this.loadWatermark())
	}

	/** 只在已持有共享 state.lock 时调用（迁移流程用）；否则请走 update()。 */
	writeLocked(state) {
		return this.#publishLocked(state)
	}

	/** 发布事务：durable 候选 → durable 水位 → rename → fsync 目录；陈旧写入直接拒绝。 */
	#publishLocked(state, { reset = false } = {}) {
		const previous = this.loadWatermark()
		const next = structuredClone(state)
		for (const [pairId, device] of Object.entries(next.devices)) {
			if (!isAuthority(device.authorityId ?? '')) {
				device.authorityId = (reset ? undefined : previous.bindings[pairId]?.authorityId) ?? newAuthorityId()
			}
		}
		validateAccessState(next)
		if (!reset) {
			this.#verify(previous)
			for (const [pairId, device] of Object.entries(next.devices)) {
				const entry = previous.bindings[pairId]
				if (!entry) continue
				if (entry.authorityId !== device.authorityId) {
					throw new RelayAccessError('ACCESS_AUTHORITY_CONFLICT', `authorityId for ${pairId} may not change without reset`, { pairId })
				}
				if (device.revision < entry.maxRevision) {
					throw new RelayAccessError('ACCESS_REVISION_REGRESSION', `revision for ${pairId} is below the watermark`, { pairId })
				}
			}
		}
		assertPrivateDirectory(this.dir)
		for (const name of readdirNames(this.dir)) {
			if (/^access-v1\.json\.[0-9a-f]{32}\.candidate$/.test(name)) rmSync(join(this.dir, name), { force: true })
		}
		const payload = JSON.stringify(next)
		const transactionId = randomBytes(16).toString('hex')
		const candidate = this.#candidatePath(transactionId)
		writeFileDurableSync(candidate, payload, { mode: 0o600, hooks: this.hooks })
		const watermark = validateWatermark({
			format: 1, commitSeq: previous.commitSeq + 1, transactionId,
			accessSha256: sha256Hex(Buffer.from(payload, 'utf8')), bindings: bindingsFrom(next),
		})
		writeFileDurableSync(this.watermarkFile, JSON.stringify(watermark), { mode: 0o600, hooks: this.hooks })
		this.hooks.publishAfterWatermark?.(this.file, 'publishAfterWatermark')
		renameSync(candidate, this.file)
		this.hooks.publishAfterRename?.(this.file, 'publishAfterRename')
		syncDirectory(this.dir)
		this.hooks.publishAfterDirSync?.(this.file, 'publishAfterDirSync')
		return next
	}

	async #locked(operation) {
		assertPrivateDirectory(this.dir)
		return withStateLock(this.lockPath, operation, { waitMs: this.waitMs })
	}

	/** 串行读改写：`mutate` 返回 `{state, expected}`；基线已过水位校验与前滚，revision 不符即冲突。 */
	async update(readCurrent, mutate) {
		if (typeof readCurrent !== 'function' || typeof mutate !== 'function') {
			throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'update requires readCurrent and mutate functions')
		}
		return this.#locked(async () => {
			// 锁内以「水位校验并已前滚」的状态为准，避免崩溃窗口里读到旧文件后按旧基线写回。
			const base = validateAccessState(this.#verify(this.loadWatermark()) ?? (await readCurrent()) ?? emptyAccessState())
			const result = await mutate(structuredClone(base))
			const next = validateAccessState(result?.state ?? result)
			assertExpected(base, result?.expected)
			applyRevisionBumps(base, next)
			return this.#publishLocked(next)
		})
	}

	/** 出网前持久化操作 intent（主体/预期代际/请求哈希/候选）；未知 origin 与邀请码一律拒绝。 */
	async prepareOperation(operation) {
		const buried = operationFrom(operation)
		return this.update(() => this.load(), current => {
			if (!knownOrigin(current, buried.opOrigin)) {
				throw new RelayAccessError('ACCESS_ORIGIN_UNKNOWN', 'pending operation targets an unknown origin')
			}
			const existing = current.pendingOps.find(item => item.operationId === buried.operationId)
			if (existing) {
				if (existing.requestHash !== buried.requestHash) throw broken('ACCESS_OPERATION_CONFLICT', 'operationId reused with different content')
				return current
			}
			const prepared = { ...buried, expectedRevision: operation?.expectedRevision ?? current.devices[buried.subject.pairId]?.revision ?? 0 }
			operationRule(prepared)
			return { state: { ...current, pendingOps: [...current.pendingOps, prepared] } }
		})
	}

	/** 服务确认后绑定：核对主体/代际/请求哈希/决定，按 prepare 时 revision 做 CAS 并写幂等回执。 */
	async commitOperation(operationId, binding = {}) {
		return this.update(() => this.load(), current => {
			const operation = current.pendingOps.find(item => item.operationId === operationId)
			if (!operation) {
				const receipt = current.receipts.find(item => item.operationId === operationId)
				if (!receipt) throw new RelayAccessError('ACCESS_OPERATION_UNKNOWN', 'pending operation not found', { operationId })
				if (binding.requestHash !== undefined && binding.requestHash !== receipt.requestHash) {
					throw broken('ACCESS_OPERATION_CONFLICT', 'replay carries a different request hash')
				}
				return current
			}
			if (binding.requestHash !== undefined && binding.requestHash !== operation.requestHash) {
				throw broken('ACCESS_OPERATION_CONFLICT', 'request hash does not match the prepared operation')
			}
			if (binding.decision !== undefined && stable(binding.decision) !== stable(operation.routeDecision ?? null)) {
				throw broken('ACCESS_OPERATION_CONFLICT', 'route decision does not match the prepared operation')
			}
			const next = structuredClone(current)
			const receipt = { operationId, requestHash: operation.requestHash, committedAt: Date.now(), account: null, route: null }
			if (binding.account) bindAccount(next, operation, binding.account, receipt)
			if (binding.route) bindRoute(next, operation, binding, receipt)
			next.pendingOps = next.pendingOps.filter(item => item.operationId !== operationId)
			next.receipts = [receipt, ...next.receipts].slice(0, RECEIPTS_LIMIT)
			const expected = operation.expectedRevision > 0 ? { devices: { [operation.subject.pairId]: operation.expectedRevision } } : undefined
			return { state: next, expected }
		})
	}

	/** 显式恢复入口（唯一可整体替换状态与水位的位置）；须由 Host 明确调用，绝不从备份复权。 */
	async resetAccess(state, { reason } = {}) {
		if (typeof reason !== 'string' || reason.trim().length === 0) {
			throw new RelayAccessError('ACCESS_ARGUMENT_INVALID', 'resetAccess requires a reason')
		}
		return this.#locked(async () => this.#publishLocked(validateAccessState(state), { reset: true }))
	}
}

function knownOrigin(state, origin) {
	return state.policy.targetOrigin === origin || Object.hasOwn(state.accounts, origin)
}

/** 账户绑定：核对 origin/owner 主体与预期代际，旧 epoch 已变即拒绝（晚到操作不得覆盖新授权）。 */
function bindAccount(state, operation, account, receipt) {
	if (canonicalOrigin(account.origin) !== operation.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'account origin does not match the operation')
	if (operation.subject.ownerId !== undefined && operation.subject.ownerId !== account.ownerId) {
		throw broken('ACCESS_SUBJECT_MISMATCH', 'account owner does not match the operation subject')
	}
	const previous = state.accounts[operation.opOrigin]
	if (previous && previous.accountEpoch !== operation.expectedEpoch) {
		throw broken('ACCESS_EPOCH_CONFLICT', 'account epoch changed since preparation')
	}
	state.accounts[operation.opOrigin] = {
		ownerId: account.ownerId, relayDesktopId: account.relayDesktopId,
		accountToken: account.accountToken ?? operation.candidates.accountToken,
		desktopToken: account.desktopToken ?? operation.candidates.desktopToken,
		accountEpoch: account.accountEpoch, desktopEpoch: account.desktopEpoch,
		verificationState: account.verificationState ?? 'verified',
	}
	receipt.account = { origin: operation.opOrigin, ownerId: account.ownerId, relayDesktopId: account.relayDesktopId }
}

/** 路由绑定：核对 pairId/phoneKey 主体与 operation 的 routeId，只允许绑回原 origin。 */
function bindRoute(state, operation, binding, receipt) {
	const route = binding.route
	const device = state.devices[binding.device]
	if (!device) throw new RelayAccessError('ACCESS_DEVICE_UNKNOWN', 'route binding requires a known device')
	if (operation.subject.pairId !== undefined && operation.subject.pairId !== binding.device) {
		throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'route device does not match the operation subject')
	}
	if (operation.subject.phoneKey !== undefined && operation.subject.phoneKey !== device.phoneKey) {
		throw new RelayAccessError('ACCESS_SUBJECT_MISMATCH', 'phoneKey does not match the operation subject')
	}
	if (canonicalOrigin(route.origin) !== operation.opOrigin) throw broken('ACCESS_ORIGIN_MISMATCH', 'route origin does not match the operation')
	if (operation.routeId !== undefined && operation.routeId !== route.routeId) {
		throw broken('ACCESS_OPERATION_CONFLICT', 'route binding id does not match the operation')
	}
	const resume = route.resume ?? operation.candidates.resume
	state.devices[binding.device] = {
		...device,
		route: {
			origin: route.origin, routeId: route.routeId, routeEpoch: route.routeEpoch,
			phoneToken: route.phoneToken ?? operation.candidates.phoneToken,
			...(resume ? { resume } : {}), phase: route.phase ?? 'ready',
		},
		...(operation.routeDecision ? { routeDecision: operation.routeDecision } : {}),
		...(route.selected !== undefined ? { selectedRoute: route.selected } : {}),
	}
	receipt.route = { device: binding.device, origin: operation.opOrigin, routeId: route.routeId }
}
