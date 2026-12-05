import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { externalModules, manifest, output, snapshot } from '../scripts/build-client.mjs'
import { verifyClient } from '../scripts/client-smoke.mjs'

test('the single client factory executes once and registers Narwal and Maid entries', async () => {
  await verifyClient(await readFile(output, 'utf8'), {
    id: manifest.name, externals: externalModules, maidVersion: snapshot.version,
  })
})
