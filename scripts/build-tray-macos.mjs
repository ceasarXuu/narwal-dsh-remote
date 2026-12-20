#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SOURCE = join(ROOT, 'daemon', 'tray-macos.swift')
const OUTPUT = join(ROOT, 'daemon', 'bin', 'narwal-tray-darwin-universal')
const TARGETS = [
	{ name: 'arm64', triple: 'arm64-apple-macosx12.0' },
	{ name: 'x86_64', triple: 'x86_64-apple-macosx12.0' },
]

if (process.platform !== 'darwin') {
	console.error('scripts/build-tray-macos.mjs must run on macOS (darwin).')
	process.exit(1)
}

const workDir = mkdtempSync(join(tmpdir(), 'narwal-tray-build-'))
try {
	const slices = []
	for (const target of TARGETS) {
		const slicePath = join(workDir, `narwal-tray-${target.name}`)
		console.log(`Compiling ${target.triple}...`)
		execFileSync('swiftc', ['-O', '-target', target.triple, SOURCE, '-o', slicePath], {
			stdio: 'inherit',
		})
		slices.push(slicePath)
	}

	mkdirSync(dirname(OUTPUT), { recursive: true })
	console.log(`Merging universal binary -> ${OUTPUT}`)
	execFileSync('lipo', ['-create', ...slices, '-output', OUTPUT], {
		stdio: 'inherit',
	})

	console.log('Ad-hoc codesigning universal binary...')
	execFileSync('codesign', ['--force', '--sign', '-', OUTPUT], {
		stdio: 'inherit',
	})

	chmodSync(OUTPUT, 0o755)
	const info = execFileSync('lipo', ['-info', OUTPUT], { encoding: 'utf8' }).trim()
	console.log(info)
} finally {
	rmSync(workDir, { recursive: true, force: true })
}
