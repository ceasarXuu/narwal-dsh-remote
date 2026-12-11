#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'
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
  const stageFile = (source, relative) => {
    const asset = lstatSync(source, { throwIfNoEntry: false })
    if (!asset?.isFile() || !asset.size) {
      throw new Error(`Missing or invalid Narwal Noise runtime file: ${source}`)
    }
    mkdirSync(dirname(join(staging, relative)), { recursive: true })
    cpSync(source, join(staging, relative))
    if (!pkg.files.includes(relative)) pkg.files.push(relative)
  }

  for (const file of ['index.mjs', 'node.mjs']) {
    stageFile(resolve(directory, file), `${vendorPath}/${file}`)
  }

  const prebuildsRoot = resolve(directory, 'prebuilds')
  const hasPrebuilds = lstatSync(prebuildsRoot, { throwIfNoEntry: false })?.isDirectory() === true
  let stagedCurrentPlatform = false

  if (hasPrebuilds) {
    const targets = readdirSync(prebuildsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    if (!targets.length) throw new Error(`No platform directories found under ${prebuildsRoot}`)
    for (const target of targets) {
      const relative = `${vendorPath}/prebuilds/${target}/narwal_noise.node`
      stageFile(join(prebuildsRoot, target, 'narwal_noise.node'), relative)
      if (target === `${process.platform}-${process.arch}`) stagedCurrentPlatform = true
    }
    // 多平台预构建同步进入 narwalRuntime.files，确保热更新 overlay 也能携带加密运行时。
    for (const file of ['index.mjs', 'node.mjs']) {
      const rel = `${vendorPath}/${file}`
      if (!pkg.narwalRuntime.files.includes(rel)) pkg.narwalRuntime.files.push(rel)
    }
    for (const target of targets) {
      const rel = `${vendorPath}/prebuilds/${target}/narwal_noise.node`
      if (!pkg.narwalRuntime.files.includes(rel)) pkg.narwalRuntime.files.push(rel)
    }
  } else {
    stageFile(resolve(directory, 'narwal_noise.node'), `${vendorPath}/narwal_noise.node`)
    stagedCurrentPlatform = true
  }

  if (stagedCurrentPlatform) {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url'
      const { loadNodeNoise } = await import(pathToFileURL(process.argv[1]).href)
      const { privateKey, publicKey } = loadNodeNoise().generateKeypair()
      if (![privateKey, publicKey].every(key => /^[0-9a-f]{64}$/.test(key))) {
        throw new Error('Invalid keypair from staged Narwal Noise runtime')
      }
    `, join(staging, vendorPath, 'node.mjs')], { stdio: 'inherit' })
  }

  // 多平台 prebuilds 面向公开 npm/GitHub 分发；仅旧单平台单文件布局保留私有包标记。
  if (!hasPrebuilds) {
    pkg.private = true
    delete pkg.publishConfig
    pkg.os = [process.platform]
    pkg.cpu = [process.arch]
  }
  return { hasPrebuilds }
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
    if (file.includes('*') || file.includes('?')) {
      throw new Error(`package.json files entry must be a concrete path, not a glob: ${file}`)
    }
    const sourcePath = join(src, file)
    const output = join(staging, file)
    mkdirSync(dirname(output), { recursive: true })
    if (file === 'client.js') {
      writeFileSync(output, client.source)
    } else {
      const stat = lstatSync(sourcePath)
      cpSync(sourcePath, output, stat.isDirectory() ? { recursive: true } : undefined)
    }
  }
  for (const file of pkg.narwalRuntime.files) {
    if (!existsSync(join(staging, file))) {
      throw new Error(`narwalRuntime.files entry missing from staged tarball: ${file}`)
    }
  }
  const clientPath = join(staging, 'client.js')
  await checkArtifact({ ...client, source: readFileSync(clientPath, 'utf8') })
  const releaseClient = await buildClient({ minify: true })
  writeFileSync(clientPath, releaseClient.source)
  await checkArtifact({ ...releaseClient, source: readFileSync(clientPath, 'utf8') })
  const stagedNoise = noiseDirectory !== undefined ? stageNoiseRuntime(noiseDirectory) : undefined

  // Preserve module paths used by DSH and the host hot reloader.
  // 引导文件（入口、更新器、兼容表客户端、状态、客户端与 patch）不参与 overlay，
  // 必须随整包一起分发；这里的列表与 runtime-updates.js 的 BOOTSTRAP_FILES 保持一致。
  const runtimeFiles = [
    ...BOOTSTRAP_FILES.filter(file => !['client.js', 'cordis.patch.yml', 'package.json'].includes(file)),
    ...pkg.narwalRuntime.files.filter(file => file.endsWith('.js') || file.endsWith('.mjs')),
  ]
  await Promise.all(runtimeFiles.map(async file => {
    const output = join(staging, file)
    const { code } = await transform(readFileSync(output, 'utf8'), {
      loader: 'js',
      format: 'esm',
      minify: true,
      legalComments: 'inline',
      sourcefile: file,
    })
    writeFileSync(output, code)
  }))

  if (noiseDirectory === undefined || stagedNoise?.hasPrebuilds) delete pkg.private
  delete pkg.scripts
  delete pkg.devDependencies
  writeFileSync(join(staging, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  mkdirSync(dest, { recursive: true })
  // Windows 上经 node.exe 直调 npm-cli.js、argv 数组传参，完全不经过 cmd.exe：
  // Node 24 无 shell spawn npm.cmd 会 EINVAL，shell:true 又不转义参数（空格会拆参）；
  // 字符串插值则让 dest 里的空格/&/% 被 shell 解释。找不到 CLI 时直接失败，不回退到 shell。
  if (process.platform === 'win32') {
    const dirs = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)]
    const candidates = dirs.flatMap(dir => [
      join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ])
    const npmCli = candidates.find(path => existsSync(path))
    if (!npmCli) throw new Error('npm CLI (npm-cli.js) not found next to the Node executable; refusing to fall back to a shell on Windows')
    execFileSync(process.execPath, [npmCli, 'pack', '--pack-destination', dest], {
      cwd: staging,
      stdio: 'inherit',
    })
  } else {
    execFileSync('npm', ['pack', '--pack-destination', dest], {
      cwd: staging,
      stdio: 'inherit',
    })
  }
} finally {
  rmSync(staging, { recursive: true, force: true })
}
