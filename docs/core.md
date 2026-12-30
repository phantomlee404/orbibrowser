# Orbi Core 0.3.0

One Rust executable, `orbi`, provides the CLI and runs the browser service. Python, Node.js and Go SDKs 0.2.0 return an **instance**. Pass its WebSocket URL to Playwright, Puppeteer or Rod to obtain the framework's browser object. Close the SDK instance when finished.

## Installation and upgrades

A published SDK installs the verified native executable on demand. It does not edit PATH. The optional official installer also runs `setup`. Do not install an npm CLI. Run the same binary from its full path until PATH is configured:

```sh
~/.orbibrowser/bin/orbi --help
~/.orbibrowser/bin/orbi setup
~/.orbibrowser/bin/orbi update
```

```powershell
& "$env:LOCALAPPDATA\OrbiBrowser\bin\orbi.exe" setup
```

Setup affects only the current user. On Unix it adds an idempotent shell entry with a backup of an existing regular file. On Windows it updates the user PATH. The binary is not duplicated under `~/.orbibrowser/runtime/v1`: that directory stores private IPC, temporary profiles, recovery and update state. Set `ORBI_CORE_HOME` to an absolute, private directory to isolate a service. A second service also needs a separate port.

- `orbi` or `orbi --help`: short help, no automatic startup. Use `orbi <command> --help` for details.
- `orbi status`, `orbi list`: query a running local service; listing omits CDP secrets.
- `orbi stop PID`: stop one attached instance. Close a detached browser through its named SDK handle.
- `orbi shutdown`: shut down an idle service. `orbi doctor` reports local installation details, not a live browser or license check.
- `orbi update --check`: refresh the signed catalog without staging an executable.
- `orbi update`: verify and activate an available release. Close detached sessions first. If attached tasks are active, inspect the count before confirming their termination in a terminal. A changed task set invalidates the review. Restart a persistent service explicitly.
- `orbi rollback`: restore the previous version if still listed, compatible and not revoked. This also requires a current signed catalog.

An installed release with a built-in update key checks in the background when due, at most once per 24 hours unless asked explicitly. After downtime the next service start performs the overdue check. There is no automatic activation. Once a newer signed version is known, each local launch prints a reminder on stderr. It suggests `orbi update` only when PATH resolves to this executable. Otherwise it shows both the full update command and setup. Non-interactive streams get plain text. Upgrade the language package separately using its package manager.

## Managed mode

No service configuration is needed. The first local call starts Core if necessary. SDKs share a private Unix socket or Windows named pipe. The CDP gateway listens on `127.0.0.1:9222`, not on every network interface. Keep that port free. With no remaining clients, routes or resource work, Managed exits after an idle interval of about 30 seconds.

Chromium selects a separate internal port for each browser. Core verifies the port file, browser WebSocket URL and process before registering a route. Use the complete returned `wsEndpoint` (for example `ws://127.0.0.1:9222/?port=<internal>&id=<capability>`) or the returned HTTP discovery base. A port number alone is insufficient. Do not print these URLs or store them in logs. There is no public browser directory.

A temporary instance is reclaimed on owner disconnect. A named instance keeps its data but has the same lifetime unless explicitly detached. A detached instance keeps a route alive. Reconnect by name after a service restart to obtain a fresh URL. See [profiles](profiles.md).

## Server mode

`orbi serve` stays up even when idle. Use a distinct runtime home when running alongside Managed. Without a token, a loopback server only provides local IPC management and the CDP gateway. For explicit SDK access, provision the browser executable and fonts on the **server**, set `ORBI_EXECUTABLE_PATH` to its absolute executable path, and provide the same high-entropy `ORBI_SERVER_TOKEN` (32–256 printable non-space ASCII characters) via a secret manager to the server and SDK. The service token is separate from the client's license key. One server is one trust domain: clients with the token can access its named profiles. Do not expose it to untrusted tenants.

```sh
# Loopback only; variables above must already be configured.
ORBI_CORE_HOME="$HOME/.orbibrowser/server" orbi serve --listen 127.0.0.1:9223
```

```python
from orbibrowser import launch
from playwright.sync_api import sync_playwright

with launch(core_url="tcp://127.0.0.1:9223") as instance, sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(instance.ws_endpoint)
    page = browser.contexts[0].new_page()
    page.set_content("<title>Ready</title>")
    assert page.title() == "Ready"
    browser.close()
```

Use `await launch({coreUrl: url})` in Node.js or `orbi.Launch(orbi.Options{CoreURL: url})` in Go. Reconnect with `connect("work", core_url=url)`, `await connect("work", url)` or `orbi.ConnectServer("work", url)`. Explicit clients do not bootstrap a local Core. Remote launches do not accept local browser selectors, extension paths or GeoIP resources.

Binding beyond loopback requires TLS, a token and a configured executable. For a trusted private network, use `orbi serve --listen 0.0.0.0:9333 --cert server.pem --key server.key` and `tls://browser.example.test:9333`. Restrict inbound connections to trusted clients. The certificate must match the SDK's hostname and be trusted by the SDK and the CDP client. `ORBI_SERVER_CA` provides a PEM trust file for SDK control connections; configure your automation client's trust separately.

For a future container deployment, bind `0.0.0.0:9223` with TLS inside the container and publish only `127.0.0.1:9223:9223` on the host. Use `tls://127.0.0.1:9223` with a certificate covering that IP. Mount server state separately from the host's Managed state. This repository does not ship a container image.

## Development and verification

This candidate deliberately contains no production bootstrap hashes. From the repository root, build the local executable and point the SDK at it:

```sh
cargo build --locked --manifest-path core/Cargo.toml --bins --examples
export ORBI_CORE_PATH="$PWD/core/target/debug/orbi"
"$ORBI_CORE_PATH" --help
```

On Windows use `$env:ORBI_CORE_PATH = (Resolve-Path core/target/debug/orbi.exe).Path`. Explicit binaries and builds without an update key are externally managed. See [verification](verification.md) for tests and [release order](releasing.md#native-core-release-order) for creating installer scripts and replacing the empty pins. Do not reuse hashes from a previous release.
