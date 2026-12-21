#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SOURCE = join(ROOT, 'daemon', 'tray-windows.cs')
const ICON = join(ROOT, 'daemon', 'assets', 'narwal-tray.ico')
const OUTPUT = join(ROOT, 'daemon', 'bin', 'narwal-tray-win32.exe')

if (process.platform !== 'win32') {
	console.error('scripts/build-tray-windows.mjs must run on Windows (win32).')
	process.exit(1)
}

const fxDir = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319')
const csc = join(fxDir, 'csc.exe')
const wpfDir = join(fxDir, 'WPF')

if (!existsSync(csc)) {
	console.error(`Missing .NET Framework compiler: ${csc}`)
	process.exit(1)
}

const refs = [
	join(wpfDir, 'PresentationFramework.dll'),
	join(wpfDir, 'PresentationCore.dll'),
	join(wpfDir, 'WindowsBase.dll'),
	join(fxDir, 'System.Xaml.dll'),
	join(fxDir, 'System.Windows.Forms.dll'),
	join(fxDir, 'System.Drawing.dll'),
	join(fxDir, 'System.Net.Http.dll'),
	join(fxDir, 'System.Web.Extensions.dll'),
	join(fxDir, 'System.Management.dll'),
]

mkdirSync(dirname(OUTPUT), { recursive: true })

const args = [
	'/nologo',
	'/target:winexe',
	'/optimize+',
	'/platform:anycpu',
	`/out:${OUTPUT}`,
]
if (existsSync(ICON)) {
	args.push(`/win32icon:${ICON}`)
}
for (const ref of refs) {
	args.push(`/r:${ref}`)
}
args.push(SOURCE)

console.log(`Compiling native Windows helper -> ${OUTPUT}`)
execFileSync(csc, args, { stdio: 'inherit', windowsHide: true })
console.log(`Built ${OUTPUT} (${statSync(OUTPUT).size} bytes)`)
