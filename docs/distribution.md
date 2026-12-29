# Browser builds, fonts and CLI

The SDK checkout does not contain Chromium, font packs or a license. If you have an unpacked build, set `ORBI_EXECUTABLE_PATH` to the **executable**, not a ZIP or app directory. On macOS the executable is inside `OrbiBrowser.app/Contents/MacOS/OrbiBrowser`. Set the API key as described in [the quickstart](../README.md). The default service origin and optional override are explained in [Licensing](privacy.md#licensing). An explicit executable skips kernel selection but not license or font checks.

The CLI and all three SDKs match the operating system and CPU architecture **of the running SDK process**. A profile's target platform only affects the browsing environment, not the download. For example, an arm64 runtime on macOS downloads `mac-arm64` even for a Windows profile. A translated x64 runtime on the same machine downloads `mac-x64`.

| Native host | ZIP under `kernels/<five-part-version>/` |
| --- | --- |
| `darwin-arm64` | `OrbiBrowser-mac-arm64.zip` |
| `darwin-x64` | `OrbiBrowser-mac-x64.zip` |
| `win32-x64` | `OrbiBrowser-win-x64.zip` |
| `linux-x64` | `OrbiBrowser-linux-x64.zip` |
| `linux-arm64` | `OrbiBrowser-linux-arm64.zip` |

The SDK falls back to the legacy version-suffixed URL only on a 404 during migration. Preserve that published object for older clients. The SDK reads `https://download.orbibrowser.com/kernels/releases.json`, filters by native host and channel (default `stable`), then compares all five version components numerically, regardless of manifest order.

| Selector | Result |
| --- | --- |
| Omitted | Highest available major and newest patch for that host and channel. An existing profile stays on its recorded major. |
| `"159"` | Newest available 159 build, e.g. revision 10 beats revision 9. |
| `"159.0.8154.112.1"` | Exactly this build. No substitution if absent. |

## Standalone installation

Standalone installation returns the verified executable path. It does not launch the browser, request a license, or modify profile metadata. For the latest release, omit the selector in these examples:

- Python: `from orbibrowser import install_kernel`, then `install_kernel(browser_version="159")` or `install_kernel()`.
- TypeScript / JavaScript: `import { installKernel } from 'orbibrowser'`, then `await installKernel({ browserVersion: '159' })` or `await installKernel()`.
- Go: `exe, err := orbibrowser.InstallKernel(orbibrowser.KernelOptions{BrowserVersion: "159"})` or `exe, err := orbibrowser.InstallKernel()`.

Use `release_channel="preview"`, `releaseChannel: 'preview'` or `ReleaseChannel: "preview"` to opt into the separate preview channel. For local development, an absolute `ORBI_EXECUTABLE_PATH` skips managed selection at launch; don't combine it with a version or channel.

## Downloads and cache

For a slow connection, install the kernel explicitly before launching. The Python, Node.js and Go SDK installers allow up to one hour per ZIP transfer. They stop a stalled download after about two minutes (curl: below one byte per second; Go: no new body bytes). The time limit is not extended by progress. No automatic retries are performed. During a direct launch, Core 0.2.1 instead limits a kernel ZIP transfer to 600 seconds. To reuse a preinstalled build, launch with the same cache root, host architecture, channel and version.

The SDK checks the ZIP size and SHA-256, extracts to a temporary directory and verifies the main executable's path, permissions and SHA-256 before publishing the directory atomically. Linux requires `/usr/bin/curl` for Node.js and Python and `/usr/bin/unzip` for Node.js. Mac extraction uses `ditto` to preserve app framework links. All three SDKs recheck the main executable on reuse.

Cache location: `kernels/` under `ORBI_CACHE_ROOT`, or under `~/Library/Caches/OrbiBrowser` on macOS, `%LOCALAPPDATA%\OrbiBrowser\Cache` on Windows, or `$XDG_CACHE_HOME/OrbiBrowser` (default `~/.cache/OrbiBrowser`) on Linux. Installers normally retain the newest two patches per major plus the build being installed. An installed bundle is verified without taking the download lock. On a cache miss, one process downloads the bundle while the others wait and recheck it.

A trusted absolute `ORBI_RELEASE_MANIFEST` file takes precedence over the CDN and may point to alternate HTTPS archives or loopback HTTP fixtures. Treat it as executable input. Online manifests must use the exact versioned HTTPS paths above. Redirects are not followed. A network outage or HTTP 4xx/5xx can use a nonempty bundled manifest; malformed or empty online manifests never fall back. The SDK includes a snapshot of the release manifest. Only builds listed in that snapshot are available through this fallback. A managed installation requires a published entry or a trusted local manifest.

## Linux sandbox requirements

Run the browser as an ordinary user. On systems such as Ubuntu 24.04, AppArmor may restrict the user namespaces Chromium needs for its sandbox. A verified download can still exit before the SDK receives a debugging endpoint. Ask the administrator to check for an AppArmor denial for the browser at the time of the failure. An early exit alone is not enough to diagnose this.

If the host requires an application profile, have the administrator verify the release archive and executable against the published digests, install the entire bundle in a fixed, administrator-owned directory, and review a profile for that exact executable. Neither the binary nor its parent directories and libraries should be writable by ordinary users. Do not grant broad permissions to a user-writable cache, disable system protections or turn off the browser sandbox.

Set `ORBI_EXECUTABLE_PATH` to the absolute path of the installed executable. Do not combine this override with a kernel selector or channel. The administrator must manage kernel upgrades and review the profile if the executable path changes. The SDK does not install system policy.

See the [Ubuntu release notes](https://documentation.ubuntu.com/release-notes/24.04/) and the [Chromium sandbox notes](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md).

## Download progress

A launch waits for the selected kernel, target fonts and any required GeoIP database. It does not return a half-ready browser. Python blocks the calling thread, Go the calling goroutine, and Node.js keeps the launch promise pending. For Node.js, `await launch()` does not block the event loop.

Progress goes to **stderr**, never to the script's stdout. Core emits stage changes and refreshes long-running stages about every two seconds. Kernel and font transfers report percentages based on expected bytes; the font total covers only missing or changed files. GeoIP reports received bytes because its size is not pinned. The elapsed time starts with the resource call, not the entire launch. Quick cache hits normally produce no Core output. A transfer can finish between updates; `ready`, not a percentage, signals successful verification.

```text
[OrbiBrowser] Kernel: download 49% (2s)
[OrbiBrowser] Kernel: verify (3s)
[OrbiBrowser] Kernel: extract (3s)
[OrbiBrowser] Kernel: ready (3s)
[OrbiBrowser] Waiting for shared Fonts: download 50% (2s)
```

A failed foreground operation reports an error to the SDK caller. Each Core resource request has a separate 20-minute deadline; progress does not extend it. Individual HTTP transfers have shorter limits (kernel 600 seconds, font catalog 30 seconds, individual font 120 seconds, GeoIP 360 seconds). This is not a single timeout for the whole launch. If you redirect stderr to a file or run under a process supervisor, read that stream to see progress. Do not log complete request frames, URLs or local cache paths.

## Managed fonts

Without a managed profile font directory, SDK launches ensure the selected platform catalog and font files exist under `~/.orbibrowser/fonts` (`ORBI_FONT_ROOT` overrides the root for tests). The layout is `fonts/<windows|mac|android>/catalog` (gzip-compressed JSON) plus flat font files. Catalog and font objects download from `https://download.orbibrowser.com/fonts/<platform>/catalog` and `/objects/<sha256>` (`ORBI_FONT_BASE_URL` overrides the origin for staging or loopback tests).

Each launch fetches the latest catalog for the resolved target platform, including the saved platform when reopening a profile. Unchanged files are reused; missing or changed files are staged locally, checked for exact size and SHA-256, and then replace the old file. Removed entries are deleted after the new catalog is atomically published. `catalog` is written last, so a failed download never exposes a catalog pointing at missing files. A complete local pack remains usable offline; an absent or incomplete pack fails before launching the kernel. The kernel independently loads and verifies `~/.orbibrowser/fonts/<platform>/catalog`.

After the foreground font pack is ready, Core can silently prefetch the other platforms that have no local catalog. This can consume additional bandwidth and disk space. Set `ORBI_PREFETCH_FONTS=0` before launch to disable it. A failed prefetch does not fail the current launch. Selecting that platform later performs the normal full check.

## Concurrent launches and recovery

The Python, Node.js and Go SDKs share in-flight Core work for identical requests. Cache writers coordinate by bundle or platform via OS locks. Separate launches may still fetch manifest and catalog metadata. Use separate profiles or temporary sessions for concurrent browsers; each running browser needs a license slot.

On local filesystems the OS releases the lock when the owning process exits. The presence of a `.guard` file does not indicate ownership. Do not delete it to unlock a cache. Core retries transient network failures up to twice within the transfer deadline. Interrupted kernel and font downloads can resume from a content-specific partial file. The City database requires a strong ETag for range resume. If a server does not honor byte ranges, Core retries from the beginning. Only verified results are published. Standalone SDK installers and the separate Core bootstrap have their own transfer policies.

Upgrade all SDKs sharing a cache together. Older SDKs use a different locking scheme. A legacy kernel `.install-lock` directory can still require a wait of up to 15 minutes before reclamation; new installs do not create it.

## `orbi` CLI and upgrades

From the checkout root, run `npm ci` to build the package, then `npm install -g .` to install the `orbi` command. The CLI and Node.js SDK share a TypeScript implementation, but the CLI has a separate executable entry point and does not initialize Playwright.

```sh
orbi install                   # Latest native stable release
orbi doctor                   # Offline setup check (not a live license or browser test)
orbi core status              # Connects to or starts Core; JSON output
orbi cache list               # Local Core versions, kernels, font catalogs and City cache
orbi cache clean              # Preview prune candidates
orbi prefetch 159 --platform windows  # Prepare kernel and target fonts, without launching
orbi install 159               # Latest native stable patch on 159
orbi install 159.0.8154.112.1  # Exact build
orbi list                      # Local native cache, newest first; works offline
orbi upgrade                   # Ensure latest native stable; do not migrate profiles
orbi doctor                   # Offline setup check (not a live license or browser test)
orbi core status              # Connects to or starts Core; JSON output
orbi cache list               # Local Core versions, kernels, font catalogs and City cache
orbi cache clean              # Preview prune candidates
orbi prefetch 159 --platform windows  # Prepare kernel and target fonts, without launching
orbi install 159 --channel preview
orbi info work
orbi upgrade work --kernel 160
orbi fonts sync --platform windows
```

Before pruning, close all browsers (including detached sessions) and wait for Core to exit. Review `orbi cache clean` before using `orbi cache clean apply`. The explicit maintenance command keeps the two latest Core versions and the SDK pin, plus two kernel versions per major. Candidates must be at least 30 days old. Core binaries must match their digest; kernel bundles must carry the Core installation marker. Busy cache locks are skipped. Profiles, font packs and GeoIP data are outside its scope. A directory timestamp is not a record of last use. Older standalone installers may also enforce their existing retention rules at install time.

Only `orbi upgrade <profile> --kernel <major|version>` migrates a profile across major lines. Close the profile first. The command checks for a live session, installs and verifies the requested higher major, and updates `.orbi-environment.json` atomically without changing profile data or target platform. An incompatible launch or patch downgrade returns `ENV_KERNEL_MISMATCH`.

## Preparing a release manifest

Use final portable ZIPs, not installers. The offline tool accepts one or more of the five native targets. Supply the latest published manifest as `--manifest` so other hosts, channels and older major lines remain available. For a first release, start with `contract/releases.json`. Write to a new or empty directory:

```sh
python3 tools/release_manifest.py --channel stable --version 159.0.8154.112.1 \
  --manifest "$CURRENT_MANIFEST" --output-dir "$CANDIDATE" \
  --mac-arm64 "$INPUT/OrbiBrowser-mac-arm64.zip" \
  --mac-x64 "$INPUT/OrbiBrowser-mac-x64.zip" \
  --win-x64 "$INPUT/OrbiBrowser-win-x64.zip" \
  --linux-x64 "$INPUT/OrbiBrowser-linux-x64.zip" \
  --linux-arm64 "$INPUT/OrbiBrowser-linux-arm64.zip"
```

Timestamped build names (`OrbiBrowser-<label>-<five-part-version>-<YYYYMMDDhhmm>.zip`) also work without `--version`. The default executable paths are `OrbiBrowser.app/Contents/MacOS/OrbiBrowser`, `orbibrowser.exe` and `orbibrowser`. Override an entry with e.g. `--linux-x64-executable chrome`. Preserve the executable bits of Linux helpers. Use `--base-url` only for a private manifest.

The tool checks paths, file modes and SHA-256 digests. It writes only the supplied ZIPs under `kernels/<version>/` and a merged `kernels/releases.json`. Every release records `host`, `channel`, `version`, `url`, `bytes`, `sha256`, `executable` and `executableSha256`. Never replace a published ZIP at an existing URL: increase the revision if bytes change. Upload the new ZIPs first, verify them, then publish the manifest last. Keep the [bundled manifest](../contract/releases.json) and `go/releases.json` in sync when shipping a new SDK. The tool does not sign, upload or publish anything.
