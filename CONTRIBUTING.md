# Maintaining the DSH plugin

The source checkout watches `impl.js` for host logic changes. DSH's client HMR handles edits to `client.js`. Restart DSH after changing `index.js` or `cordis.patch.yml`.

## Publish to npm

Update the version in `package.json` on `main`. Run [Publish DSH plugin to npm](https://github.com/ceasarXuu/narwal-dsh-remote/actions/workflows/publish-dsh-npm.yml). The default run checks and packs the plugin. Select `publish` to send the checked archive to npm.

The package's npm Trusted Publisher uses owner `ceasarXuu`, repository `narwal-dsh-remote`, and workflow `publish-dsh-npm.yml`. Leave the environment blank and allow `npm publish`.

## Update checks and the version panel

Version 0.6.5 adds a version panel that checks for updates and guides the user. The plugin **never installs anything by itself**; automatic installation is left for a later release.

Installed packages ask `https://astropath.work/plugin-compat.json` first and take the newest version that table lists as compatible. The table is the release gate: when it answers but lists no candidate for `narwal-dsh-remote`, nothing is offered and npm `latest` is not consulted. Only a table that cannot be read at all — and no cached copy — falls back to the stable npm `latest` tag. Keep the table updated when publishing.

A candidate takes one of two paths:

- **Runtime switch** — when every changed file is inside `narwalRuntime.files` and `narwalRuntime.format` is unchanged. The verified files are staged under the Narwal data directory and the new runtime starts before the old one is dropped. If the new listener or its required capabilities do not come up, the previous runtime returns on its original port. This is the only path the panel can start, and only when the user clicks **Update now**.
- **Package update** — when `index.js`, `client.js`, the updater, `bootstrap-runtime.js`, `plugin-compat.js`, `update-state.js`, `update-scheduler.js`, the Cordis patch, `narwalRuntime.format`, dependencies, engines, or native files change. The panel reports the target version and asks the user to install it from DSH plugin settings; the plugin calls no installation API. After DSH installs the package, restart DSH.

`scripts/pack.mjs` stamps the release version into `client.js` with a `/*!@narwal-client-version*/` marker. That marker is part of the contract: terser renames the variable, so `runtime-updates.js` can only recognize the injected literal by the comment. Without it every cross-version release is classified as a whole-package update and the runtime overlay never happens.

`apply()` must await its first start. Cordis marks the plugin fiber active once `apply()` resolves, so a swallowed startup failure reports success for a bridge that never listened.

`node --test tests/` runs `tests/index.js`, which discovers every `*.test.mjs` in the directory, so a new test file needs no registry edit.

Keep `narwalRuntime.files` complete whenever the host adds runtime files, and never list a bootstrap file there. Bump `narwalRuntime.format` when the bootstrap contract changes (it is currently `3`; `0.6.5` raised it from `1` to `2` so older bootstraps force a whole-package update instead of silently loading only the host).

Set `autoUpdate: false` in the DSH plugin config to pause automatic checks. It only governs the periodic check, never an install: an explicit config value overrides the settings panel and disables its switch, and leaving it unset lets the panel decide, defaulting to on. Update state lives in `runtime/update.json` (`0600`, atomic writes) and the compatibility table cache in `runtime/compat-cache.json`.

Maid ships in Narwal and uses the same version panel and automatic-check setting. The legacy `GET /plugin/maid/plugin-update` is a read-only view of Narwal's update state; the old POST commands are no longer supported. Historical settings and data under the profile's `maid/` directory are left untouched. To package the native encrypted transport for a private desktop build, set `NARWAL_NOISE_DIR` to the built Noise runtime before running `npm run pack`.
