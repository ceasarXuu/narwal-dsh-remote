#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const CRATE_DIR = join(ROOT, 'daemon', 'tray-linux')
const MANIFEST = join(CRATE_DIR, 'Cargo.toml')
const BIN_DIR = join(ROOT, 'daemon', 'bin')

const TARGETS = [
	{ name: 'x64', triple: 'x86_64-unknown-linux-musl', output: 'narwal-tray-linux-x64' },
	{ name: 'arm64', triple: 'aarch64-unknown-linux-musl', output: 'narwal-tray-linux-arm64' },
]

function parseTargetFilter(argv) {
	const flagIndex = argv.indexOf('--target')
	if (flagIndex === -1) return null
	return argv[flagIndex + 1] ?? null
}

if (process.platform !== 'linux') {
	console.error('scripts/build-tray-linux.mjs must run on Linux.')
	process.exit(1)
}

const filter = parseTargetFilter(process.argv.slice(2))
const selected = filter
	? TARGETS.filter(t => t.name === filter || t.triple === filter)
	: TARGETS

if (selected.length === 0) {
	console.error(`Unknown target filter: ${filter}. Expected one of: ${TARGETS.map(t => t.name).join(', ')}`)
	process.exit(2)
}

const installedTargets = execFileSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' })
	.split(/\r?\n/)
	.map(line => line.trim())
	.filter(Boolean)

function normalizePrefix(pathValue) {
	if (!pathValue) return ''
	const normalized = resolve(pathValue).replace(/\/+$/, '')
	return normalized === '/' ? '' : normalized
}

function buildRemapFlags(env) {
	const home = normalizePrefix(env.HOME || homedir())
	const cargoHome = normalizePrefix(env.CARGO_HOME || (home ? join(home, '.cargo') : ''))
	const rootDir = normalizePrefix(ROOT)

	const entries = new Map()
	const addPrefix = (from, to) => {
		const cleanFrom = normalizePrefix(from)
		if (cleanFrom) entries.set(cleanFrom, to)
	}

	// Order least-specific -> most-specific because rustc applies the last matching flag.
	addPrefix(home, '/build')
	addPrefix(cargoHome, '/cargo')
	addPrefix(rootDir, '/src')

	if (cargoHome) {
		const registrySrc = join(cargoHome, 'registry', 'src')
		if (existsSync(registrySrc)) {
			for (const entry of readdirSync(registrySrc, { withFileTypes: true })) {
				if (entry.isDirectory()) {
					addPrefix(join(registrySrc, entry.name), '/cargo/registry/src')
				}
			}
		}
	}

	return [...entries.entries()]
		.sort(([a], [b]) => a.length - b.length)
		.map(([from, to]) => `--remap-path-prefix=${from}=${to}`)
}

const remapFlags = buildRemapFlags(process.env)
const cargoEnv = {
	...process.env,
	CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: process.env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER || 'rust-lld',
	CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER: process.env.CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER || 'rust-lld',
}
if (process.env.CARGO_ENCODED_RUSTFLAGS !== undefined) {
	const existing = process.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean)
	cargoEnv.CARGO_ENCODED_RUSTFLAGS = [...existing, ...remapFlags].join('\x1f')
} else {
	const existing = (process.env.RUSTFLAGS || '').trim()
	cargoEnv.RUSTFLAGS = [existing, ...remapFlags].filter(Boolean).join(' ')
}

let builtCount = 0
for (const target of selected) {
	if (!installedTargets.includes(target.triple)) {
		console.warn(`Skipping ${target.triple}: target not installed via rustup.`)
		continue
	}
	// Avoid --locked failure if Cargo.lock hasn't been generated yet.
	const args = ['build', '--release', '--manifest-path', MANIFEST, '--target', target.triple]
	if (existsSync(join(CRATE_DIR, 'Cargo.lock'))) args.push('--locked')
	console.log(`Building ${target.triple}...`)
	execFileSync('cargo', args, { stdio: 'inherit', env: cargoEnv })
	const builtPath = join(CRATE_DIR, 'target', target.triple, 'release', 'narwal-tray-linux')
	if (!existsSync(builtPath)) {
		throw new Error(`Expected built binary not found: ${builtPath}`)
	}
	const outPath = join(BIN_DIR, target.output)
	mkdirSync(dirname(outPath), { recursive: true })
	copyFileSync(builtPath, outPath)
	chmodSync(outPath, 0o755)
	console.log(`Built ${outPath} (${statSync(outPath).size} bytes)`)
	builtCount += 1
}

if (builtCount === 0) {
	console.error('No targets were built. Install targets with: rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl')
	process.exit(1)
}
