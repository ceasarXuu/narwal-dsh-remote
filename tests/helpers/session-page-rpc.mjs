// 通过真实桥入口 `handleDeviceFrame` 发起分页 RPC 的测试夹具。
import assert from 'node:assert/strict'

import { handleDeviceFrame } from '../../bridge-rpc.js'

/** `pages` 按 `beforeSeq` 匹配；每次 `session/page` 都必须命中一页。 */
export function pageRpc(pages) {
	const sent = []
	const invoked = []
	const bridge = {
		stopping: false, devices: new Map(),
		deps: {
			invoke: async request => {
				invoked.push(request)
				const beforeSeq = request.args?.request?.beforeSeq
				const page = pages.find(item => item.beforeSeq === beforeSeq)
				if (!page) throw new Error(`unexpected page request: ${beforeSeq}`)
				return { records: page.records, hasMore: page.hasMore === true }
			},
		},
		send: (_device, frame) => sent.push(frame),
	}
	const device = {
		sessionId: 'nv_page', active: true, activityRevision: 0,
		streams: new Map(), pendingUnsub: new Set(), disposed: false,
	}
	return { bridge, device, sent, invoked }
}

export async function requestPage(fixture, id, beforeSeq) {
	handleDeviceFrame(fixture.bridge, fixture.device, JSON.stringify({
		id, ns: 'session', method: 'page',
		args: {
			request: { address: { kind: 'session', sessionId: 'session-1' }, throughSeq: 10, beforeSeq, maxMessages: 8 },
			narwalTranscript: { mode: 'summary', gapVersion: 1 },
		},
	}))
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const frame = fixture.sent.find(item => item.id === id)
		if (frame) {
			assert.equal(frame.ok, true)
			return frame.value
		}
		await new Promise(resolve => setImmediate(resolve))
	}
	assert.fail(`page ${beforeSeq} was never answered`)
}
