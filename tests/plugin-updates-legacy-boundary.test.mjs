import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'

import { handlePanelRequest } from '../bridge-panel.js'
import { buildCompatSnapshot, detectDshVersion, hasOfficialPluginUpdates } from '../dsh-compat.js'
import { createPluginUpdates } from '../plugin-updates.js'
import { createUpdateScheduler } from '../update-scheduler.js'
import {
	OFFICIAL_PLUGIN_UPDATES_DSH_VERSION,
	comparePolicySemver,
	detectHostManagedUpdates,
} from '../update-policy.js'
import { tempDir } from './helpers/updates-fixtures.mjs'

test('update-policy boundary distinguishes legacy DSH (< 0.3.0-rc.1) from modern DSH', () => {
	assert.equal(OFFICIAL_PLUGIN_UPDATES_DSH_VERSION, '0.3.0-rc.1')
	assert.equal(comparePolicySemver('0.2.1-rc.5', '0.3.0-rc.1'), -1)
	assert.equal(comparePolicySemver('0.2.9', '0.3.0-rc.1'), -1)
	assert.equal(comparePolicySemver('0.3.0-rc.1', '0.3.0-rc.1'), 0)
	assert.equal(comparePolicySemver('0.3.0-rc.4', '0.3.0-rc.1'), 1)
	assert.equal(comparePolicySemver('0.3.0', '0.3.0-rc.1'), 1)

	assert.equal(detectHostManagedUpdates({ dshVersion: '0.2.2-rc.5' }), false)
	assert.equal(detectHostManagedUpdates({ dshVersion: '0.3.0-rc.1' }), true)
	assert.equal(detectHostManagedUpdates({ dshVersion: '0.3.0-rc.4' }), true)
	assert.equal(detectHostManagedUpdates({
		dshVersion: undefined,
		ctx: { get: k => (k === 'typertGateway' ? { hasMethod: m => m === 'pluginManager/updateBundle' } : undefined) },
	}), true)
	assert.equal(detectHostManagedUpdates({
		dshVersion: undefined,
		ctx: { get: () => undefined },
	}), false)
})

test('dsh-compat exposes officialPluginUpdates in compat snapshot consistently', () => {
	const modernCtx = {
		dshVersion: '0.3.0-rc.4',
		get: k => (k === 'connection' ? { createPeer: () => ({}) }
			: k === 'typertGateway' ? { invoke: async () => ({}), hasMethod: m => m === 'pluginManager/updateBundle' }
			: undefined),
	}
	const legacyCtx = {
		dshVersion: '0.2.2-rc.5',
		get: k => (k === 'connection' ? { createPeer: () => ({}) }
			: k === 'typertGateway' ? { invoke: async () => ({}), hasMethod: () => false }
			: undefined),
	}
	assert.equal(hasOfficialPluginUpdates(modernCtx), true)
	assert.equal(hasOfficialPluginUpdates(legacyCtx), false)
	assert.equal(buildCompatSnapshot({ ctx: modernCtx, pluginVersion: '0.6.9' }).officialPluginUpdates, true)
	assert.equal(buildCompatSnapshot({ ctx: legacyCtx, pluginVersion: '0.6.9' }).officialPluginUpdates, false)
})

test('hostManaged controller freezes self-updates without network fetches or update.json error writes', async t => {
	const dir = await tempDir(t)
	let fetched = 0
	const updates = createPluginUpdates({
		directory: dir,
		bundledVersion: '0.6.9',
		hostManaged: true,
		config: { autoUpdate: true },
		readManifest: () => JSON.stringify({ version: '0.6.9' }),
		fetcher: async () => {
			fetched += 1
			throw new Error('should not fetch')
		},
	})
	const snap = updates.snapshot()
	assert.equal(snap.status, 'host-managed')
	assert.equal(snap.hostManaged, true)
	assert.equal(snap.autoUpdate, false)
	assert.equal(snap.autoUpdateSource, 'host')
	assert.equal(snap.autoUpdateLocked, true)
	assert.equal(snap.errorCode, null)

	assert.equal(updates.reconcile().status, 'host-managed')
	assert.equal(updates.reportBoot({ rejected: '0.6.8', rolledBack: true }), null)
	assert.equal(await updates.check(true), null)
	assert.deepEqual(updates.setAuto(true), { ok: false, error: 'host-managed' })
	assert.deepEqual(await updates.requestApply(), { ok: false, status: 'host-managed', error: 'host-managed' })
	assert.equal(fetched, 0)
	assert.equal(existsSync(join(dir, 'update.json')), false)

	const scheduler = createUpdateScheduler({
		controller: updates,
		setTimer: () => { throw new Error('scheduler must not arm on host-managed DSH') },
	})
	assert.equal(scheduler.arm(), false)
	assert.equal(scheduler.sync(), false)
	assert.equal(scheduler.pending(), false)
})

test('HTTP /plugin-update answers cleanly in host-managed mode', async t => {
	const dir = await tempDir(t)
	const updates = createPluginUpdates({
		directory: dir,
		bundledVersion: '0.6.9',
		hostManaged: true,
		readManifest: () => JSON.stringify({ version: '0.6.9' }),
	})
	const bridge = {
		stopping: false,
		updates,
		log: { warn() {} },
		ctx: { get: () => undefined },
	}
	const server = createServer((req, res) => { void handlePanelRequest(bridge, req, res) })
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => server.close())
	const { port } = server.address()
	const base = `http://127.0.0.1:${port}/plugin-update`

	const getRes = await fetch(base)
	assert.equal(getRes.status, 200)
	const getBody = await getRes.json()
	assert.equal(getBody.status, 'host-managed')
	assert.equal(getBody.hostManaged, true)

	const checkRes = await fetch(base, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'check' }),
	})
	assert.equal(checkRes.status, 200)
	assert.equal((await checkRes.json()).status, 'host-managed')

	const autoRes = await fetch(base, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'set-auto', enabled: true }),
	})
	assert.equal(autoRes.status, 409)
	const autoBody = await autoRes.json()
	assert.equal(autoBody.error, 'host-managed')
	assert.equal(autoBody.state.status, 'host-managed')

	const applyRes = await fetch(base, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ action: 'apply' }),
	})
	assert.equal(applyRes.status, 409)
	const applyBody = await applyRes.json()
	assert.equal(applyBody.error, 'host-managed')
	assert.equal(applyBody.state.status, 'host-managed')
})

test('DSH_CLIENT_VERSION and gateway methods keep update controller and /stats compat in sync', () => {
	const prevClient = process.env.DSH_CLIENT_VERSION
	const prevDsh = process.env.DSH_VERSION
	try {
		process.env.DSH_CLIENT_VERSION = '0.3.0-rc.4'
		delete process.env.DSH_VERSION
		const emptyCtx = { get: () => undefined }
		assert.equal(detectDshVersion(emptyCtx), '0.3.0-rc.4')
		assert.equal(detectHostManagedUpdates({ ctx: emptyCtx }), true)
		assert.equal(hasOfficialPluginUpdates(emptyCtx), true)
	} finally {
		if (prevClient === undefined) delete process.env.DSH_CLIENT_VERSION
		else process.env.DSH_CLIENT_VERSION = prevClient
		if (prevDsh === undefined) delete process.env.DSH_VERSION
		else process.env.DSH_VERSION = prevDsh
	}

	const gatewayWithSetOnly = {
		invoke() {},
		hasMethod() { return false },
		methods: new Set(['pluginManager/updateBundle']),
	}
	const mixedCtx = {
		get: k => (k === 'typertGateway' ? gatewayWithSetOnly : k === 'connection' ? { createPeer: () => ({}) } : undefined),
	}
	assert.equal(detectHostManagedUpdates({ ctx: mixedCtx, dshVersion: '0.2.2-rc.5' }), true)
	assert.equal(hasOfficialPluginUpdates(mixedCtx, { dshVersion: '0.2.2-rc.5' }), true)
	assert.equal(
		buildCompatSnapshot({ ctx: mixedCtx, dshVersion: '0.2.2-rc.5', hostManagedUpdates: true, pluginVersion: '0.6.9' }).officialPluginUpdates,
		true,
	)
})
