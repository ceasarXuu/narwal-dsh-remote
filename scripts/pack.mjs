#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BOOTSTRAP_FILES } from '../runtime-updates.js'
import { buildClient } from './build-client.mjs'
import { checkArtifact } from './check-client.mjs'

const src = fileURLToPath(new URL('../', import.meta.url))
const dest = resolve(process.argv[2] ?? tmpdir())
const staging = mkdtempSync(join(tmpdir(), 'narwal-dsh-pack-'))
const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
const noiseDirectory = process.env.NARWAL_NOISE_DIR

function stageNoiseRuntime(directory) {
  if (!directory.trim()) throw new Error('NARWAL_NOISE_DIR must point to a built Narwal Noise Node runtime')
  const vendorPath = 'vendor/relay-crypto'
  mkdirSync(join(staging, vendorPath), { recursive: true })
  for (const file of ['index.mjs', 'node.mjs', 'narwal_noise.node']) {
    const input = resolve(directory, file)
    const asset = lstatSync(input, { throwIfNoEntry: false })
    if (!asset?.isFile() || !asset.size) {
      throw new Error(`Missing or invalid Narwal Noise runtime file: ${input}`)
    }
    const relative = `${vendorPath}/${file}`
    cpSync(input, join(staging, relative))
    pkg.files.push(relative)
  }
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url'
    const { loadNodeNoise } = await import(pathToFileURL(process.argv[1]).href)
    const { privateKey, publicKey } = loadNodeNoise().generateKeypair()
    if (![privateKey, publicKey].every(key => /^[0-9a-f]{64}$/.test(key))) {
      throw new Error('Invalid keypair from staged Narwal Noise runtime')
    }
  `, join(staging, vendorPath, 'node.mjs')], { stdio: 'inherit' })
  pkg.private = true
  delete pkg.publishConfig
  pkg.os = [process.platform]
  pkg.cpu = [process.arch]
}

try {
  const client = await buildClient()
  // A new vendored Host module must be shipped both in the tarball and in every overlay.
  const maidRuntime = readdirSync(join(src, 'maid/host')).filter(file => file.endsWith('.js'))
  for (const name of maidRuntime) {
    const file = `maid/host/${name}`
    if (!pkg.files.includes(file) || !pkg.narwalRuntime.files.includes(file) || BOOTSTRAP_FILES.includes(file)) {
      throw new Error(`Maid Host module must be packaged as overlay runtime: ${file}`)
    }
  }
  for (const file of pkg.files) {
    const output = join(staging, file)
    mkdirSync(dirname(output), { recursive: true })
    if (file === 'client.js') writeFileSync(output, client.source)
    else cpSync(join(src, file), output)
  }
  const clientPath = join(staging, 'client.js')
  await checkArtifact({ ...client, source: readFileSync(clientPath, 'utf8') })
  const releaseClient = await buildClient({ minify: true })
  writeFileSync(clientPath, releaseClient.source)
  await checkArtifact({ ...releaseClient, source: readFileSync(clientPath, 'utf8') })
  if (noiseDirectory !== undefined) stageNoiseRuntime(noiseDirectory)

  // Preserve module paths used by DSH and the host hot reloader.
  // 引导文件（入口、更新器、兼容表客户端、状态、客户端与 patch）不参与 overlay，
  // 必须随整包一起分发；这里的列表与 runtime-updates.js 的 BOOTSTRAP_FILES 保持一致。
  const runtimeFiles = [
    ...BOOTSTRAP_FILES.filter(file => !['client.js', 'cordis.patch.yml', 'package.json'].includes(file)),
    ...pkg.narwalRuntime.files,
  ]
  for (const file of runtimeFiles) {
    const output = join(staging, file)
    execFileSync('npm', [
      'exec', '--yes', '--registry=https://registry.npmjs.org', '--package=terser@5.51.2', '--',
      'terser', output, '--compress', '--mangle', '--comments', 'some', '--output', output,
    ], { stdio: 'inherit' })
    execFileSync(process.execPath, ['--check', output], { stdio: 'inherit' })
  }

  if (noiseDirectory === undefined) delete pkg.private
  delete pkg.scripts
  delete pkg.devDependencies
  writeFileSync(join(staging, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  mkdirSync(dest, { recursive: true })
  execFileSync('npm', ['pack', '--pack-destination', dest], {
    cwd: staging,
    stdio: 'inherit',
  })
} finally {
  rmSync(staging, { recursive: true, force: true })
}
