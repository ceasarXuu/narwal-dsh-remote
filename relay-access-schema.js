// access-v1 的形状/白名单校验、origin 规范化与操作哈希（从 relay-access-store.js 拆出）。
//
// 全部是纯函数：不碰文件系统、不持锁，方便被 store、迁移与测试共用。
import { randomBytes } from 'node:crypto'

import { sha256Hex } from './relay-pairing-store.js'

export const ACCESS_FORMAT = 1
export const ACCESS_FILE = 'access-v1.json'
export const WATERMARK_FILE = 'access-watermark-v1.json'
export const ACCESS_DIR = 'relay-v2'
const PAIR_ID = /^[0-9a-f]{32}$/
const KEY = /^[0-9a-f]{64}$/
const AUTHORITY_ID = /^[0-9a-f]{32}$/
export const CANDIDATE = new RegExp(`^${ACCESS_FILE.replace(/\./g, '\\.')}\\.[0-9a-f]{32}\\.candidate$`)
const SERVER_ID = /^[A-Za-z0-9._~-]{1,128}$/
const MAX_ORIGIN = 512
export const RECEIPTS_LIMIT = 16

export const ACCESS_STATES = Object.freeze(['unconfigured', 'provisioning', 'ready', 'legacy-retained', 'legacy-ready',
	'paused', 'quota_exhausted', 'expired', 'revoked', 'unavailable'])
const MIGRATION_PHASES = new Set(['prepared', 'committed'])
export const DECISION_PHASES = new Set(['preparing', 'awaiting_phone', 'committed'])
export const DECISION_KINDS = new Set(['keep_legacy', 'keep_current', 'use_account', 'migrate_to_account'])
export const ROUTE_KINDS = new Set(['route-create', 'route-state']), ROTATE_KINDS = new Set(['rotate-desktop', 'rotate-account'])
export const ROUTE_STATE_SET = new Set(['active', 'paused', 'revoked'])
// pendingOps 只接受这几种操作；候选按 kind 白名单收，邀请码永不落盘。
export const OPERATION_KINDS = Object.freeze(['redeem', 'recover', 'rotate-desktop', 'rotate-account', 'route-create', 'route-state'])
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
export const broken = (code, message) => new RelayAccessError(code, message), fail = message => { throw broken('ACCESS_INVALID', message) }

/** 首次提交与回执重放都要证明「同 ID 同参」：缺哈希/决定即没证明，异值即另一次操作。 */
export function assertSameAs(recorded, { requestHash, decision }, where) {
	if (requestHash === undefined) throw broken('ACCESS_ARGUMENT_INVALID', `${where} requires the request hash`)
	if (requestHash !== recorded.requestHash) throw broken('ACCESS_OPERATION_CONFLICT', `${where} hash does not match the prepared operation`)
	if (recorded.routeDecision == null && decision === undefined) return
	if (decision === undefined) throw broken('ACCESS_ARGUMENT_INVALID', `${where} requires the prepared route decision`)
	if (recorded.routeDecision == null || stable(decision) !== stable(recorded.routeDecision)) throw broken('ACCESS_OPERATION_CONFLICT', `${where} decision does not match the prepared operation`)
}
/** 授权变更还要逐项复述 prepare 记下的三代际：记录缺项或请求缺项都不得跳过 CAS。 */
export function assertSameEpochs(operation, binding) {
	for (const field of ['expectedAccountEpoch', 'expectedDesktopEpoch', 'expectedRouteEpoch']) {
		if (!Number.isSafeInteger(operation[field])) throw broken('ACCESS_ARGUMENT_INVALID', `prepared operation is missing ${field}`)
		if (binding[field] === undefined) throw broken('ACCESS_ARGUMENT_INVALID', `commitOperation requires ${field}`)
		if (binding[field] !== operation[field]) throw broken('ACCESS_REVISION_CONFLICT', `${field} does not match the prepared operation`)
	}
}
const matches = pattern => value => typeof value === 'string' && pattern.test(value)
export const isToken = matches(KEY), isPairId = matches(PAIR_ID), isAuthority = matches(AUTHORITY_ID), isServerId = matches(SERVER_ID)
const isBool = value => typeof value === 'boolean', isText = value => typeof value === 'string', isPlain = plain, isList = Array.isArray
const isCount = value => Number.isSafeInteger(value) && value >= 0, isPositive = value => Number.isSafeInteger(value) && value >= 1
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
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ORIGIN) throw bad('relay origin must be a non-empty string')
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
	route: nullable(r => shape(r, { device: isPairId, origin: isOrigin, routeId: isPairId }, 'receipt.route')),
	// 回执要记住首次提交带过的决定：重放缺它就无法证明「同 ID 同参」，只能当新提交放行。
	'routeDecision?': nullable(decisionRule) }, 'receipt')

const subjectRule = v => shape(v, { 'pairId?': isPairId, 'phoneKey?': isToken, 'ownerId?': isServerId }, 'pendingOp.subject')
export function operationRule(v) {
	shape(v, { operationId: isPairId, kind: oneOf([...OPERATION_KINDS], 'pendingOp.kind'), opOrigin: isOrigin,
		subject: subjectRule, expectedEpoch: isCount, requestHash: isToken, phase: oneOf(['prepared'], 'pendingOp.phase'),
		expectedRevision: isCount, 'routeId?': isPairId, 'state?': oneOf([...ROUTE_STATE_SET], 'pendingOp.state'),
		'expectedAccountEpoch?': isCount, 'expectedDesktopEpoch?': isCount, 'expectedRouteEpoch?': isCount,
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
	for (const [key, value] of Object.entries(state.accounts)) { isOrigin(key); accountRule(value) }
	for (const [key, value] of Object.entries(state.devices)) { isPairId(key); deviceRule(value) }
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

export function assertExpected(base, expected) {
	for (const [pairId, revision] of Object.entries(expected?.devices ?? {})) {
		if (base.devices[pairId]?.revision === revision) continue
		throw new RelayAccessError('ACCESS_REVISION_CONFLICT', `stale revision for ${pairId}`, { pairId, expected: revision })
	}
	if (expected?.migrationPhase !== undefined && base.migration?.phase !== expected.migrationPhase) throw new RelayAccessError('ACCESS_REVISION_CONFLICT', 'stale migration phase')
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
		if (device.authorityId !== previous.authorityId) throw new RelayAccessError('ACCESS_AUTHORITY_CONFLICT', `authorityId for ${pairId} may not be replaced`, { pairId })
		if (device.revision < previous.revision) throw new RelayAccessError('ACCESS_REVISION_CONFLICT', `revision for ${pairId} went backwards`, { pairId })
		if (device.revision === previous.revision && deviceProjection(previous) !== deviceProjection(device)) device.revision += 1
	}
}

function stable(value) {
	if (Array.isArray(value)) return `[${value.map(item => stable(item)).join(',')}]`
	if (plain(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
	return JSON.stringify(value)
}

/** 水位按「每配对历史最高」重造而非按 next.devices 重建：删设备不得抹掉高水位（否则可低号复活）。 */
export const bindingsFrom = (next, previous = {}, { reset = false } = {}) => {
	const bindings = structuredClone(previous.bindings ?? {})
	for (const [pairId, device] of Object.entries(next.devices)) {
		const entry = reset ? undefined : bindings[pairId]
		bindings[pairId] = { phoneKey: entry?.phoneKey ?? device.phoneKey ?? null, authorityId: device.authorityId,
			maxRevision: Math.max(entry?.maxRevision ?? device.revision, device.revision) }
	}
	return bindings
}

/** 去掉 undefined 字段；undefined 不能进规范化内容，否则 relabel 前后哈希会漂移。 */
export const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))

/** 只有「要发出去什么」进哈希；expected* 代际是本地 CAS 守卫不参与。哈希由内容重算，不信任传入值。 */
export function operationFrom(input) {
	const content = defined({ kind: input?.kind, opOrigin: input?.opOrigin, subject: { ...(input?.subject ?? {}) },
		expectedEpoch: input?.expectedEpoch, routeId: input?.routeId, state: input?.state,
		routeDecision: input?.routeDecision, candidates: input?.candidates ?? {} })
	const epochs = defined({ expectedAccountEpoch: input?.expectedAccountEpoch,
		expectedDesktopEpoch: input?.expectedDesktopEpoch, expectedRouteEpoch: input?.expectedRouteEpoch })
	return { operationId: input?.operationId ?? randomBytes(16).toString('hex'), ...content, ...epochs,
		requestHash: sha256Hex(Buffer.from(stable(content), 'utf8')),
		phase: 'prepared', expectedRevision: input?.expectedRevision ?? 0 }
}
