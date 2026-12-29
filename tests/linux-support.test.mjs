import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
	escapeDesktopExecArg,
	escapeSystemdArg,
	escapeSystemdEnv,
	generateLinuxDesktopEntry,
	generateLinuxLauncherScript,
	generateLinuxSystemdUnit,
	getAutostartStatus,
	getLinuxAutostartPaths,
	installAutostart,
	installLinuxAutostart,
	LINUX_DESKTOP_ENTRY,
	LINUX_SYSTEMD_UNIT,
	resolveLinuxAutostartRuntime,
	uninstallAutostart,
	uninstallLinuxAutostart,
} from '../daemon/autostart.js'
import { NarwalDaemon } from '../daemon/daemon.js'
import {
	backfillLinuxGuiEnv,
	detectDshInstallation,
	launchDsh,
	probeDshProcess,
	resolveDshPathFromExecPath,
	sanitizeGuiLaunchEnv,
	stopDsh,
} from '../daemon/dsh-launcher.js'
import { defaultPidAlive, resolveDaemonPaths } from '../daemon/paths.js'
import { ensureLinuxTrayBinPermissions, resolveTarCommand } from '../daemon/plugin-updater.js'
import { buildSleepGuardCommand, createSleepGuard, isLinuxOnAcPower } from '../daemon/sleep-guard.js'
import { buildTrayLaunchSpec, hasLinuxDbusSession, resolveLinuxTrayBinary, resolveTrayAssets, startTrayAdapter } from '../daemon/tray.js'
import { detectOsDeviceName, parseLinuxPrettyHostname } from '../device-name.js'
import { linuxAbstractGuardSocketPath } from '../relay-lock.js'
import { discoverLinuxMountRoots, parseLinuxNetworkMountPoints, parseXdgUserDirs } from '../workspace-fs.js'

function withTempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'narwal-linux-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}

function makeFakeChild(pid = 7777) {
	const child = new EventEmitter()
	child.pid = pid
	child.killed = false
	child.signals = []
	child.stdinEnded = false
	child.stdin = {
		end: () => {
			child.stdinEnded = true
		},
	}
	child.stderr = new EventEmitter()
	child.stderr.setEncoding = () => {}
	child.unref = () => {}
	child.kill = (sig) => {
		child.killed = true
		child.signals.push(sig ?? 'DEFAULT')
	}
	queueMicrotask(() => child.emit('spawn'))
	return child
}

/* ---------------- Autostart (systemd user / XDG / AppImage) ---------------- */

test('linux autostart: paths, escaping, and direct systemd unit generation', () => {
	const paths = getLinuxAutostartPaths({
		home: '/home/tester',
		env: { XDG_CONFIG_HOME: '/home/tester/.custom-cfg' },
		daemonHome: '/home/tester/.dsh/narwal-server/daemon',
	})
	assert.equal(paths.servicePath, `/home/tester/.custom-cfg/systemd/user/${LINUX_SYSTEMD_UNIT}`)
	assert.equal(paths.desktopPath, `/home/tester/.custom-cfg/autostart/${LINUX_DESKTOP_ENTRY}`)
	assert.equal(paths.launcherScriptPath, '/home/tester/.dsh/narwal-server/daemon/narwal-daemon-start.sh')

	assert.equal(escapeSystemdArg('/opt/app 100%/bin"x'), '"/opt/app 100%%/bin\\"x"')
	assert.equal(escapeSystemdEnv('FOO=a%b\\c"d'), 'FOO=a%%b\\\\c\\"d')

	const unit = generateLinuxSystemdUnit({
		nodePath: '/usr/bin/node',
		cliPath: '/opt/narwal/daemon/cli.js',
		daemonHome: '/home/tester/.dsh/narwal-server/daemon',
		pathEnv: '/home/tester/.local/bin',
		extraEnv: { CUSTOM_FLAG: '100%' },
		env: {},
	})
	assert.match(unit, /\[Unit\]/)
	assert.match(unit, /After=network-online\.target graphical-session\.target/)
	assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/narwal\/daemon\/cli\.js" "start" "--foreground"/)
	assert.match(unit, /Restart=on-failure/)
	assert.match(unit, /RestartSec=10/)
	assert.match(unit, /Environment="PATH=\/home\/tester\/\.local\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin"/)
	assert.match(unit, /Environment="NARWAL_DAEMON_HOME=\/home\/tester\/\.dsh\/narwal-server\/daemon"/)
	assert.match(unit, /Environment="CUSTOM_FLAG=100%%"/)
	assert.match(unit, /WantedBy=default\.target/)
})

test('linux autostart: AppImage ephemeral /tmp/.mount_* uses persistent launcher wrapper', () => {
	const rt = resolveLinuxAutostartRuntime({
		nodePath: '/tmp/.mount_DSHabc/deepseek-harness',
		cliPath: '/home/tester/.dsh/plugin/daemon/cli.js',
		home: '/home/tester',
		env: { APPIMAGE: '/home/tester/Applications/DeepSeekHarness.AppImage' },
		daemonHome: '/home/tester/.dsh/narwal-server/daemon',
		exists: () => false,
	})
	assert.equal(rt.usesWrapper, true)
	assert.equal(rt.appImagePath, '/home/tester/Applications/DeepSeekHarness.AppImage')
	assert.equal(rt.execCommand, '/home/tester/.dsh/narwal-server/daemon/narwal-daemon-start.sh')
	assert.equal(rt.needsElectronRunAsNode, false)

	const script = generateLinuxLauncherScript({
		appImagePath: rt.appImagePath,
		cliPath: '/home/tester/.dsh/plugin/daemon/cli.js',
		daemonHome: '/home/tester/.dsh/narwal-server/daemon',
		home: '/home/tester',
	})
	assert.match(script, /^#!\/bin\/sh/m)
	assert.match(script, /export APPIMAGELAUNCHER_DISABLE=1/)
	assert.ok(script.indexOf('export APPIMAGELAUNCHER_DISABLE=1') < script.indexOf('"$APP_BIN" --version'))
	assert.match(script, /--appimage-mount/)
	assert.match(script, /setpriv --pdeathsig TERM/)
	assert.match(script, /ELECTRON_RUN_AS_NODE=1/)
	assert.match(script, /is_node24/)

	const unit = generateLinuxSystemdUnit({
		nodePath: '/tmp/.mount_DSHabc/deepseek-harness',
		cliPath: '/home/tester/.dsh/plugin/daemon/cli.js',
		home: '/home/tester',
		env: { APPIMAGE: '/home/tester/Applications/DeepSeekHarness.AppImage' },
		daemonHome: '/home/tester/.dsh/narwal-server/daemon',
	})
	assert.match(unit, /ExecStart="\/home\/tester\/\.dsh\/narwal-server\/daemon\/narwal-daemon-start\.sh"/)
	assert.doesNotMatch(unit, /\/tmp\/\.mount_/)
	assert.doesNotMatch(unit, /ELECTRON_RUN_AS_NODE=1/)

	const desktop = generateLinuxDesktopEntry({
		nodePath: '/usr/bin/node',
		cliPath: '/opt/narwal/cli.js',
		daemonHome: '/home/tester/.dsh/daemon',
		env: {},
	})
	assert.match(desktop, /\[Desktop Entry\]/)
	assert.match(desktop, /Type=Application/)
	assert.match(desktop, /Terminal=false/)
	assert.match(desktop, /Hidden=false/)
	assert.match(desktop, /X-GNOME-Autostart-enabled=true/)
	assert.match(desktop, /Exec="\/usr\/bin\/env" "NARWAL_DAEMON_HOME=\/home\/tester\/\.dsh\/daemon" "\/usr\/bin\/node"/)
})

test('linux autostart: install/uninstall/status for systemd (with dryRun, stale xdg cleanup) and xdg fallback', async (t) => {
	const root = withTempDir(t)
	const home = join(root, 'home')
	const daemonHome = join(root, 'daemon')
	const calls = []
	const fakeExec = (cmd, args, _opts, cb) => {
		calls.push([cmd, ...args])
		if (args.includes('is-enabled')) return cb(null, 'enabled\n', '')
		if (args.includes('is-active')) return cb(null, 'inactive\n', '')
		cb(null, '', '')
	}

	const dry = await installLinuxAutostart({
		home,
		env: {},
		daemonHome,
		nodePath: '/usr/bin/node',
		cliPath: '/opt/narwal/cli.js',
		mode: 'systemd',
		load: false,
		dryRun: true,
		runExecFile: fakeExec,
	})
	assert.equal(dry.ok, true)
	assert.equal(dry.dryRun, true)
	assert.equal(dry.mode, 'systemd')
	assert.equal(existsSync(dry.servicePath), false)
	assert.deepEqual(dry.commands, [
		['systemctl', '--user', 'daemon-reload'],
		['systemctl', '--user', 'enable', LINUX_SYSTEMD_UNIT],
	])

	// Pre-create stale XDG .desktop entry; installing systemd unit should remove it.
	mkdirSync(join(home, '.config', 'autostart'), { recursive: true })
	writeFileSync(dry.desktopPath, '[Desktop Entry]\nType=Application\n', 'utf8')

	const installed = await installAutostart({
		platform: 'linux',
		home,
		env: {},
		daemonHome,
		nodePath: '/tmp/.mount_DSH999/deepseek-harness',
		cliPath: '/opt/narwal/cli.js',
		mode: 'auto',
		load: false,
		runExecFile: fakeExec,
	})
	assert.equal(installed.ok, true)
	assert.equal(installed.mode, 'systemd')
	assert.equal(installed.loaded, false)
	assert.equal(existsSync(installed.servicePath), true)
	assert.equal(existsSync(installed.launcherScriptPath), true)
	assert.equal(existsSync(installed.desktopPath), false)
	if (process.platform !== 'win32') {
		assert.equal(statSync(installed.launcherScriptPath).mode & 0o777, 0o700)
	}
	assert.ok(calls.some(c => c.join(' ') === 'systemctl --user show-environment'))
	assert.ok(calls.some(c => c.join(' ') === `systemctl --user enable ${LINUX_SYSTEMD_UNIT}`))

	const status = await getAutostartStatus({ platform: 'linux', home, env: {}, daemonHome, runExecFile: fakeExec })
	assert.equal(status.installed, true)
	assert.equal(status.systemdInstalled, true)
	assert.equal(status.systemdEnabled, true)
	assert.equal(status.loaded, false)
	assert.equal(status.mode, 'systemd')

	const uninstalled = await uninstallAutostart({ platform: 'linux', home, env: {}, daemonHome, unload: false, runExecFile: fakeExec })
	assert.equal(uninstalled.ok, true)
	assert.equal(uninstalled.removedService, true)
	assert.equal(uninstalled.removedLauncher, true)
	assert.equal(existsSync(installed.servicePath), false)
	assert.equal(existsSync(installed.launcherScriptPath), false)

	// XDG fallback when systemctl --user show-environment fails
	const failExec = (_cmd, _args, _opts, cb) => cb(new Error('no systemd'))
	const xdgInstalled = await installLinuxAutostart({
		home,
		env: {},
		daemonHome,
		nodePath: '/usr/bin/node',
		cliPath: '/opt/narwal/cli.js',
		mode: 'auto',
		runExecFile: failExec,
	})
	assert.equal(xdgInstalled.mode, 'xdg')
	assert.equal(existsSync(xdgInstalled.desktopPath), true)
	const xdgStatus = await getAutostartStatus({ platform: 'linux', home, env: {}, daemonHome, runExecFile: failExec })
	assert.equal(xdgStatus.installed, true)
	assert.equal(xdgStatus.desktopInstalled, true)
	assert.equal(xdgStatus.mode, 'xdg')

	// Hidden=true disables XDG autostart status
	writeFileSync(xdgInstalled.desktopPath, '[Desktop Entry]\nType=Application\nHidden=true\n', 'utf8')
	const hiddenStatus = await getAutostartStatus({ platform: 'linux', home, env: {}, daemonHome, runExecFile: failExec })
	assert.equal(hiddenStatus.desktopInstalled, false)
	assert.equal(hiddenStatus.installed, false)
	await uninstallLinuxAutostart({ home, env: {}, daemonHome, runExecFile: failExec })
})

test('linux autostart: strips CR/LF/NUL injection chars and skips invalid extraEnv keys', () => {
	assert.equal(escapeSystemdArg('/opt/bin\r\nExecStart=/evil\0x'), '"/opt/binExecStart=/evilx"')
	assert.equal(escapeSystemdEnv('FOO=bar\r\nRestart=always\0baz'), 'FOO=barRestart=alwaysbaz')
	assert.equal(escapeDesktopExecArg('/opt/bin\r\nHidden=true\0`id`$HOME'), '"/opt/binHidden=true\\`id\\`\\$HOME"')

	const badExtraEnv = {
		VALID_KEY: 'ok\nInjected=1',
		'BAD-KEY': 'nope',
		'BAD\nExecStart=/evil': 'nope',
		'1INVALID': 'nope',
		'': 'nope',
	}
	const unit = generateLinuxSystemdUnit({
		nodePath: '/usr/bin/node',
		cliPath: '/opt/narwal/cli.js',
		daemonHome: '/home/tester/.dsh/daemon',
		extraEnv: badExtraEnv,
		env: {},
	})
	assert.match(unit, /Environment="VALID_KEY=okInjected=1"/)
	assert.doesNotMatch(unit, /BAD-KEY|BAD\n|1INVALID|Injected=1\n/)
	assert.equal((unit.match(/^ExecStart=/gm) || []).length, 1)

	const desktop = generateLinuxDesktopEntry({
		nodePath: '/usr/bin/node',
		cliPath: '/opt/narwal/cli.js',
		daemonHome: '/home/tester/.dsh/daemon',
		extraEnv: badExtraEnv,
		env: {},
	})
	assert.match(desktop, /"VALID_KEY=okInjected=1"/)
	assert.doesNotMatch(desktop, /BAD-KEY|1INVALID|Hidden=true/)
	assert.equal((desktop.match(/^Exec=/gm) || []).length, 1)
})

test('linux autostart: exports APPIMAGE on --appimage-mount fallback and persists explicit appImagePath', async (t) => {
	const root = withTempDir(t)
	const home = join(root, 'home')
	const daemonHome = join(root, 'daemon')
	const customAppImage = '/opt/custom/DeepSeek-Harness.AppImage'

	const rt = resolveLinuxAutostartRuntime({
		nodePath: '/tmp/.mount_DSHabc/deepseek-harness',
		cliPath: '/opt/narwal/cli.js',
		home,
		daemonHome,
		appImagePath: customAppImage,
		env: { APPIMAGE: '/other/ignored.AppImage' },
	})
	assert.equal(rt.usesWrapper, true)
	assert.equal(rt.appImagePath, customAppImage)

	// Ephemeral explicit path is ignored in favor of non-ephemeral env.APPIMAGE
	const rtFallback = resolveLinuxAutostartRuntime({
		nodePath: '/tmp/.mount_DSHabc/deepseek-harness',
		cliPath: '/opt/narwal/cli.js',
		home,
		daemonHome,
		appImagePath: '/tmp/.mount_stale/deepseek-harness',
		env: { APPIMAGE: customAppImage },
	})
	assert.equal(rtFallback.appImagePath, customAppImage)

	// When both explicit and env.APPIMAGE are missing/ephemeral, falls back to official launch symlink path
	const rtDefault = resolveLinuxAutostartRuntime({
		nodePath: '/tmp/.mount_DSHabc/deepseek-harness',
		cliPath: '/opt/narwal/cli.js',
		home,
		daemonHome,
		env: {},
	})
	assert.equal(rtDefault.appImagePath, `${home}/.local/share/deepseek-harness/launch`)

	const script = generateLinuxLauncherScript({
		appImagePath: customAppImage,
		cliPath: '/opt/narwal/cli.js',
		daemonHome,
		home,
	})
	assert.match(script, /APPIMAGE="\$APP_BIN" ELECTRON_RUN_AS_NODE=1 "\$MOUNT_DIR\/deepseek-harness" "\$CLI_PATH" start --foreground/)

	const dry = await installLinuxAutostart({
		home,
		env: {},
		daemonHome,
		nodePath: '/tmp/.mount_DSHabc/deepseek-harness',
		cliPath: '/opt/narwal/cli.js',
		appImagePath: customAppImage,
		mode: 'systemd',
		dryRun: true,
		runExecFile: (_c, _a, _o, cb) => cb(null, '', ''),
	})
	assert.equal(dry.ok, true)
	assert.match(dry.launcherScriptContent, /APPIMAGE_PRIMARY='\/opt\/custom\/DeepSeek-Harness\.AppImage'/)
})

test('linux autostart: CLI uninstall passes daemonHome and removes launcher wrapper script', (t) => {
	const root = withTempDir(t)
	const home = join(root, 'home')
	const xdgConfigHome = join(home, '.config')
	const daemonHome = join(root, 'custom-daemon')
	const servicePath = join(xdgConfigHome, 'systemd', 'user', LINUX_SYSTEMD_UNIT)
	const launcherPath = join(daemonHome, 'narwal-daemon-start.sh')
	const cliPath = fileURLToPath(new URL('../daemon/cli.js', import.meta.url))

	mkdirSync(join(xdgConfigHome, 'systemd', 'user'), { recursive: true })
	mkdirSync(daemonHome, { recursive: true })
	writeFileSync(servicePath, '[Unit]\nDescription=test\n', 'utf8')
	writeFileSync(launcherPath, '#!/bin/sh\n', { encoding: 'utf8', mode: 0o700 })

	const out = execFileSync(process.execPath, [
		'--input-type=module',
		'-e',
		`Object.defineProperty(process, 'platform', { value: 'linux' }); process.argv = [process.argv[0], ${JSON.stringify(cliPath)}, 'uninstall', '--json']; await import(${JSON.stringify(new URL('../daemon/cli.js', import.meta.url).href)});`,
	], {
		env: {
			...process.env,
			HOME: home,
			XDG_CONFIG_HOME: xdgConfigHome,
			NARWAL_PROFILE_HOME: root,
			NARWAL_DAEMON_HOME: daemonHome,
			PATH: '',
		},
		encoding: 'utf8',
	})
	const result = JSON.parse(out)
	assert.equal(result.ok, true)
	assert.equal(result.platform, 'linux')
	assert.equal(result.launcherScriptPath.replaceAll('\\', '/'), launcherPath.replaceAll('\\', '/'))
	assert.equal(result.removedLauncher, true)
	assert.equal(existsSync(launcherPath), false)
	assert.equal(existsSync(servicePath), false)
})

/* ---------------- Launcher (9-tier detection, env sanitize, /proc probe, stopDsh) ---------------- */

test('linux launcher: resolveDshPathFromExecPath and 9-tier detectDshInstallation', (t) => {
	const root = withTempDir(t)
	assert.equal(resolveDshPathFromExecPath('/tmp/.mount_xyz/deepseek-harness', 'linux'), null)
	assert.equal(
		resolveDshPathFromExecPath('/tmp/.mount_xyz/deepseek-harness', 'linux', { appImage: '/opt/DSH.AppImage' }),
		'/opt/DSH.AppImage',
	)
	assert.equal(resolveDshPathFromExecPath('/usr/bin/node', 'linux'), null)
	assert.equal(resolveDshPathFromExecPath('/opt/DeepSeek Harness/deepseek-harness', 'linux'), '/opt/DeepSeek Harness/deepseek-harness')
	assert.equal(resolveDshPathFromExecPath('/usr/local/bin/dsh', 'linux'), '/usr/local/bin/dsh')

	const home = '/home/tester'
	const statusFile = join(root, 'status.json')
	writeFileSync(statusFile, JSON.stringify({
		execPath: '/tmp/.mount_xyz/deepseek-harness',
		appImage: '/home/tester/Apps/DSH.AppImage',
	}))

	// Tier 1: env.DSH_APP_PATH
	assert.equal(detectDshInstallation({
		platform: 'linux',
		home,
		env: { DSH_APP_PATH: '/custom/dsh' },
		exists: p => p === '/custom/dsh',
	}).source, 'env:DSH_APP_PATH')

	// Tier 2: persistedAppPath (rejects /tmp/.mount_*)
	assert.equal(detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		persistedAppPath: '/opt/DeepSeek.AppImage',
		exists: p => p === '/opt/DeepSeek.AppImage',
	}).source, 'persisted')
	assert.notEqual(detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		persistedAppPath: '/tmp/.mount_stale/deepseek-harness',
		exists: () => true,
	}).source, 'persisted')

	// Tier 3: statusFile appImage
	const t3 = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		statusFile,
		exists: p => p === '/home/tester/Apps/DSH.AppImage',
	})
	assert.equal(t3.source, 'status-file')
	assert.equal(t3.appPath, '/home/tester/Apps/DSH.AppImage')

	// Tier 4: env.APPIMAGE
	const t4 = detectDshInstallation({
		platform: 'linux',
		home,
		env: { APPIMAGE: '/home/tester/Downloads/DeepSeek-Harness-0.4.0.AppImage' },
		exists: p => p === '/home/tester/Downloads/DeepSeek-Harness-0.4.0.AppImage',
	})
	assert.equal(t4.source, 'env:APPIMAGE')

	// Tier 5: official symlink ~/.local/share/deepseek-harness/launch
	const launchLink = `${home}/.local/share/deepseek-harness/launch`
	const t5 = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		exists: p => p === launchLink,
		readdir: () => [],
	})
	assert.equal(t5.source, 'dsh-launch-symlink')
	assert.equal(t5.appPath, launchLink)

	// Tier 6: XDG .desktop entry (including /usr/bin/env KEY=VAL wrappers)
	const t6 = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		exists: p => p === '/opt/dsh/deepseek-harness',
		readdir: dir => dir === `${home}/.local/share/applications` ? ['deepseek-harness.desktop'] : [],
		readFile: () => '[Desktop Entry]\nName=DSH\nExec="/opt/dsh/deepseek-harness" %U\n',
	})
	assert.equal(t6.source, 'desktop-entry')
	assert.equal(t6.appPath, '/opt/dsh/deepseek-harness')

	const t6Env = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		exists: p => p === '/usr/bin/env' || p === '/opt/dsh/deepseek-harness',
		readdir: dir => dir === `${home}/.local/share/applications` ? ['deepseek-harness.desktop'] : [],
		readFile: () => '[Desktop Entry]\nName=DSH\nExec=/usr/bin/env FOO=bar BAR="a b" "/opt/dsh/deepseek-harness" %U\n',
	})
	assert.equal(t6Env.source, 'desktop-entry')
	assert.equal(t6Env.appPath, '/opt/dsh/deepseek-harness')

	const t6EnvOnly = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		exists: p => p === '/usr/bin/env',
		readdir: dir => dir === `${home}/.local/share/applications` ? ['deepseek-harness.desktop'] : [],
		readFile: () => '[Desktop Entry]\nName=DSH\nExec=/usr/bin/env FOO=bar\n',
	})
	assert.notEqual(t6EnvOnly.source, 'desktop-entry')

	// Tier 7: AppImage scan (newest mtime wins)
	const oldImg = `${home}/Applications/DeepSeek-Harness-0.3.0.AppImage`
	const newImg = `${home}/Applications/DeepSeek-Harness-0.4.0.AppImage`
	const t7 = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		exists: p => p === oldImg || p === newImg,
		readdir: dir => dir === `${home}/Applications` ? ['DeepSeek-Harness-0.3.0.AppImage', 'DeepSeek-Harness-0.4.0.AppImage'] : [],
		stat: p => ({ mtimeMs: p === newImg ? 2000 : 1000 }),
	})
	assert.equal(t7.source, 'appimage')
	assert.equal(t7.appPath, newImg)

	// Tier 8: system desktop binary
	const t8 = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		exists: p => p === '/opt/DeepSeek Harness/deepseek-harness',
		readdir: () => [],
	})
	assert.equal(t8.source, 'applications')

	// Tier 9: CLI fallback
	const t9 = detectDshInstallation({
		platform: 'linux',
		home,
		env: {},
		exists: p => p === '/usr/local/bin/dsh',
		readdir: () => [],
	})
	assert.equal(t9.source, 'path')
	assert.equal(t9.appPath, '/usr/local/bin/dsh')
})

test('linux launcher: sanitizeGuiLaunchEnv strips AppImage vars and backfills GUI env', () => {
	const clean = sanitizeGuiLaunchEnv({
		ELECTRON_RUN_AS_NODE: '1',
		APPDIR: '/tmp/.mount_123',
		APPIMAGE: '/home/tester/DSH.AppImage',
		ARGV0: 'DSH.AppImage',
		OWD: '/home/tester',
		LD_LIBRARY_PATH: '/tmp/.mount_123/usr/lib:/usr/lib/x86_64-linux-gnu',
		PATH: '/usr/bin',
	}, {
		platform: 'linux',
		fallbackGuiEnv: { DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-0' },
		uid: 1000,
		exists: p => p === '/run/user/1000' || p === '/run/user/1000/bus',
	})
	assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined)
	assert.equal(clean.APPDIR, undefined)
	assert.equal(clean.APPIMAGE, undefined)
	assert.equal(clean.ARGV0, undefined)
	assert.equal(clean.OWD, undefined)
	assert.equal(clean.LD_LIBRARY_PATH, '/usr/lib/x86_64-linux-gnu')
	assert.equal(clean.APPIMAGELAUNCHER_DISABLE, '1')
	assert.equal(clean.DISPLAY, ':1')
	assert.equal(clean.WAYLAND_DISPLAY, 'wayland-0')
	assert.equal(clean.XDG_RUNTIME_DIR, '/run/user/1000')
	assert.equal(clean.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus')

	const filled = backfillLinuxGuiEnv({ DISPLAY: ':0' }, { fallbackGuiEnv: { DISPLAY: ':9', XDG_SESSION_TYPE: 'wayland' }, exists: () => false, uid: null })
	assert.equal(filled.DISPLAY, ':0')
	assert.equal(filled.XDG_SESSION_TYPE, 'wayland')
})

test('linux launcher: /proc probe skips zombies, daemon, tray, appimagelauncher, Electron helpers', async () => {
	const procFs = {
		'100': { stat: '100 (deepseek-harnes) Z 1 1 1', cmdline: '/opt/dsh/deepseek-harness\0' },
		'101': { stat: '101 (appimagelaunche) S 1 1 1', cmdline: '/usr/bin/appimagelauncherd\0deepseek-harness\0' },
		'102': { stat: '102 (narwal-tray-lin) S 1 1 1', cmdline: '/home/tester/narwal-tray-linux-x64\0' },
		'103': { stat: '103 (deepseek-harnes) S 105 1 1', cmdline: '/opt/dsh/deepseek-harness\0--type=renderer\0' },
		'104': { stat: '104 (deepseek-harnes) S 105 1 1', cmdline: '/opt/dsh/deepseek-harness\0--type=gpu-process\0' },
		'105': { stat: '105 (deepseek-harnes) S 1 1 1', cmdline: '/tmp/.mount_abc/deepseek-harness\0--no-sandbox\0' },
	}
	const result = await probeDshProcess({
		platform: 'linux',
		selfPid: 9999,
		readdir: () => Object.keys(procFs),
		readFile: (filePath) => {
			const m = /^\/proc\/(\d+)\/(stat|cmdline)$/.exec(filePath)
			if (!m || !procFs[m[1]]) throw new Error('ENOENT')
			return procFs[m[1]][m[2]]
		},
	})
	assert.deepEqual(result, { running: true, pid: 105, source: 'proc' })
})

test('linux launcher: stopDsh probes when pid missing, handles ESRCH, and escalates to SIGKILL', async () => {
	const signals = []
	let alive = true
	const forced = await stopDsh({
		platform: 'linux',
		pid: null,
		probeProcess: async () => ({ running: true, pid: 4321, source: 'proc' }),
		killImpl: (pid, sig) => {
			signals.push([pid, sig])
			if (sig === 'SIGKILL') alive = false
		},
		isPidAlive: () => alive,
		timeoutMs: 100,
	})
	assert.equal(forced.ok, true)
	assert.equal(forced.forcedKill, true)
	assert.equal(forced.clean, false)
	assert.deepEqual(signals, [[4321, 'SIGTERM'], [4321, 'SIGKILL']])

	const gone = await stopDsh({
		platform: 'linux',
		pid: 5555,
		killImpl: () => {
			throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
		},
	})
	assert.deepEqual(gone, { ok: true, waited: false, clean: true })
})

/* ---------------- Paths zombie check, device-name, relay-lock, sleep-guard ---------------- */

test('linux paths: defaultPidAlive rejects zombie state Z', () => {
	const alive = defaultPidAlive(process.pid, {
		platform: 'linux',
		readFile: () => `${process.pid} (my proc) Z 1 1 1`,
	})
	assert.equal(alive, false)
	const running = defaultPidAlive(process.pid, {
		platform: 'linux',
		readFile: () => `${process.pid} (my proc) S 1 1 1`,
	})
	assert.equal(running, true)
})

test('linux device-name: parses /etc/machine-info PRETTY_HOSTNAME', async () => {
	assert.equal(parseLinuxPrettyHostname('# comment\nICON_NAME=computer\nPRETTY_HOSTNAME="Workstation Linux"\n'), 'Workstation Linux')
	assert.equal(parseLinuxPrettyHostname("PRETTY_HOSTNAME='Dev Box'\n"), 'Dev Box')
	const name = await detectOsDeviceName({
		platform: 'linux',
		getHostname: () => 'fallback-host',
		readFile: () => 'PRETTY_HOSTNAME="Studio Desktop"\n',
	})
	assert.equal(name, 'Studio Desktop')
})

test('linux relay-lock: abstract Unix domain socket guard path is deterministic and <= 108 bytes', () => {
	const p1 = linuxAbstractGuardSocketPath('/home/tester/.dsh/relay-v2/pairings.json.lock', 1000)
	const p2 = linuxAbstractGuardSocketPath('/home/tester/.dsh/relay-v2/pairings.json.lock', 1000)
	const p3 = linuxAbstractGuardSocketPath('/home/tester/.dsh/relay-v2/access-v1.json.lock', 1000)
	assert.equal(p1, p2)
	assert.notEqual(p1, p3)
	assert.equal(p1.startsWith('\0narwal-takeover-1000-'), true)
	assert.ok(Buffer.byteLength(p1, 'utf8') < 108)
})

test('linux sleep-guard: AC/battery detection and stdin-EOF inhibitor', () => {
	const desktop = isLinuxOnAcPower({
		readdir: () => [],
		readFile: () => '',
	})
	assert.equal(desktop, true)

	const laptopBattery = isLinuxOnAcPower({
		readdir: () => ['BAT0', 'AC'],
		readFile: (p) => {
			const norm = p.replaceAll('\\', '/')
			if (norm.endsWith('BAT0/type')) return 'Battery\n'
			if (norm.endsWith('AC/type')) return 'Mains\n'
			if (norm.endsWith('AC/online')) return '0\n'
			return ''
		},
	})
	assert.equal(laptopBattery, false)

	const laptopAc = isLinuxOnAcPower({
		readdir: () => ['BAT0', 'AC'],
		readFile: (p) => {
			const norm = p.replaceAll('\\', '/')
			if (norm.endsWith('BAT0/type')) return 'Battery\n'
			if (norm.endsWith('AC/type')) return 'Mains\n'
			if (norm.endsWith('AC/online')) return '1\n'
			return ''
		},
	})
	assert.equal(laptopAc, true)

	const cmd = buildSleepGuardCommand({
		platform: 'linux',
		exists: p => p === '/usr/bin/systemd-inhibit' || p === '/usr/bin/cat',
	})
	assert.equal(cmd.command, '/usr/bin/systemd-inhibit')
	assert.equal(cmd.bindStdinEof, true)
	assert.ok(cmd.args.includes('/usr/bin/cat'))

	let spawned = null
	let onAc = false
	const guard = createSleepGuard({
		platform: 'linux',
		enabled: true,
		acPowerCheck: () => onAc,
		acPollIntervalMs: 60_000,
		exists: p => p === '/usr/bin/systemd-inhibit' || p === '/usr/bin/cat',
		spawnImpl: (_c, _a, opts) => {
			spawned = makeFakeChild(9001)
			spawned.opts = opts
			return spawned
		},
	})
	assert.equal(guard.start().reason, 'on-battery')
	assert.equal(spawned, null)

	onAc = true
	assert.equal(guard.refresh().active, true)
	assert.deepEqual(spawned.opts.stdio, ['pipe', 'ignore', 'ignore'])

	onAc = false
	assert.equal(guard.refresh().reason, 'on-battery')
	assert.equal(spawned.stdinEnded, true)
	guard.stop()
})

test('linux sleep-guard: AC poll does not defeat maxRestarts circuit breaker', async () => {
	let spawnCount = 0
	let onAc = true
	const guard = createSleepGuard({
		platform: 'linux',
		enabled: true,
		maxRestarts: 2,
		restartDelayMs: 50,
		acPollIntervalMs: 100,
		acPowerCheck: () => onAc,
		exists: p => p === '/usr/bin/systemd-inhibit' || p === '/usr/bin/cat',
		spawnImpl: () => {
			spawnCount += 1
			const child = new EventEmitter()
			child.pid = 9100 + spawnCount
			child.stdin = { end: () => {} }
			child.unref = () => {}
			child.kill = () => {}
			queueMicrotask(() => child.emit('exit', 1, null))
			return child
		},
	})
	guard.start()
	// Wait long enough for initial + 2 retries + multiple 100ms AC poll ticks
	await new Promise(resolve => setTimeout(resolve, 480))
	assert.equal(spawnCount, 3)
	assert.equal(guard.snapshot().reason, 'exited')

	// Explicit refresh (wake) resets the breaker and allows a retry
	guard.refresh()
	assert.equal(spawnCount, 4)
	guard.stop()
})

/* ---------------- Tray Linux spec & headless mode ---------------- */

test('linux tray: resolves arch binaries, backfills DBus/GUI env, handles headless and chmod', async () => {
	const assets = resolveTrayAssets('/opt/narwal/daemon')
	assert.equal(resolveLinuxTrayBinary(assets, 'x64')?.replaceAll('\\', '/'), '/opt/narwal/daemon/bin/narwal-tray-linux-x64')
	assert.equal(resolveLinuxTrayBinary(assets, 'arm64')?.replaceAll('\\', '/'), '/opt/narwal/daemon/bin/narwal-tray-linux-arm64')
	assert.equal(resolveLinuxTrayBinary(assets, 's390x'), null)

	assert.equal(hasLinuxDbusSession({ env: {}, exists: () => false, uid: 1000 }), false)
	assert.equal(hasLinuxDbusSession({ env: {}, exists: p => p === '/run/user/1000/bus', uid: 1000 }), true)

	const spec = buildTrayLaunchSpec({
		platform: 'linux',
		arch: 'x64',
		ipcUrl: 'http://127.0.0.1:49000',
		ipcToken: 'tok',
		locale: 'zh',
		assets,
		fallbackGuiEnv: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
		hostEnv: {},
		uid: 1000,
		exists: p => p === assets.linuxBundledBinaryX64 || p === assets.png64 || p === '/run/user/1000/bus',
	})
	assert.equal(spec.command, assets.linuxBundledBinaryX64)
	assert.equal(spec.env.NARWAL_TRAY_ICON, assets.png64)
	assert.equal(spec.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus')
	assert.equal(spec.env.DISPLAY, ':0')

	const headless = await startTrayAdapter({
		platform: 'linux',
		ipcUrl: 'http://127.0.0.1:49000',
		ipcToken: 'tok',
		hostEnv: {},
		exists: () => false,
		uid: 1000,
	})
	assert.equal(headless.active, false)
	assert.equal(headless.reason, 'no-dbus-session')

	const chmodCalls = []
	let execReady = false
	const handle = await startTrayAdapter({
		platform: 'linux',
		arch: 'x64',
		ipcUrl: 'http://127.0.0.1:49000',
		ipcToken: 'tok',
		hostEnv: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
		exists: () => true,
		isExecutable: () => execReady,
		chmodImpl: (p, mode) => {
			chmodCalls.push([p, mode])
			execReady = true
		},
		spawnImpl: () => makeFakeChild(8888),
	})
	assert.equal(handle.active, true)
	assert.equal(chmodCalls.length, 1)
	assert.equal(chmodCalls[0][1], 0o755)
	await handle.stop()
})

/* ---------------- Plugin updater & workspace-fs ---------------- */

test('linux plugin-updater: prefers /usr/bin/tar and restores 0o755 on narwal-tray-linux-*', () => {
	assert.equal(resolveTarCommand('linux', {}, p => p === '/usr/bin/tar'), '/usr/bin/tar')
	assert.equal(resolveTarCommand('linux', {}, p => p === '/bin/tar'), '/bin/tar')
	assert.equal(resolveTarCommand('linux', {}, () => false), 'tar')

	const chmods = []
	const updated = ensureLinuxTrayBinPermissions('/pkg', {
		readdir: () => ['narwal-tray-linux-x64', 'narwal-tray-linux-arm64', 'narwal-tray-win32.exe'],
		chmod: (p, mode) => chmods.push([p, mode]),
	})
	assert.equal(updated.length, 2)
	assert.deepEqual(chmods.map(([p, mode]) => [p.replaceAll('\\', '/'), mode]), [
		['/pkg/daemon/bin/narwal-tray-linux-x64', 0o755],
		['/pkg/daemon/bin/narwal-tray-linux-arm64', 0o755],
	])
})

test('linux workspace-fs: parses XDG user-dirs and filters network mounts', async () => {
	const xdg = parseXdgUserDirs([
		'# comment',
		'XDG_DESKTOP_DIR="$HOME/桌面"',
		'XDG_DOCUMENTS_DIR="${HOME}/文档"',
	].join('\n'), '/home/tester')
	assert.deepEqual(xdg, { desktop: '/home/tester/桌面', documents: '/home/tester/文档' })

	const mounts = [
		'/dev/sda1 /media/tester/USB\\040Disk ext4 rw 0 0',
		'//server/share /mnt/nas cifs rw 0 0',
		'nas:/export /mnt/nfs nfs4 rw 0 0',
		'user@host:/dir /mnt/remote fuse.sshfs rw 0 0',
		'/dev/sdb1 /mnt/local_data ext4 rw 0 0',
	].join('\n')
	const netSet = parseLinuxNetworkMountPoints(mounts)
	assert.equal(netSet.has('/mnt/nas'), true)
	assert.equal(netSet.has('/mnt/nfs'), true)
	assert.equal(netSet.has('/mnt/remote'), true)
	assert.equal(netSet.has('/mnt/local_data'), false)

	const roots = await discoverLinuxMountRoots({
		username: 'tester',
		mountsContent: mounts,
		readdirImpl: async (dir) => {
			if (dir === '/media/tester') return [{ name: 'USB Disk', isDirectory: () => true, isSymbolicLink: () => false }]
			if (dir === '/mnt') return ['nas', 'nfs', 'remote', 'local_data'].map(name => ({ name, isDirectory: () => true, isSymbolicLink: () => false }))
			throw new Error('ENOENT')
		},
		statImpl: async () => ({ isDirectory: () => true }),
	})
	assert.deepEqual(roots.map(r => r.path), ['/media/tester/USB Disk', '/mnt/local_data'])
})

/* ---------------- Daemon Linux integration (guiEnv + load:false/unload:false) ---------------- */

test('linux daemon: syncs guiEnv + appImage and passes load:false/unload:false on toggle-autostart', async (t) => {
	const root = withTempDir(t)
	const paths = resolveDaemonPaths({ env: { NARWAL_PROFILE_HOME: root, NARWAL_DAEMON_HOME: join(root, 'daemon') } })
	mkdirSync(paths.pluginStatusDir, { recursive: true })
	writeFileSync(paths.pluginStatusFile, JSON.stringify({
		ok: true,
		pid: 1234,
		execPath: '/tmp/.mount_abc/deepseek-harness',
		appImage: '/home/tester/Apps/DSH.AppImage',
		guiEnv: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', IGNORED_KEY: 'nope' },
	}))

	const autostartCalls = []
	const daemon = new NarwalDaemon({
		paths,
		platform: 'linux',
		enableTray: false,
		enableStandby: false,
		enableSleepGuard: false,
		enableWakeWatchdog: false,
		enableAutoUpdateCheck: false,
		autostart: {
			getStatus: async () => ({ installed: false, loaded: false }),
			install: async (opts) => { autostartCalls.push(['install', opts]); return { ok: true } },
			uninstall: async (opts) => { autostartCalls.push(['uninstall', opts]); return { ok: true } },
		},
	})
	daemon.syncDiscoveredDshAppPath()
	assert.equal(daemon.dshAppPath, '/home/tester/Apps/DSH.AppImage')
	assert.deepEqual(daemon.guiEnv, { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })

	const saved = JSON.parse(readFileSync(paths.configFile, 'utf8'))
	assert.equal(saved.dshAppPath, '/home/tester/Apps/DSH.AppImage')
	assert.deepEqual(saved.guiEnv, { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })

	await daemon.handleAction('toggle-autostart', { enabled: true })
	await daemon.handleAction('toggle-autostart', { enabled: false })
	assert.equal(autostartCalls[0][0], 'install')
	assert.equal(autostartCalls[0][1].load, false)
	assert.equal(autostartCalls[0][1].appImagePath, '/home/tester/Apps/DSH.AppImage')
	assert.equal(autostartCalls[1][0], 'uninstall')
	assert.equal(autostartCalls[1][1].unload, false)

	// Confirm launchDsh also respects Linux env sanitization cleanly.
	let spawnedEnv = null
	const launched = await launchDsh({
		platform: 'linux',
		appPath: '/home/tester/Apps/DSH.AppImage',
		env: { ELECTRON_RUN_AS_NODE: '1', APPDIR: '/tmp/.mount_old', PATH: '/usr/bin' },
		fallbackGuiEnv: daemon.guiEnv,
		exists: p => p === '/home/tester/Apps/DSH.AppImage',
		spawnImpl: (_c, _a, opts) => {
			spawnedEnv = opts.env
			return makeFakeChild(6666)
		},
	})
	assert.equal(launched.ok, true)
	assert.equal(spawnedEnv.ELECTRON_RUN_AS_NODE, undefined)
	assert.equal(spawnedEnv.APPDIR, undefined)
	assert.equal(spawnedEnv.DISPLAY, ':0')
})
