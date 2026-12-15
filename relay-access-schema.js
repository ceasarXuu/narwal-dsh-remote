// access-v1 的形状/白名单校验、origin 规范化与操作哈希（从 relay-access-store.js 拆出）。
//
// D2-B 起磁盘形状对齐 P0 §3.1 的路由实体模型：`accountsByOrigin` 保存账户与桌面凭据，
// `accessRoutes` 以 `routeId` 为键保存独立路由实体，设备只留 `selectedRoute` 指针。
// D1 旧形（`accounts` + 设备内嵌 `route`）由 `convertLegacyAccessState` 一次性迁移；
// 两种形状不会同时出现在一次发布里。
import { randomBytes } from 'node:crypto'

import { sha256Hex } from './relay-pairing-store.js'
import {
	RELAY_AUTHORITY_STATES, RELAY_REACHABILITY_STATES, isRelayRandomId, isRelaySecret, parseRelayOrigin,
	readRelaySelectedRoute, relayAccessDigestHex,
} from './vendor/relay-access.mjs'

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

// D1 旧状态名只在迁移识别里使用；新状态以 P0 authorityState 为准。
export const ACCESS_STATES = Object.freeze(['unconfigured', 'provisioning', 'ready', 'legacy-retained', 'legacy-ready',
	'paused', 'quota_exhausted', 'expired', 'revoked', 'unavailable'])
const MIGRATION_PHASES = new Set(['prepared', 'committed'])
export const DECISION_PHASES = new Set(['preparing', 'awaiting_phone', 'committed'])
export const DECISION_KINDS = new Set(['keep_legacy', 'keep_current', 'use_account', 'migrate_to_account'])
export const ROUTE_KINDS = new Set(['route-create', 'route-state']), ROTATE_KINDS = new Set(['rotate-desktop', 'rotate-account'])
export const ROUTE_STATE_SET = new Set(['active', 'paused', 'revoked'])
export const REMOTE_STATES = Object.freeze(['active', 'paused', 'revoked', 'pending', 'unknown'])
// 待办只接受这几种操作；候选按 kind 白名单收，邀请码永不落盘。
export const OPERATION_KINDS = Object.freeze(['redeem', 'recover', 'rotate-desktop', 'rotate-account', 'route-create', 'route-state'])
export const OPERATION_CANDIDATES = Object.freeze({
	redeem: ['accountToken', 'desktopToken'],
	recover: ['accountToken', 'desktopToken'],
	'rotate-desktop': ['desktopToken'],
	'rotate-account': ['accountToken'],
	'route-create': ['phoneToken', 'resume'],
	'route-state': [],
})
export const CREDENTIAL_ROLES = Object.freeze(['account', 'desktop'])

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
const isRemoteState = oneOf([...REMOTE_STATES], 'remoteState')
const isAuthorityState = oneOf([...RELAY_AUTHORITY_STATES], 'authorityState')
const isReachabilityState = oneOf([...RELAY_REACHABILITY_STATES], 'reachabilityState')
const isCredentialRole = oneOf([...CREDENTIAL_ROLES], 'credentialRole')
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

/** 只接受完整根 origin；明文仅回环（桌面控制面允许本地 R3），canonical 统一为 https。 */
export function canonicalOrigin(value, options = { allowLoopbackPlaintext: true }) {
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ORIGIN) throw new RelayAccessError('ACCESS_ORIGIN_INVALID', 'relay origin must be a non-empty string')
	const origin = parseRelayOrigin(value, options)
	if (origin === null) throw new RelayAccessError('ACCESS_ORIGIN_INVALID', 'relay origin must be a canonical secure origin')
	return origin
}

const phoneRule = v => shape(v, { origin: isOrigin, token: isToken, resume: isToken, expiresAt: isPositive }, 'pendingPhone')
const legacyRule = v => shape(v, { origin: isOrigin, hostToken: isToken, hostResume: isToken, expiresAt: isPositive, 'pendingPhone?': phoneRule }, 'legacy')
const selectedRule = v => {
	if (v === 'none') return true
	shape(v, { kind: oneOf(['legacy', 'access'], 'selectedRoute.kind'), origin: isOrigin, 'routeId?': isPairId }, 'selectedRoute')
	if (v.kind === 'access' && v.routeId === undefined) fail('access selectedRoute requires a routeId')
	return true
}
const decisionRule = v => shape(v, { kind: oneOf([...DECISION_KINDS], 'routeDecision.kind'), 'sourceRef?': isText,
	'targetOrigin?': isOrigin, 'targetOwnerId?': isServerId, 'migrationId?': isPairId, 'phase?': oneOf([...DECISION_PHASES], 'routeDecision.phase') }, 'routeDecision')
const accountRule = v => shape(v, { ownerId: isServerId, relayDesktopId: isServerId, 'accountToken?': isToken, 'desktopToken?': isToken,
	accountEpoch: isPositive, desktopEpoch: isPositive, verificationState: oneOf(['unverified', 'verified'], 'verificationState') }, 'account')
const routeRule = v => shape(v, { routeId: isPairId, origin: isOrigin, ownerId: isServerId, relayDesktopId: isServerId,
	routeEpoch: isPositive, expiresAt: isPositive, remoteState: isRemoteState, 'phoneToken?': isToken, 'resume?': isToken,
	'pairId?': isPairId }, 'route')
const deviceRule = v => shape(v, { 'phoneKey?': isToken, allowRelay: isBool, 'allowRelayExplicit?': isBool,
	'authorityId?': isAuthority, revision: isPositive, 'authorityState?': isAuthorityState,
	'selectedRoute?': selectedRule, 'routeDecision?': decisionRule, 'legacy?': legacyRule }, 'device')
const receiptRule = v => shape(v, { operationId: isPairId, requestHash: isToken, committedAt: isCount,
	account: nullable(r => shape(r, { origin: isOrigin, ownerId: isServerId, relayDesktopId: isServerId }, 'receipt.account')),
	route: nullable(r => shape(r, { device: isPairId, origin: isOrigin, routeId: isPairId }, 'receipt.route')),
	'routeDecision?': nullable(decisionRule) }, 'receipt')
const quotaRule = v => shape(v, { state: isReachabilityState, availableBytes: nullable(isCount), totalBytes: nullable(isPositive),
	expiresAt: nullable(isPositive), sampledAt: isPositive, 'reason?': isText }, 'quota')

const subjectRule = v => shape(v, { 'pairId?': isPairId, 'phoneKey?': isToken, 'ownerId?': isServerId }, 'pendingOp.subject')
export function operationRule(v) {
	shape(v, { operationId: isPairId, kind: oneOf([...OPERATION_KINDS], 'pendingOp.kind'), opOrigin: isOrigin,
		subject: subjectRule, expectedEpoch: isCount, requestHash: isToken, phase: oneOf(['prepared'], 'pendingOp.phase'),
		expectedRevision: isCount, 'routeId?': isPairId, 'state?': oneOf([...ROUTE_STATE_SET], 'pendingOp.state'),
		'expectedAccountEpoch?': isCount, 'expectedDesktopEpoch?': isCount, 'expectedRouteEpoch?': isCount,
		'desktopDigest?': isToken, 'credentialRole?': isCredentialRole, 'needsReconcile?': isBool,
		'routeDecision?': decisionRule, candidates: plain => plain }, 'pendingOp')
	// 兑换/恢复在拿到账户前没有 ownerId：其余操作必须绑定主体，路由操作还要 pairId。
	if (Object.keys(v.subject).length === 0 && !['redeem', 'recover'].includes(v.kind)) fail('pendingOp.subject must name a pairId/phoneKey/ownerId')
	if (v.state !== undefined && v.kind !== 'route-state') fail('pendingOp.state is only for route-state')
	if (ROUTE_KINDS.has(v.kind) && (v.subject.pairId === undefined || v.routeId === undefined)) fail('route operations must bind a pairId and routeId')
	if (v.credentialRole !== undefined && v.kind !== 'recover') fail('pendingOp.credentialRole is only for recover')
	shape(v.candidates, Object.fromEntries(OPERATION_CANDIDATES[v.kind].map(name => [name, isToken])), 'pendingOp.candidates')
	return true
}

const revocationRule = v => shape(v, { origin: isOrigin, routeId: isPairId, operationId: isPairId,
	expectedRouteEpoch: isCount, state: oneOf(['revoked'], 'revocation.state'), 'createdAt?': isPositive,
	'pairId?': isPairId, 'pendingIds?': isList, 'createPendingId?': isPairId }, 'revocation')

const migrationRule = v => shape(v, { sourceFormat: oneOf([2], 'migration.sourceFormat'), sourceSha256: isToken,
	transactionId: isAuthority, phase: oneOf([...MIGRATION_PHASES], 'migration.phase') }, 'migration')

/** 校验整个状态；任何白名单外字段都视为损坏。 */
export function validateAccessState(state) {
	shape(state, { format: oneOf([ACCESS_FORMAT], 'access.format'), migration: nullable(migrationRule),
		policy: r => shape(r, { enabled: isBool, defaultAllowRelay: isBool, 'explicit?': isBool }, 'policy'),
		targetOrigin: nullable(isOrigin), accountsByOrigin: isPlain, accessRoutes: isPlain, devices: isPlain,
		pendingOps: isList, receipts: isList, 'quota?': quotaRule, 'revocations?': isList }, 'access')
	for (const [key, value] of Object.entries(state.accountsByOrigin)) { isOrigin(key); accountRule(value) }
	for (const [key, value] of Object.entries(state.accessRoutes)) {
		isPairId(key)
		routeRule(value)
		// 索引键只是查找捷径：实体必须自带同值 routeId，且归属账户必须存在。
		if (value.routeId !== key) fail('route index key does not match routeId')
		const owner = state.accountsByOrigin[value.origin]
		if (!owner) fail('route has no owning account')
		if (owner.ownerId !== value.ownerId || owner.relayDesktopId !== value.relayDesktopId) fail('route ownership does not match its account')
	}
	// 先由所有路线实体（含未选中）建立归属索引，再核对设备指针与待办。
	const routeOwners = new Map()
	for (const [key, value] of Object.entries(state.accessRoutes)) if (value.pairId !== undefined) routeOwners.set(key, value.pairId)
	for (const [key, value] of Object.entries(state.devices)) {
		isPairId(key)
		deviceRule(value)
		const selected = value.selectedRoute
		if (selected?.kind === 'access') {
			const route = state.accessRoutes[selected.routeId]
			if (!route) fail('selectedRoute does not reference an existing route')
			if (route.origin !== selected.origin) fail('selectedRoute origin does not match its route')
			if (route.pairId !== undefined && route.pairId !== key) fail('route pairId does not match its selected device')
			const owner = routeOwners.get(selected.routeId)
			if (owner !== undefined && owner !== key) fail('a routeId may not be shared by two pairIds')
			if (owner === undefined) routeOwners.set(selected.routeId, key)
		}
	}
	for (const item of state.revocations ?? []) {
		revocationRule(item)
		for (const id of item.pendingIds ?? []) isPairId(id)
	}
	for (const [list, where, validate] of [[state.pendingOps, 'pendingOps', operationRule], [state.receipts, 'receipts', receiptRule]]) {
		const seen = new Set()
		for (const item of list) {
			validate(item)
			if (seen.has(item.operationId)) fail(`${where} duplicates an operationId`)
			seen.add(item.operationId)
			if (where === 'pendingOps' && item.routeId !== undefined) {
				const owner = routeOwners.get(item.routeId)
				if (owner !== undefined && owner !== item.subject.pairId) fail('a routeId may not be pending for two pairIds')
				routeOwners.set(item.routeId, item.subject.pairId)
			}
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

/** 空状态：全新安装、未发生任何迁移，桌面端默认开启并配合中继，由移动端决定是否使用。 */
export function emptyAccessState() {
	return { format: ACCESS_FORMAT, migration: null, policy: { enabled: true, defaultAllowRelay: true },
		targetOrigin: null, accountsByOrigin: {}, accessRoutes: {}, devices: {}, pendingOps: [], receipts: [], revocations: [] }
}

/** 未发布过的水位：commitSeq=0、无事务、无摘要。 */
export function emptyWatermark() {
	return { format: 1, commitSeq: 0, transactionId: null, accessSha256: null, bindings: {} }
}

/** 影响候选或偏好的内容投影；只有它变化才递增持久 revision。 */
export function deviceProjection(device) {
	return JSON.stringify([device.phoneKey ?? null, device.allowRelay, device.legacy ?? null,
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

/** 只有「要发出去什么」进哈希；expected* 代际是本地 CAS 守卫不参与。 */
export function operationFrom(input) {
	const content = defined({ kind: input?.kind, opOrigin: input?.opOrigin, subject: { ...(input?.subject ?? {}) },
		expectedEpoch: input?.expectedEpoch, routeId: input?.routeId, state: input?.state, desktopDigest: input?.desktopDigest,
		credentialRole: input?.credentialRole, routeDecision: input?.routeDecision, candidates: input?.candidates ?? {} })
	const epochs = defined({ expectedAccountEpoch: input?.expectedAccountEpoch,
		expectedDesktopEpoch: input?.expectedDesktopEpoch, expectedRouteEpoch: input?.expectedRouteEpoch })
	return { operationId: input?.operationId ?? randomBytes(16).toString('hex'), ...content, ...epochs,
		requestHash: sha256Hex(Buffer.from(stable(content), 'utf8')), phase: 'prepared',
		...(input?.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }) }
}

/** 路由实体由回执/账户归属构造；秘密只以候选补齐，脱敏占位永远不会被当成真值。 */
export function routeEntity({ routeId, origin, ownerId, relayDesktopId, routeEpoch, expiresAt, remoteState, phoneToken, resume, pairId }) {
	return defined({ routeId, origin, ownerId, relayDesktopId, routeEpoch, expiresAt, remoteState, phoneToken, resume, pairId })
}

/** P0 摘要（角色 + 32B 秘密）；格式不合法返回 null，调用方按参数错误拒绝。 */
export const digestOf = (role, secretHex) => relayAccessDigestHex(role, secretHex)

/* ------------------------------------------------------- D1 旧形 → P0 路由实体 */

const LEGACY_TOP_KEYS = new Set(['format', 'migration', 'policy', 'accounts', 'devices', 'pendingOps', 'receipts'])
export function isLegacyAccessShape(value) {
	if (!plain(value)) return false
	if (Object.hasOwn(value, 'accounts') || Object.hasOwn(value, 'accountsByOrigin')) return Object.hasOwn(value, 'accounts')
	if (plain(value.policy) && Object.hasOwn(value.policy, 'targetOrigin')) return true
	return Object.entries(value.devices ?? {}).some(([, device]) => plain(device) && Object.hasOwn(device, 'route'))
}

const LEGACY_ROUTE_STATE = { ready: 'active', paused: 'paused', revoked: 'revoked', expired: 'unknown', quota_exhausted: 'unknown', unavailable: 'unknown' }

function migrateRoute(device, accountsByOrigin, pairId) {
	const route = device.route
	if (!plain(route) || !isPairId(route.routeId ?? '')) return null
	const account = accountsByOrigin[route.origin]
	// 没有同源账户就没有归属主体：这条旧路线不能进入 P0 实体（保留 legacy 指针）。
	if (!account) return null
	const expiresAt = isPositive(route.expiresAt) ? route.expiresAt : isPositive(device.legacy?.expiresAt) ? device.legacy.expiresAt : 1
	const mapped = REMOTE_STATES.includes(route.remoteState) ? route.remoteState
		: LEGACY_ROUTE_STATE[route.phase] ?? 'unknown'
	// 已过期的旧回执不能在新形状里继续声称 active/granted。
	const remoteState = mapped === 'active' && expiresAt <= Date.now() ? 'unknown' : mapped
	return routeEntity({ routeId: route.routeId, origin: route.origin, ownerId: account.ownerId,
		relayDesktopId: account.relayDesktopId, routeEpoch: isPositive(route.routeEpoch) ? route.routeEpoch : 1,
		expiresAt, remoteState, phoneToken: route.phoneToken, resume: route.resume, pairId })
}

/** 旧待办只有三项预期代际都能证明时才允许正常提交；否则保留原 ID/摘要/候选，显式对账。 */
function markReconcile(operation) {
	if (!plain(operation)) return operation
	const recovered = { ...operation }
	// 请求的 expectedEpoch 与路由/账户代际在 prepare 时是同一个值时可证明地恢复。
	if (Number.isSafeInteger(operation.expectedEpoch)) {
		if (ROUTE_KINDS.has(operation.kind) && !Number.isSafeInteger(operation.expectedRouteEpoch)) recovered.expectedRouteEpoch = operation.expectedEpoch
		if (operation.kind === 'redeem' || operation.kind === 'recover') {
			if (!Number.isSafeInteger(operation.expectedAccountEpoch)) recovered.expectedAccountEpoch = operation.expectedEpoch
		}
	}
	const proven = ['expectedAccountEpoch', 'expectedDesktopEpoch', 'expectedRouteEpoch']
		.every(field => Number.isSafeInteger(recovered[field]))
		&& Number.isSafeInteger(recovered.expectedRevision) && Number.isSafeInteger(recovered.expectedEpoch)
	return proven ? recovered : { ...recovered, needsReconcile: true }
}

/**
 * D1（`accounts` + 设备内嵌 `route`）→ P0 §3.1 形状。
 *
 * 保留 journal、待办与回执；旧路由只有在同源账户仍存在时才升级为实体（否则只留
 * legacy 指针，绝不凭路由自身字段编造归属）。`targetOrigin` 从旧 policy 搬出。
 */
export function convertLegacyAccessState(value) {
	if (!plain(value) || value.format !== ACCESS_FORMAT) fail('legacy access format is invalid')
	const unknown = Object.keys(value).find(key => !LEGACY_TOP_KEYS.has(key))
	if (unknown !== undefined) fail('legacy access has an unknown field')
	const accounts = plain(value.accounts) ? value.accounts : {}
	const accountsByOrigin = {}
	for (const [origin, account] of Object.entries(accounts)) {
		const canonical = canonicalOrigin(origin)
		accountsByOrigin[canonical] = defined({ ownerId: account.ownerId, relayDesktopId: account.relayDesktopId,
			accountToken: account.accountToken, desktopToken: account.desktopToken, accountEpoch: account.accountEpoch,
			desktopEpoch: account.desktopEpoch, verificationState: account.verificationState ?? 'verified' })
	}
	const legacyOrigin = plain(value.policy) && typeof value.policy.targetOrigin === 'string'
		? canonicalOrigin(value.policy.targetOrigin) : null
	const accountsOrigins = Object.keys(accountsByOrigin)
	const targetOrigin = legacyOrigin ?? (accountsOrigins.length === 1 ? accountsOrigins[0] : null)
	const accessRoutes = {}, devices = {}, routeOwners = new Map()
	for (const [pairId, device] of Object.entries(plain(value.devices) ? value.devices : {})) {
		if (!isPairId(pairId)) fail('legacy device index is invalid')
		const route = migrateRoute(device, accountsByOrigin, pairId)
		if (route) {
			const existing = accessRoutes[route.routeId]
			// 同一个 routeId 只能有唯一归属：冲突的旧记录不能互相覆盖，也不能跨 pairId 复用。
			if (existing && (stable(existing) !== stable(route) || routeOwners.get(route.routeId) !== pairId)) fail('legacy state has conflicting routes for one routeId')
			routeOwners.set(route.routeId, pairId)
			accessRoutes[route.routeId] = route
		}
		const legacySelected = plain(device.selectedRoute) ? device.selectedRoute : undefined
		let selectedRoute
		try {
			const read = readRelaySelectedRoute(legacySelected ?? 'none')
			if (read.ok && read.route !== 'none') selectedRoute = read.route
		} catch { /* 非法旧指针按未选择处理 */ }
		// 旧指针指向被丢弃/不存在的路由时不猜一条新路线；显式 none 保持 none。
		if (selectedRoute?.kind === 'access' && !accessRoutes[selectedRoute.routeId]) selectedRoute = undefined
		if (!selectedRoute) selectedRoute = 'none'
		const authorityState = RELAY_AUTHORITY_STATES.includes(device.authorityState) ? device.authorityState
			: route ? (device.allowRelay ? 'granted' : 'paused') : device.legacy ? 'paused' : 'unconfigured'
		devices[pairId] = defined({ phoneKey: device.phoneKey, allowRelay: device.allowRelay === true,
			authorityId: device.authorityId, revision: device.revision, authorityState,
			selectedRoute: selectedRoute ?? 'none', routeDecision: device.routeDecision, legacy: device.legacy })
	}
	// policy 是显式状态：旧形里的 false 绝不能在形状升级时被改成 true。
	const explicitPolicy = plain(value.policy)
	return validateAccessState({
		format: ACCESS_FORMAT, migration: value.migration ?? null,
		policy: { enabled: explicitPolicy && value.policy.enabled === true,
			defaultAllowRelay: explicitPolicy && value.policy.defaultAllowRelay === true },
		targetOrigin, accountsByOrigin, accessRoutes,
		devices,
		pendingOps: (Array.isArray(value.pendingOps) ? value.pendingOps : []).map(markReconcile),
		receipts: Array.isArray(value.receipts) ? value.receipts : [],
		revocations: Array.isArray(value.revocations) ? value.revocations : [],
	})
}
