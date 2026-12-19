import assert from 'node:assert/strict'
import test from 'node:test'

import {
	DEFAULT_SAMPLE_RATE,
	encodePcm16LeToWav,
	encodeWavHeader,
	invokeReadAloud,
	mapReadAloudError,
	normalizeReadingPlan,
	normalizeReadAloudStatus,
	openReadAloudStream,
	pcmDurationMs,
	supportsReadAloud,
	synthesizeReadAloudSegmentWav,
	validatePlanArgs,
	validateSynthesizeArgs,
} from '../read-aloud.js'

function makeAsyncStream(items, { onDispose, onReturn } = {}) {
	let index = 0
	const handle = {
		disposed: false,
		returned: false,
		[Symbol.asyncIterator]() {
			return {
				async next() {
					if (handle.disposed || handle.returned || index >= items.length) {
						return { done: true, value: undefined }
					}
					const value = items[index++]
					if (value instanceof Error) throw value
					return { done: false, value }
				},
				async return() {
					handle.returned = true
					onReturn?.()
					return { done: true, value: undefined }
				},
			}
		},
		dispose() {
			handle.disposed = true
			onDispose?.()
		},
	}
	return handle
}

test('encodeWavHeader produces valid 44-byte RIFF/WAVE PCM-S16LE mono header', () => {
	const header = encodeWavHeader(9600, 24000, 1, 16)
	assert.equal(header.length, 44)
	assert.equal(header.toString('ascii', 0, 4), 'RIFF')
	assert.equal(header.readUInt32LE(4), 36 + 9600)
	assert.equal(header.toString('ascii', 8, 12), 'WAVE')
	assert.equal(header.toString('ascii', 12, 16), 'fmt ')
	assert.equal(header.readUInt32LE(16), 16)
	assert.equal(header.readUInt16LE(20), 1) // PCM
	assert.equal(header.readUInt16LE(22), 1) // mono
	assert.equal(header.readUInt32LE(24), 24000) // sample rate
	assert.equal(header.readUInt32LE(28), 48000) // byte rate
	assert.equal(header.readUInt16LE(32), 2) // block align
	assert.equal(header.readUInt16LE(34), 16) // bit depth
	assert.equal(header.toString('ascii', 36, 40), 'data')
	assert.equal(header.readUInt32LE(40), 9600)
})

test('encodePcm16LeToWav aligns odd-length PCM buffer to 2-byte boundary', () => {
	const pcm = Buffer.from([1, 2, 3, 4, 5])
	const wav = encodePcm16LeToWav(pcm, 24000, 1)
	assert.equal(wav.length, 44 + 4)
	assert.equal(wav.readUInt32LE(40), 4)
	assert.deepEqual(wav.subarray(44), Buffer.from([1, 2, 3, 4]))
	assert.equal(pcmDurationMs(48000, 24000, 1), 1000)
})

test('supportsReadAloud probes gateway methods and optional service cleanly', () => {
	assert.equal(supportsReadAloud({ get: () => undefined }), false)
	assert.equal(supportsReadAloud({
		get(key) {
			if (key === 'typertGateway') {
				return { invoke() {}, methods: new Set(['readAloud/plan', 'readAloud/synthesize']) }
			}
			return undefined
		},
	}), true)
	assert.equal(supportsReadAloud({
		get(key) {
			if (key === 'textToSpeech') return {}
			if (key === 'readAloud') return {}
			return undefined
		},
	}), true)
})

test('invokeReadAloud getReadAloudStatus reads first snapshot and immediately disposes stream', async () => {
	let disposed = 0
	const bridge = {
		deps: {
			stream: async ({ namespace, method }) => {
				assert.equal(namespace, 'readAloud')
				assert.equal(method, 'follow')
				return makeAsyncStream(
					[{ state: 'ready', synthesis: { voices: ['stella', 'tide'], voice: 'tide', sampleRate: 24000 } }],
					{ onDispose: () => { disposed += 1 } },
				)
			},
		},
	}
	const status = await invokeReadAloud(bridge, { peer: 'p1' }, 'getReadAloudStatus')
	assert.deepEqual(status, {
		state: 'ready',
		synthesis: { voices: ['stella', 'tide'], voice: 'tide', sampleRate: 24000 },
	})
	assert.equal(disposed, 1)
})

test('invokeReadAloud getReadAloudStatus degrades gracefully when optional plugin is absent', async () => {
	const bridge = {
		deps: {
			stream: async () => {
				throw Object.assign(new Error('Method not found: readAloud/follow'), { code: 'METHOD_NOT_FOUND' })
			},
		},
	}
	const status = await invokeReadAloud(bridge, { peer: 'p1' }, 'getReadAloudStatus')
	assert.deepEqual(status, { state: 'unavailable', reason: 'not-installed' })
})

test('invokeReadAloud getReadAloudPlan and configureReadAloud use exact DSH Typert param wrappers', async () => {
	const calls = []
	const bridge = {
		deps: {
			invoke: async (call) => {
				calls.push(call)
				if (call.method === 'plan') {
					return {
						seq: 42,
						segments: [{ start: 0, end: 120 }, { start: 120, end: 250 }],
						dispatchBelowMs: 15000,
						sampleRate: 24000,
						voice: 'stella',
					}
				}
				return undefined
			},
		},
	}
	const plan = await invokeReadAloud(bridge, { peer: 'peer-1' }, 'getReadAloudPlan', {
		sessionId: 'sess-1',
		messageId: 'msg-9',
	})
	assert.deepEqual(calls[0], {
		namespace: 'readAloud',
		method: 'plan',
		args: { target: { sessionId: 'sess-1', messageId: 'msg-9' } },
		peer: 'peer-1',
	})
	assert.equal(plan.seq, 42)
	assert.equal(plan.segments.length, 2)
	assert.equal(plan.voice, 'stella')

	const configured = await invokeReadAloud(bridge, { peer: 'peer-1' }, 'configureReadAloud', { voice: 'tide' })
	assert.deepEqual(calls[1], {
		namespace: 'readAloud',
		method: 'configure',
		args: { selection: { voice: 'tide' } },
		peer: 'peer-1',
	})
	assert.deepEqual(configured, { ok: true, voice: 'tide' })
})

test('openReadAloudStream chunks PCM safely, preserves alignment across odd frames, and emits WAV metadata', async () => {
	// 3 bytes + 5 bytes = 8 bytes = 4 samples (even after carry-over)
	const frame1 = Buffer.from([1, 2, 3])
	const frame2 = Buffer.from([4, 5, 6, 7, 8])
	let seenArgs
	const bridge = {
		deps: {
			stream: async (call) => {
				seenArgs = call
				return makeAsyncStream([
					{ pcm: frame1.toString('base64') },
					{ pcm: frame2.toString('base64') },
				])
			},
		},
	}
	const stream = await openReadAloudStream(bridge, { peer: 'p' }, {
		sessionId: 's1',
		messageId: 'm1',
		seq: 7,
		voice: 'stella',
		start: 0,
		end: 100,
		sampleRate: 24000,
	}, { maxChunkBytes: 4 })

	const frames = []
	for await (const frame of stream) frames.push(frame)

	assert.deepEqual(seenArgs, {
		namespace: 'readAloud',
		method: 'synthesize',
		args: { request: { sessionId: 's1', messageId: 'm1', seq: 7, voice: 'stella', start: 0, end: 100 } },
		peer: 'p',
	})
	assert.equal(frames[0].type, 'wav-start')
	assert.equal(Buffer.from(frames[0].headerBase64, 'base64').length, 44)
	const audioBytes = Buffer.concat(frames.filter(f => f.type === 'audio').map(f => Buffer.from(f.pcmBase64, 'base64')))
	assert.deepEqual(audioBytes, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))
	const done = frames.at(-1)
	assert.equal(done.type, 'done')
	assert.equal(done.totalPcmBytes, 8)
	assert.equal(done.wavBytes, 52)
})

test('openReadAloudStream disposes upstream stream immediately when cancelled early', async () => {
	let disposed = 0
	let returned = 0
	const bridge = {
		deps: {
			stream: async () => makeAsyncStream([
				{ pcm: Buffer.alloc(100).toString('base64') },
				{ pcm: Buffer.alloc(100).toString('base64') },
				{ pcm: Buffer.alloc(100).toString('base64') },
			], {
				onDispose: () => { disposed += 1 },
				onReturn: () => { returned += 1 },
			}),
		},
	}
	const stream = await openReadAloudStream(bridge, { peer: 'p' }, {
		sessionId: 's1',
		messageId: 'm1',
		seq: 1,
		voice: 'stella',
		start: 0,
		end: 50,
	})
	const received = []
	for await (const frame of stream) {
		received.push(frame)
		if (frame.type === 'audio') {
			stream.dispose()
			break
		}
	}
	assert.equal(received.filter(f => f.type === 'audio').length, 1)
	assert.equal(disposed, 1)
	assert.ok(returned >= 1)
})

test('synthesizeReadAloudSegmentWav builds complete WAV and preserves DSH error codes', async () => {
	const pcm = Buffer.alloc(9600, 0x11)
	const bridge = {
		deps: {
			stream: async () => makeAsyncStream([{ pcm: pcm.toString('base64') }]),
		},
	}
	const result = await synthesizeReadAloudSegmentWav(bridge, { peer: 'p' }, {
		sessionId: 's1',
		messageId: 'm1',
		seq: 3,
		voice: 'stella',
		start: 0,
		end: 100,
	})
	assert.equal(result.mimeType, 'audio/wav')
	assert.equal(result.sampleRate, DEFAULT_SAMPLE_RATE)
	assert.equal(result.bytes, 44 + 9600)
	assert.equal(result.durationMs, 200)
	assert.equal(result.wavBuffer.toString('ascii', 0, 4), 'RIFF')
	assert.equal(result.wavBuffer.readUInt32LE(40), 9600)

	const stale = mapReadAloudError(Object.assign(new Error('range mismatch'), {
		code: 'readAloud/stale-plan',
		details: { reason: 'range-mismatch' },
	}))
	assert.equal(stale.code, 'readAloud/stale-plan')
	assert.deepEqual(stale.details, { reason: 'range-mismatch' })
})

test('validation rejects invalid arguments and malformed plans', () => {
	assert.throws(() => validatePlanArgs({ sessionId: '', messageId: 'm' }), /sessionId/)
	assert.throws(() => validateSynthesizeArgs({
		sessionId: 's', messageId: 'm', seq: -1, voice: 'stella', start: 0, end: 10,
	}), /seq/)
	assert.throws(() => validateSynthesizeArgs({
		sessionId: 's', messageId: 'm', seq: 1, voice: 'bad voice!', start: 0, end: 10,
	}), /voice/)
	assert.throws(() => validateSynthesizeArgs({
		sessionId: 's', messageId: 'm', seq: 1, voice: 'stella', start: 10, end: 5,
	}), /end/)
	assert.throws(() => normalizeReadingPlan({ seq: 1, segments: [{ start: 5, end: 2 }] }), /segment/)
	assert.deepEqual(normalizeReadAloudStatus({ state: 'sign-in-required' }), { state: 'sign-in-required' })
})
