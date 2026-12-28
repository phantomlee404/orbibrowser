# Browser builds, fonts and CLI

The SDK checkout does not contain Chromium, font packs or a license. If you have an unpacked build, set `ORBI_EXECUTABLE_PATH` to the **executable**, not a ZIP or app directory. On macOS the executable is inside `OrbiBrowser.app/Contents/MacOS/OrbiBrowser`. Set the API key and service origin separately as described in [the quickstart](../README.md). An explicit executable skips kernel selection but not license or font checks.

The CLI and all three SDKs match the operating system and CPU architecture **of the running SDK process**. A profile's target platform only affects the browsing environment, not the download. For example, an arm64 runtime on macOS downloads `mac-arm64` even for a Windows profile. A translated x64 runtime on the same machine downloads `mac-x64`.

| Native host | ZIP under `kernels/<five-part-version>/` |
| --- | --- |
| `darwin-arm64` | `OrbiBrowser-mac-arm64.zip` |
| `darwin-x64` | `OrbiBrowser-mac-x64.zip` |
| `win32-x64` | `OrbiBrowser-win-x64.zip` |
| `linux-x64` | `OrbiBrowser-linux-x64.zip` |
| `linux-arm64` | `OrbiBrowser-linux-arm64.zip` |

The SDK reads `https://download.orbibrowser.com/kernels/releases-v1.json`, filters by native host and channel (default `stable`), then compares all five version components numerically, regardless of manifest order.

| Selector | Result |
| --- | --- |
| Omitted | Highest available major and newest patch for that host and channel. An existing profile stays on its recorded major. |
| `"159"` | Newest available 159 build, e.g. revision 10 beats revision 9. |
| `"159.0.8154.112.1"` | Exactly this build. No substitution if absent. |

Standalone installation returns the verified executable path. It does not launch the browser, request a license, or modify profile metadata. For the latest release, omit the selector in these examples:

- Python: `from orbibrowser import install_kernel`, then `install_kernel(browser_version="159")` or `install_kernel()`.
- TypeScript / JavaScript: `import { installKernel } from 'orbibrowser'`, then `await installKernel({ browserVersion: '159' })` or `await installKernel()`.
- Go: `exe, err := orbibrowser.InstallKernel(orbibrowser.KernelOptions{BrowserVersion: "159"})` or `exe, err := orbibrowser.InstallKernel()`.

Use `release_channel="preview"`, `releaseChannel: 'preview'` or `ReleaseChannel: "preview"` to opt into the separate preview channel. For local development, an absolute `ORBI_EXECUTABLE_PATH` skips managed selection at launch; don't combine it with a version or channel.

## Downloads and cache

The SDK checks the ZIP size and SHA-256, extracts to a temporary directory and verifies the main executable's path, permissions and SHA-256 before publishing the directory atomically. Linux requires `/usr/bin/curl` for Node.js and Python and `/usr/bin/unzip` for Node.js. Mac extraction uses `ditto` to preserve app framework links. All three SDKs recheck the main executable on reuse.

Cache location: `kernels/` under `ORBI_CACHE_ROOT`, or under `~/Library/Caches/OrbiBrowser` on macOS, `%LOCALAPPDATA%\OrbiBrowser\Cache` on Windows, or `$XDG_CACHE_HOME/OrbiBrowser` (default `~/.cache/OrbiBrowser`) on Linux. Installers normally retain the newest two patches per major plus the build being installed. An installed bundle is verified without taking the download lock. On a cache miss, one process downloads the bundle while the others wait and recheck it. Kernel downloads time out after 600 seconds.

A trusted absolute `ORBI_RELEASE_MANIFEST` file takes precedence over the CDN and may point to alternate HTTPS archives or loopback HTTP fixtures. Treat it as executable input. Online manifests must use the exact versioned HTTPS paths above. Redirects are not followed. A network outage or HTTP 4xx/5xx can use a nonempty bundled manifest; malformed or empty online manifests never fall back. The bundled development manifests are empty. A managed installation requires a published entry or a trusted local manifest.

## Download progress

The SDK reports kernel transfers, verification, extraction and target font downloads on stderr. Progress measures bytes in the missing files, not the entire catalog. Interactive terminals update in place; redirected output uses occasional lines. Catalog checks, cache hits and background work are silent. Foreground callers waiting for the same transfer report occasional shared progress, for example `Shared download: Android fonts 50%`.

## Managed fonts

Without a managed profile font directory, SDK launches ensure the selected platform catalog and font files exist under `~/.orbibrowser/fonts` (`ORBI_FONT_ROOT` overrides the root for tests). The layout is `fonts/<windows|mac|android>/catalog` (gzip-compressed JSON) plus flat font files. Catalog and font objects download from `https://download.orbibrowser.com/fonts/<platform>/catalog` and `/objects/<sha256>` (`ORBI_FONT_BASE_URL` overrides the origin for staging or loopback tests).

Each launch fetches the latest catalog for the resolved target platform, including the saved platform when reopening a profile. Unchanged files are reused; missing or changed files are staged locally, checked for exact size and SHA-256, and then replace the old file. Removed entries are deleted after the new catalog is atomically published. `catalog` is written last, so a failed download never exposes a catalog pointing at missing files. A complete local pack remains usable offline; an absent or incomplete pack fails before launching the kernel. The kernel independently loads and verifies `~/.orbibrowser/fonts/<platform>/catalog`.

After a successful launch, the SDK silently prefetches the other platforms that have no local catalog. This uses additional bandwidth and disk space. Set `ORBI_PREFETCH_FONTS=0` to disable it. Python and Node.js use a one-shot helper that can finish after the script exits. Go uses a goroutine that stops when the application exits. A failed prefetch does not affect the running browser. Selecting that platform later performs the normal full check.

## Concurrent launches and recovery

The Python, Node.js and Go SDKs coordinate by kernel bundle and font platform. When a font catalog exists, foreground launches can verify the pack concurrently under shared read locks. Only a missing or changed pack needs an exclusive writer. The writer rechecks the cache before downloading. Background workers skip busy platforms. Manifest and catalog requests can still occur per launch. Use separate profiles or temporary sessions for concurrent browsers; each running browser needs a license slot.

On local filesystems the OS releases the lock when the owning process exits or the system restarts. The next launch rechecks the cache and downloads incomplete payloads again, not from a byte offset. The presence of a `.guard` file does not indicate ownership. Do not delete it to unlock a cache.

Upgrade all SDKs sharing a cache together. Older SDKs use a different locking scheme. A legacy kernel `.install-lock` directory can still require a wait of up to 15 minutes before reclamation; new installs do not create it.

## `orbi` CLI and upgrades

From the checkout root, run `npm ci` to build the package, then `npm install -g .` to install the `orbi` command. The CLI and Node.js SDK share a TypeScript implementation, but the CLI has a separate executable entry point and does not initialize Playwright.

```sh
orbi install                   # Latest native stable release
orbi install 159               # Latest native stable patch on 159
orbi install 159.0.8154.112.1  # Exact build
orbi list                      # Local native cache, newest first; works offline
orbi upgrade                   # Ensure latest native stable; do not migrate profiles
orbi install 159 --channel preview
orbi info work
orbi upgrade work --kernel 160
orbi fonts sync --platform windows
```

Only `orbi upgrade <profile> --kernel <major|version>` migrates a profile across major lines. Close the profile first. The command checks for a live session, installs and verifies the requested higher major, and updates `.orbi-environment.json` atomically without changing profile data or target platform. An incompatible launch or patch downgrade returns `ENV_KERNEL_MISMATCH`.

## Preparing a release manifest

Use final portable ZIPs, not installers. The offline tool accepts one or more of the five native targets. Supply the latest published manifest as `--manifest` so other hosts, channels and older major lines remain available. For a first release, start with `contract/releases-v1.json`. Write to a new or empty directory:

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

The tool checks paths, file modes and SHA-256 digests. It writes only the supplied ZIPs under `kernels/<version>/` and a merged `kernels/releases-v1.json`. Every release records `host`, `channel`, `version`, `url`, `bytes`, `sha256`, `executable` and `executableSha256`. Never replace a published ZIP at an existing URL: increase the revision if bytes change. Upload the new ZIPs first, verify them, then publish the manifest last. Keep the [bundled manifest](../contract/releases-v1.json) and `go/releases-v1.json` in sync when shipping a new SDK. The tool does not sign, upload or publish anything.
