# Local Orbi Core

Orbi Core is a separate Rust executable shared by Python, Node.js (including TypeScript), and Go. It manages local browser processes, not page automation. Keep using the [public instance API](profiles.md#lifecycle). Do not pass an Orbi Core endpoint to Playwright; pass the browser instance's WebSocket endpoint.

## Setup

This checkout pins Core 0.2.1 for macOS (arm64 and x64), Linux (arm64 and x64) and Windows (x64). You do not need Rust for a normal installation. The SDK downloads Core on demand, not at import time. To preinstall and verify it from a Node.js checkout after `npm ci`:

```sh
node dist/cli/index.js core install
node dist/cli/index.js core status
```

### Optional local development build

To use your own Core instead, build from a trusted checkout with Rust 1.89 or newer. From the repository root:

```sh
cargo build --locked --manifest-path core/Cargo.toml
export ORBI_CORE_PATH="$PWD/core/target/debug/orbi-core"
node dist/cli/index.js core status   # after npm ci
```

On Windows use PowerShell after the same Cargo build:

```powershell
$env:ORBI_CORE_PATH = (Resolve-Path core/target/debug/orbi-core.exe).Path
node dist/cli/index.js core status
```

For a shared, per-user development installation, an alternative to setting the variable in every shell is:

```sh
cargo install --locked --debug --path core --root "$HOME/.orbibrowser/core/v1"
```

Use an absolute path to a trusted **Core** executable in `ORBI_CORE_PATH`. This is different from `ORBI_EXECUTABLE_PATH`, which identifies the **browser**. The explicit Core path wins. Node and Python source checkouts also recognize an adjacent Cargo build (debug, then release). All SDKs recognize the per-user install under `~/.orbibrowser/core/v1/bin`. Go applications do not look for executables relative to the machine where they were compiled. To guarantee the same selection across all three, set the explicit path.

A launch or reconnect requires Core. There is no direct browser fallback. An invalid explicit path, incompatible handshake or failed launch is an error; never retry a launch solely because a response was lost. Core has an independent build version. A running service with protocol 1 and resource capability 1 can stay in use after replacing a binary. For an incompatible service, finish owned work and let it idle out before restarting. Do not delete its lock file.

## Installation and upgrades

Published SDKs pin native binaries by architecture, byte count and SHA-256 in `contract/core.json` (mirrored in Go). With pins and no explicit override, the first connection that needs a binary downloads it from the distribution origin under `core/<version>/`. Use `orbi core install` to populate this cache before launching. The path includes the version and digest under `~/.orbibrowser/core/v1/`. Concurrent installers coordinate with an OS file lock and publish only after verification. The embedded pin is a bootstrap, not a ceiling for compatible updates. No download happens at import time. On a host without a matching pin, install a compatible local build or set `ORBI_CORE_PATH`; otherwise installation returns `CORE_NOT_INSTALLED`.

Release maintainers can run `python tools/core_manifest.py ARTIFACTS OUTPUT` with Python 3.11+ against the five final, separately tested binaries named `orbi-core-<host>` (Windows adds `.exe`). Check the generated file and update both copies only after verifying the hosted artifacts. The generator checks architecture and hashes, not code signing or runtime compatibility.

### Independent updates

A managed build embeds an Ed25519 **public** verification key. Development builds without this key and explicit `ORBI_CORE_PATH` installations are external: no signed update checks or managed switches. A managed Core checks the signed stable catalog on startup when due, then reevaluates the persisted deadline once a minute. A successful automatic check schedules the next one 24 hours later. Failure retries start at 15 minutes and cap at six hours. Nothing starts a stopped Core on a schedule.

New stable catalogs do not require periodic renewal. Previously issued catalogs still expire as signed. A client without prior state cannot identify a stale signed catalog by sequence alone. Core checks expiry, sequence, protocol, resource capability, native platform, size, SHA-256 and the candidate version. The catalog is a signed envelope, not a complete TUF deployment. No runtime key or arbitrary mirror is accepted. The runtime directory contains update.json and versions/<version>/<digest>/; do not edit these. An automatic update stages a candidate while clients keep using the running service. At the next cold start the bootstrap tries the candidate, commits after IPC bind and can fall back to the last compatible image. A revoked image cannot be selected using a catalog that withdraws it. Revocation does not terminate existing sessions or guarantee protection on machines that never acquired the catalog.

- `orbi core status`: show the process, managed task count, mode, next check, pending and previous versions.
- `orbi core check-update`: request an immediate catalog check.
- `orbi core install`: prefetch the SDK bootstrap. With a version argument, download and select a listed compatible build.
- `orbi core update`: verify and switch to a newer stable version.
- `orbi core rollback`: switch to the previous version if still listed. This is not a permanent pin.

Manual switches with managed browser tasks prompt on a terminal. Only an explicit y permits closing those tasks, including other terminals. No TTY, a changed task set, a stale review or a negative response does not authorize a shutdown. Detached browsers are not owned by the service. A manual switch requires a fresh signed catalog. Retry if a background check is busy.

Set ORBI_CORE_UPDATE_MODE to auto (default), manual (no automatic checks) or pinned (bootstrap only). ORBI_CORE_VERSION selects an exact already installed version and implies pinned mode. Configure before starting the shared service. Use separate ORBI_CORE_HOME directories for different policies. The SDK handshake requests protocol 1, resource capability 1 and minimum Core 0.2.0. A running incompatible service must drain before a new one starts.

## Lifetime and local transport

- Imports do not start Core. First launch, reconnect or `orbi core status` connects or starts it. Status is an active check and reports the service PID, build version and protocol. When several terminals start simultaneously, short-lived contenders may be spawned, but only the exclusive lock holder serves requests.
- The default runtime is `~/.orbibrowser/runtime/v1`. Use a short, absolute, private `ORBI_CORE_HOME` to isolate tests or separate desktop sessions. Different runtime directories mean different services. On Unix the directory must be owned by the caller with no group or other access. Use the same logged-in OS account and desktop session across clients. Do not run the service as an administrator.
- Unix uses a private domain socket; Windows uses a local named pipe. No TCP management listener, remote control, scheduled service or desktop app is required. The browser's own loopback CDP port remains sensitive.
- Protocol 1 uses length-prefixed UTF-8 JSON (little-endian u32, 1–262144 bytes). A connection starts with `core.hello`. It can check `core.status`, launch one instance, or perform a detached operation. Request IDs correlate replies. One live connection owns one ordinary launch. Closing it cancels a queued request or releases its browser. There is no operation to terminate an arbitrary PID.
- Four launch handshakes may run at a time. This is not a four-browser limit. Up to 256 client sessions are admitted. The native launch exchange has a 15-second deadline. Readiness checks run at 40 ms intervals during startup, not continuously for each running browser. Core validates the browser-selected port, loopback version response and browser PID. Last client gone and no pending owned work: idle shutdown after 30 seconds.
- Ordinary close releases the private Chromium pipe, waits for exit and escalates only against the owned child after a grace period. Core also waits on external exits. Temporary directories have a private ownership journal and a kernel marker; cleanup checks filesystem identities before recursive removal. On restart, recovery skips live or ambiguous owners and unknown directories. A Core crash can leave files until another start; missing ownership evidence may require manual review. There is no per-instance cleanup helper.
- Detached requires a named profile. Core does not own that browser's continued lifetime. Closing an automation client is not the same as closing the browser. Reconnect by name and call the SDK instance's close method, or close the browser normally. Discovery checks the kernel session record, active port, live WebSocket and process identity. A stale handle cannot close a replacement endpoint.

The SDK prepares options, resolves the exact kernel release and profile metadata, and obtains launch grants. Core handles launch-time kernel installation, target font synchronization and local GeoIP lookup (Python and Node). Explicit standalone installation and cache-management APIs are separate from the browser launch path. The long-lived service does not need the user's license key. A licensed launch forwards a single challenge to the requesting SDK and receives only the scoped grant. Do not log frames, session records or endpoints.

Resource calls use separate connections and do not occupy browser startup slots. Core combines identical in-flight requests, runs blocking operations off the IPC loop and sends progress events with the request ID before the final response. See [download progress](distribution.md#download-progress).

## Verification

After [setting up the SDKs](verification.md#reproduce), set the path as above and run:

```sh
cargo fmt --manifest-path core/Cargo.toml --check
cargo test --locked --manifest-path core/Cargo.toml
cargo build --locked --manifest-path core/Cargo.toml --bins --examples
node --test tests/core.test.mjs
(cd go && go test -race -count=1 -run TestCoreLifecycle ./...)
python -B tests/core_lifecycle.py --count 1000
```

The last command uses a private test runtime and a synthetic child, checks 20 independent SDK processes, protocol mismatch, client abandonment, startup failure, child death, repeated launches, reclamation and idle shutdown. The fixture is never installed as a browser. It does not measure Chromium memory usage.

For a compatible **development** kernel, configure `ORBI_EXECUTABLE_PATH` and a prepared font cache, then run `python -B tests/core_lifecycle.py --count 100 --real --parallel 4`. This adds real browser termination, abrupt loss of the isolated test Core, recovery and detached reconnection. Increase the optional parallel count (up to 50) only on a host with enough free memory. The script clears production license variables for its children. These tests do not certify production licensing or published downloads.

On Unix, run `python -B tests/core_bootstrap.py` and `python -B tests/core_resources.py` after building the SDKs and Core. These use loopback fixtures, not production credentials. On Linux, `python3 -B tests/core_soak.py --seconds 86400 --interval 60` uses a local dev kernel and cached fonts. It keeps one instance open, cycles a second, records Core PID, descriptors, threads and RSS, and checks idle shutdown. Treat only the final `passed` event and a zero exit status as completion.

## Routine checks and upgrades

- `orbi doctor` checks the local host, Core selection, system curl and executable override without starting a browser or sending credentials. It does not test the network or validate remote artifacts. `orbi core status` is an active probe. It returns the PID, build, protocol and metrics. Other clients are connections, not browser counts. Linux also reports RSS in KiB, threads and open file descriptors.
- Install a newer SDK through the package manager that owns your project. Once packages are published: `python -m pip install --upgrade orbibrowser`, `npm install orbibrowser@latest`, or `go get github.com/phantomlee404/orbibrowser/go@latest` followed by a rebuild. Pin an exact SDK version in production and retain your previous lockfile for rollback. For source checkouts, update the checkout and rebuild Core and the SDKs together.
- A compatible running Core can outlive an SDK upgrade. Use the Core commands above to switch; do not delete its lock. Switching does not downgrade a browser profile.
- Common error codes: `INCOMPATIBLE_CORE` means the IPC handshake is incompatible; `CORE_NOT_INSTALLED` means there is no installable pin or local Core; `RESOURCE_TIMEOUT` is a resource deadline; `CACHE_WRITE_FAILED` indicates a failed transfer write. Check free space and permissions before retrying. Do not retry ambiguous browser launches automatically.

For an isolated Linux churn test, run `python3 -B tests/core_soak.py --seconds 1800 --workers 4 --interval 0` in a short writable path. It holds one browser, repeatedly starts four others, checks cleanup, reports latency and verifies idle exit. A failed cycle aborts the test. This is not evidence of day-long stability. On Unix, `python3 -B tests/core_mixed.py --real` starts two clients per SDK and checks that all browser processes have the same Core parent. Both tests require a compatible local dev kernel and prepared font cache.
