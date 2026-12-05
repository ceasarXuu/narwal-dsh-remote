import assert from 'node:assert/strict'
import test from 'node:test'

import { loadRelayV2 } from '../relay-v2.js'

const bridge = (config = {}) => ({ config, log: { info() {} } })

async function withEnv(value, run) {
	const previous = process.env.NARWAL_NOISE_DIR
	if (value === undefined) delete process.env.NARWAL_NOISE_DIR
	else process.env.NARWAL_NOISE_DIR = value
	try { await run() } finally {
		if (previous === undefined) delete process.env.NARWAL_NOISE_DIR
		else process.env.NARWAL_NOISE_DIR = previous
	}
}

// Presence, not truthiness: a set-but-empty path is a configuration error, not
// "unconfigured", so it must fail closed instead of silently going local-only.

test('an explicitly empty NARWAL_NOISE_DIR fails closed', async () => {
	await withEnv('', async () => {
		await assert.rejects(loadRelayV2(bridge(), '/nonexistent-noise'), /Encrypted transport requires a working Narwal Noise runtime/)
	})
})

test('a whitespace-only NARWAL_NOISE_DIR fails closed', async () => {
	await withEnv('   ', async () => {
		await assert.rejects(loadRelayV2(bridge(), '/nonexistent-noise'), /Encrypted transport requires a working Narwal Noise runtime/)
	})
})

test('an explicitly empty desktop noiseDirectory fails closed', async () => {
	await withEnv(undefined, async () => {
		await assert.rejects(
			loadRelayV2(bridge({ relayV2: { noiseDirectory: '' } }), '/nonexistent-noise'),
			/Encrypted transport requires a working Narwal Noise runtime/,
		)
	})
})

test('a local install without any Noise configuration stays optional', async () => {
	await withEnv(undefined, async () => {
		assert.equal(await loadRelayV2(bridge(), undefined), null)
	})
})
