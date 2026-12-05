// Run against a dedicated DSH web profile with the private archive already installed.
// Usage: node tests/helpers/packed-profile-smoke.mjs <profile-dir> <web-launch-log> <bridge-port>
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { phoneClient } from './noise-phone.mjs'

const [profile, log, port] = process.argv.slice(2)
assert.ok(profile && log && port)
const work = join(profile, 'maid', 'work.json')
const { sessionId } = JSON.parse(await readFile(work))
assert.ok(sessionId)
const launch = (await readFile(log, 'utf8')).match(/dsh web: (http[^\s]+)/)?.[1]
assert.ok(launch, 'DSH did not print an authenticated web launch URL')
const web = new URL(launch).origin
const bridge = `http://127.0.0.1:${port}`
const ws = `ws://127.0.0.1:${port}`
const maid = `${web}/plugin/maid`
const get = (url, options) => fetch(url, { signal: AbortSignal.timeout(4000), ...options })

assert.equal((await get(`${maid}/attention`)).status, 401)
const auth = await get(launch, { redirect: 'manual' })
assert.equal(auth.status, 303)
const cookie = auth.headers.getSetCookie()[0].split(';', 1)[0]
const headers = { cookie, origin: web, 'sec-fetch-site': 'same-origin' }
const attention = await get(`${maid}/attention`, { headers })
assert.equal(attention.status, 200)
assert.equal(attention.headers.get('x-dsh-maid-version'), '0.6.5')
assert.equal((await attention.json()).sessionId, sessionId)
console.log('DSH browser admission: unauthenticated 401, signed browser session 200, preserved Maid session and version header')

const stats = await get(`${bridge}/stats`).then(res => res.json())
assert.equal(stats.encryptedPairing, true)
const { loadNodeNoise } = await import(pathToFileURL(join(profile, 'node_modules/narwal-dsh-remote/vendor/relay-crypto/node.mjs')))
const noise = loadNodeNoise()
const pending = await get(`${bridge}/tokens`, {
	method: 'POST', headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ action: 'create', label: 'isolated smoke test', relay: null }),
}).then(res => res.json())
assert.ok(pending.id)
const { uri } = await get(`${bridge}/v2/pairing-uri?id=${pending.id}`).then(res => res.json())
const invitation = new URL(uri).searchParams
const pair = {
	phonePrivateKey: noise.generateKeypair().privateKey,
	desktopPublicKey: invitation.get('key'), secret: invitation.get('secret'),
}
const clients = []
const connect = (path, pattern) => {
	const client = phoneClient(noise, pair, pending.id, `${ws}/v2/${path}?id=${pending.id}`, pattern)
	clients.push(client)
	return client
}
const timeout = setTimeout(() => {
	console.error('Timed out waiting for packed-profile Noise RPC')
	process.exit(1)
}, 10_000)
try {
	const enrollment = connect('pair', 'pair')
	await enrollment.handshake()
	assert.equal((await enrollment.next()).type, 'paired')
	const client = connect('ws', 'session')
	await client.handshake()
	assert.equal((await client.next()).type, 'offer')
	client.send({ type: 'activate' })
	assert.equal((await client.next()).type, 'activated')
	assert.equal((await client.next()).payload.maidSessionId, sessionId)
	client.sendFrame({ id: 'i1', ns: 'narwal', method: 'setActive', args: { active: true, lazyAvatar: true } })
	assert.equal((await client.next()).value.active, true)
	client.sendFrame({ id: 'i2', ns: 'narwal', method: 'getMaid', args: {} })
	let reply
	do { reply = await client.next() } while (reply.id !== 'i2')
	assert.equal(reply.value.kind, 'ready')
	assert.equal(reply.value.sessionId, sessionId)
	client.sendFrame({ id: 'i3', ns: 'narwal', method: 'getMaidNotebook', args: {} })
	do { reply = await client.next() } while (reply.id !== 'i3')
	assert.equal(reply.ok, true)
	assert.ok(Array.isArray(reply.value.notes))
	assert.equal(JSON.parse(await readFile(work)).sessionId, sessionId)
	console.log('Built-in native loaded; Noise pairing, getMaid, and getMaidNotebook passed with the existing session')
} finally {
	clearTimeout(timeout)
	for (const client of clients) client.socket.terminate()
}
