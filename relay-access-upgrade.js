// 启动期的 access 只读核验（从 relay-v2.js 拆出，控行数）。
//
// 只回答两个问题：这是不是「从未发布过」的全新 profile，以及当前 access 是否已收敛到
// 可以拨号的阶段。判定只读，不写盘、不迁移——真正的前滚与迁移由 store 在锁内完成。
import { lstatSync } from 'node:fs'

import { isConverged } from './relay-pairing-migration.js'

/** 磁盘上的配对格式（读不到按未知处理）。 */
export function readPairingFormat(store) {
	try { return store.load()?.format ?? 3 } catch { return null }
}

/**
 * 首启前的只读核验：只有「`access-v1.json` 不存在 **且** 水位为 0/null」才是真首建。
 *
 * 只看水位不够：水位文件可能还没来得及写、或者被删了，而 `access-v1.json` 仍在（甚至
 * 已损坏）。那说明这份 profile 发布过（或至少尝试发布过）中继授权。
 */
export function preflightAccess(accessStore) {
	try {
		try {
			lstatSync(accessStore.file)
			return { neverPublished: false, reason: 'access-present-without-pairings' }
		} catch (error) {
			if (error?.code !== 'ENOENT') return { neverPublished: false, reason: 'access-unreadable' }
		}
		const watermark = accessStore.loadWatermark()
		const neverPublished = watermark.commitSeq === 0 && watermark.accessSha256 === null
		if (neverPublished) return { neverPublished: true, reason: null }
		return { neverPublished: false, reason: 'access-published-without-pairings' }
	} catch {
		return { neverPublished: false, reason: 'access-unreadable' }
	}
}

/** access 当前 phase 与「是否已收敛」；损坏/缺失/待迁移都算未收敛。 */
export function safeAccessPhase(accessStore) {
	try {
		const state = accessStore.verify()
		if (state === null) {
			const watermark = accessStore.loadWatermark()
			return { converged: false, reason: 'access-missing', neverPublished: watermark.commitSeq === 0 && watermark.accessSha256 === null }
		}
		if (isConverged(state)) return { converged: true, reason: null }
		return { converged: false, reason: `migration-${state.migration?.phase ?? 'unknown'}` }
	} catch (error) {
		if (error?.code === 'ACCESS_MIGRATION_REQUIRED') return { converged: false, reason: 'access-migration-required' }
		return { converged: false, reason: error?.missing ? 'access-missing' : 'access-corrupt' }
	}
}
