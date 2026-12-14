import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { tempDir } from './updates-fixtures.mjs'

// Resolve the real Cordis of the required dsh-tools peer, including pnpm layouts.
const fromTools = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tools'))
export const { Context } = await import(pathToFileURL(fromTools.resolve('@deepseek-ai/cordis')).href)

// The bridge socket tests use real Cordis but do not start any Maid agents.
export async function maidHostFixture(t) {
	const dir = await tempDir(t, 'narwal-bridge-maid-')
	const ctx = new Context()
	const services = {
		profileContext: { dir }, webServer: { register: () => () => {} },
		connection: { createSharedFetchHandler: () => null }, typertGateway: {},
		agents: { list: () => [], get: () => undefined },
		workspaceRegistry: { list: () => [], get: () => undefined, archivedSessionIds: [] },
		sessions: { get: () => undefined, flush: async () => true },
		sessionController: {},
		sessionPersistence: { stat: async () => false },
		sessionQuery: {},
	}
	for (const [name, service] of Object.entries(services)) ctx.provide(name, service)
	return { ctx, config: {}, runtime: { version: '0.6.5', maid: {} } }
}
