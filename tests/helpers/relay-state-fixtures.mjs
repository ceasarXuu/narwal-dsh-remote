// 中继状态/迁移测试的共用夹具（从 relay-state-migration.test.mjs 抽出）。
//
// 只导出纯夹具与常量：不注册任何用例，供多个 *.test.mjs 共享。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FileLockTimeoutError } from '../../relay-pairing-store.js'
import { RelayAccessStore, newAuthorityId } from '../../relay-access-store.js'
import { BACKUP_FILE, commitPairingUpgrade, preparePairingUpgrade } from '../../relay-pairing-migration.js'

export const KEY_A = 'a'.repeat(64), KEY_B = 'b'.repeat(64)
export const HOST_TOKEN = 'c'.repeat(64), HOST_RESUME = 'd'.repeat(64)
export const PHONE_TOKEN = 'e'.repeat(64), PHONE_RESUME = 'f'.repeat(64), PHONE_KEY = '9'.repeat(64)
export const ORIGIN = 'https://astropath.work', PAIR_ID = '1'.repeat(32), PENDING_ID = '2'.repeat(32)
export const CREATED = '2026-12-05T12:00:00.000Z'
export const stubNoise = { generateKeypair: () => ({ privateKey: KEY_A, publicKey: KEY_B }) }
export { FileLockTimeoutError, RelayAccessStore }

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export const readText = file => readFileSync(file, 'utf8')
export const readJson = file => JSON.parse(readText(file))
export const at = (profile, name) => join(profile, 'relay-v2', name)
export const stateDir = profile => at(profile, '')
export const pairingsFile = profile => at(profile, 'pairings.json')
export const accessFile = profile => at(profile, 'access-v1.json')
export const watermarkFile = profile => at(profile, 'access-watermark-v1.json')
export const backupFile = profile => at(profile, BACKUP_FILE)
export const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
export const isCode = code => error => error.code === code
export const rejectsCode = (promise, code) => assert.rejects(promise, isCode(code))
export const throwsCode = (fn, code) => assert.throws(fn, isCode(code))

/** macOS tmpdir 含 /var → /private/var 软链接；存储层锚定真实路径。 */
export async function tempProfile(t) {
	const dir = realpathSync(await mkdtemp(join(tmpdir(), 'narwal-state-migration-')))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

// 真实 redeem 只下发 {token,resume}，phone 分支没有 url。
export const relayBranch = (expiresAt = Date.now() + 3_600_000) => ({ url: 'wss://astropath.work', expiresAt,
	host: { token: HOST_TOKEN, resume: HOST_RESUME }, phone: { token: PHONE_TOKEN, resume: PHONE_RESUME } })

export const format2State = () => ({
	format: 2, identity: { privateKey: KEY_A, publicKey: KEY_B },
	records: [{ id: PAIR_ID, label: 'iPhone', createdAt: CREATED, phoneKey: PHONE_KEY, relay: relayBranch() },
		{ id: PENDING_ID, label: 'iPad', createdAt: CREATED, expiresAt: Date.now() + 600_000, secret: '8'.repeat(64),
			relay: relayBranch(Date.now() + 600_000) }],
})

export const device = (overrides = {}) => ({ phoneKey: PHONE_KEY, allowRelay: true, authorityState: 'granted',
	selectedRoute: 'none', authorityId: newAuthorityId(), revision: 1, ...overrides })

/** 按「目标文件 + 写点」注入崩溃：只有命中时抛错，其它写点正常完成并记账。 */
export function crashHooks(target, point, hits = []) {
	const matches = typeof target === 'function' ? target : file => file === target
	const fire = (file, name) => {
		hits.push(`${name}:${file}`)
		if (matches(file) && name === point) throw new Error(`crash:${name}`)
	}
	const points = ['afterTempWrite', 'afterFileSync', 'afterRename', 'beforeDirSync', 'afterDirSync',
		'publishAfterWatermark', 'publishAfterRename', 'publishAfterDirSync']
	return { hits, ...Object.fromEntries(points.map(name => [name, fire])) }
}

export const prepared = async profile => {
	const access = new RelayAccessStore(profile)
	return { access, result: await preparePairingUpgrade(profile, { accessStore: access }) }
}

/** 带 known targetOrigin 的 access store。 */
export async function accessProfile(t, devices) {
	const profile = await tempProfile(t)
	const store = new RelayAccessStore(profile)
	await store.update(() => store.load(), current => ({ state: { ...current,
		targetOrigin: ORIGIN, ...(devices ? { devices } : {}) } }))
	return { profile, store }
}

/** 写出合法 format 2 夹具（0700/0600）。 */
export function fixtureAt(profile, state = format2State()) {
	mkdirSync(stateDir(profile), { recursive: true, mode: 0o700 })
	chmodSync(stateDir(profile), 0o700)
	writeFileSync(pairingsFile(profile), JSON.stringify(state), { mode: 0o600 })
	return { profile, file: pairingsFile(profile), dir: stateDir(profile), bytes: readFileSync(pairingsFile(profile)) }
}

export const fixture = async (t, state) => fixtureAt(await tempProfile(t), state)

/** 走完 prepare + commit。 */
export async function upgraded(profile) {
	const { access } = await prepared(profile)
	await commitPairingUpgrade(profile, { accessStore: access })
	return access
}

export const KILL = "process.kill(process.pid, 'SIGKILL')"
export const PRELUDE = `const { RelayAccessStore } = await load('relay-access-store.js')`
export const SCRIPT_PUBLISH = `${PRELUDE}
const store = new RelayAccessStore(M.profile, { hooks: { publishAfterWatermark: () => ${KILL} } })
await store.update(() => store.load(), () => ({ format: 1, migration: null, policy: { enabled: true, defaultAllowRelay: true }, targetOrigin: '${ORIGIN}', accountsByOrigin: {}, accessRoutes: {}, devices: {}, pendingOps: [], receipts: [] }))`
export const SCRIPT_MIGRATE = `${PRELUDE}
const { commitPairingUpgrade, preparePairingUpgrade } = await load('relay-pairing-migration.js')
const access = new RelayAccessStore(M.profile)
await preparePairingUpgrade(M.profile, { accessStore: access })
await commitPairingUpgrade(M.profile, { accessStore: access, hooks: { afterDirSync: file => { if (file.endsWith('pairings.json')) ${KILL} } } })`

/**
 * 断言子进程确实在注入的崩溃点硬死（语义断言，不依赖信号名）：
 * POSIX 上被 SIGKILL（`signal === 'SIGKILL'`、`status === null`）；Windows 没有
 * SIGKILL，`spawnSync` 只报 `signal === null`、`status !== 0`（实测为 1）。
 * 两种平台的共同语义是子进程「没有正常完成」。若子进程在抵达崩溃点前就因导入/
 * 语法等错误退出，调用方逐项核对的落盘状态断言（水位、锁记录、文件内容）会失败，
 * 那才是确实到达崩溃点的证据——比断言信号名更可靠。
 */
export function assertCrashed(result, label) {
	if (process.platform === 'win32') {
		assert.equal(result.signal, null, `${label}：Windows 上被杀子进程的 signal 必为 null`)
		assert.notEqual(result.status, null, `${label}：Windows 上被杀子进程必有退出码`)
		assert.notEqual(result.status, 0, `${label}：子进程必须在崩溃点死掉、不得正常完成`)
	} else {
		assert.deepEqual([result.signal, result.status], ['SIGKILL', null], `${label}：子进程必须真的被杀掉`)
	}
}

/** 独立进程在崩溃点硬死（不是异常+finally）；Windows 上以非零退出码表现为硬死。 */
export function crashProcess(profile, name, body) {
	writeFileSync(join(profile, name), `import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const M = ${JSON.stringify({ repoRoot, profile })}
const load = p => import(pathToFileURL(join(M.repoRoot, p)).href)
${body}
`)
	assertCrashed(spawnSync(process.execPath, [join(profile, name)], { encoding: 'utf8' }), `子进程必须在崩溃点真的死掉：${name}`)
}

/** 只记录拨号的 FakeWs：不真的建连接。 */
export function fakeWs(calls) {
	return class FakeWs {
		constructor(url, options) { calls.push({ url: String(url), headers: options?.headers }) }
		on() {} once() {} terminate() {}
	}
}

export const bridgeFor = (profile, calls) => ({
	store: { dir: profile, list: () => [] }, log: { info() {}, warn() {} }, config: {}, stopping: false,
	attachmentUploads: { revoke() {} }, push: null, deps: { WS: fakeWs(calls) },
})

/** 以 --import 预载方式在源码里打洞：让指定写点之后立刻 SIGKILL。 */
export function crashAtLockPoint(profile, name, script) {
	writeFileSync(join(profile, name), `import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const M = ${JSON.stringify({ repoRoot, profile })}
const load = p => import(pathToFileURL(join(M.repoRoot, p)).href)
${script}
`)
}
