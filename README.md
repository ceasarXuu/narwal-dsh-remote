<p align="center"><img src="https://ceasarxuu.github.io/narwal-dsh-remote/narwal.png" width="112" height="112" alt="Narwal mascot"></p>

<h1 align="center">Narwal for DeepSeek Harness</h1>

<p align="center">Control DeepSeek Harness (macOS, Windows &amp; Linux) from iPhone, iPad, and Apple Watch — QR pairing without login, Noise XX E2EE Relay, Remote Terminal, Local Web preview, and APNs offline push.</p>

<p align="center">
  <a href="https://apps.apple.com/app/id6834545882?ct=github&amp;mt=8"><strong>Download iOS App (App Store)</strong></a> ·
  <a href="https://ceasarxuu.github.io/narwal-dsh-remote/">Website</a> ·
  <a href="https://www.npmjs.com/package/narwal-dsh-remote">npm</a> ·
  <a href="https://github.com/ceasarXuu/narwal-dsh-remote/blob/main/README.zh-CN.md">简体中文</a>
</p>

## Install and pair

You’ll need DeepSeek Harness (DSH, macOS, Windows, or Linux) on your desktop and the **Narwal** iOS app (<a href="https://apps.apple.com/app/id6834545882?ct=npm&amp;mt=8">App Store</a>). Connect over local Wi-Fi, Tailscale, or Noise XX end-to-end encrypted public Relay.

1. In DSH Desktop, go to **Settings → Plugins**, install `narwal-dsh-remote`, and restart DSH. For a CLI-managed profile, you can instead run:

   ```sh
   dsh plugin --profile <your-profile> add narwal-dsh-remote
   ```

2. On the desktop, open **Settings → Narwal** and create a pairing token.
3. Scan the pairing QR code or paste the pairing link into Narwal on your iPhone. To disconnect a device and invalidate its saved link, revoke its token in DSH.

Version 0.6.5 adds a version panel that checks for updates and guides the rest. Narwal shows the running version, keeps showing it even when the check cannot reach the network, and asks its published compatibility table for the newest verified version. When the table has no candidate, the panel says you are up to date; it never falls back to the npm `latest` tag. A candidate that only changes runtime files is offered as an in-place switch that starts the new bridge before dropping the old one and rolls back if it will not start. A candidate that changes the entry point, the client, or the updater needs a whole-package update, and the panel only tells you which version to install from DSH plugin settings. After DSH installs a package, restart DSH; when only the DSH interface is stale, refresh that interface instead. Automatic checks are on by default and can be paused in the panel or locked with the plugin's `autoUpdate` config. The plugin never installs anything on its own: automatic installation is left for a later release. Pairings are kept in the desktop's Narwal data directory.

## Connect over Tailscale

Use a Narwal iPhone build that supports Tailscale and the DSH plugin with the Noise runtime described below. Connect both devices to the same tailnet and allow the iPhone to reach the DSH host on the configured TCP port, `48317` by default. [Connect to devices in Tailscale](https://tailscale.com/docs/how-to/connect-to-devices)

In a CLI-managed profile, open `cordis.patch.yml` and find the `config` of the entry with `id: narwal-server`. Set `tailnetHost` to the desktop's Tailscale IPv4 address from `100.64.0.0/10` or to its full MagicDNS name, such as `desktop.my-tailnet.ts.net`, with IPv4 resolution. Restart DSH, then create and scan a new encrypted pairing QR code to save the address on the iPhone. [Tailscale IPv4 addresses](https://tailscale.com/docs/concepts/tailscale-ip-addresses) · [MagicDNS](https://tailscale.com/docs/features/magicdns)

The iPhone prefers the local Wi-Fi connection when available and can reach DSH over Tailscale when away. This path uses the same port and Narwal encryption as local connections. An empty `tailnetHost` keeps the feature off. For an invalid value, DSH logs a warning and leaves the address out of the pairing code.

## Build from source

Run these commands from a checkout of this repository:

```sh
npm run check
npm run pack -- /tmp
```

Install the resulting `narwal-dsh-remote-<version>.tgz` in your DSH profile to test a local build. See [publishing](https://github.com/ceasarXuu/narwal-dsh-remote/blob/main/CONTRIBUTING.md#publish-to-npm) for the release workflow.

### Private Relay build

On a machine with the same operating system and CPU architecture as the target DSH host, install Rust and build the Noise addon from a Narwal checkout. Pack the plugin into a separate directory for private builds.

```sh
cd /path/to/Narwal
bash packages/relay-crypto/scripts/build-node.sh
cd /path/to/narwal-dsh-remote
NARWAL_NOISE_DIR=/path/to/Narwal/packages/relay-crypto/dist/node npm run pack -- /tmp/narwal-relay-private
```

Install the archive in your DSH profile. The private archive bundles the native addon and bridge runtime for local distribution. The destination loads the addon directly from the installed package without setting `NARWAL_NOISE_DIR` or checking out Narwal. A private archive refuses to start if the addon cannot load. For other installs, use `relayV2.requireNative: true` to require encrypted transport; an explicitly set `NARWAL_NOISE_DIR` or `relayV2.noiseDirectory` also makes loading mandatory.

[Privacy policy](https://ceasarxuu.github.io/xuyutech-legal-docs/Products/Narwal/en/privacy.html) · [Terms of service](https://ceasarxuu.github.io/xuyutech-legal-docs/Products/Narwal/en/terms.html) · [MIT license](https://github.com/ceasarXuu/narwal-dsh-remote/blob/main/LICENSE)
