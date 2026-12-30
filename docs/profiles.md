# Profiles and CDP clients

Use a named profile to retain local site data: `launch(profile="work")` in Python or `await launch({ profile: 'work' })` in Node.js. Use the browser's existing default context for stored data. A new incognito context has separate storage.

```python
from orbibrowser import launch
from playwright.sync_api import sync_playwright

with launch(profile="work") as instance, sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(instance.ws_endpoint)
    browser.contexts[0].new_page().goto("https://example.com")
```

A second process opening the same profile gets `PROFILE_BUSY`. Set the seed and stable options when creating the profile. Reopen by name without resending the seed or adding or changing stable options. Runtime settings can change on each launch.

Names are case-sensitive, normalized to NFC and limited to 128 UTF-8 bytes. They are names, not paths. The default roots are `~/Library/Application Support/OrbiBrowser/Profiles` on macOS and `%LOCALAPPDATA%\OrbiBrowser\Profiles` on Windows, and `~/.local/share/OrbiBrowser/Profiles` on Linux. Set `ORBI_PROFILE_ROOT` to an absolute private directory to override them (0700 on macOS and Linux).

Keep `.orbi-keys` with the profile root. A seed cannot recover encrypted data. Keys rely on user file permissions on macOS and additionally use DPAPI on Windows. This does not encrypt every file in the profile.

Each persistent user-data directory also contains `.orbi-environment.json`, managed by the local SDK:

```json
{"version":1,"targetPlatform":"windows","kernelVersion":"159.0.8154.112.1"}
```

It records the target platform used to choose fonts and the environment's major kernel line. New environments use the latest published kernel line by default, or a major line passed as `browser_version` / `browserVersion` (for example `"159"`). Existing environments follow the newest patch on their recorded major line unless you pin an exact compatible build. Passing a different major at launch fails with `ENV_KERNEL_MISMATCH` before any browser starts. Use a new profile for a different major. Persistent profiles cannot be downgraded.

## Independent CDP clients

The SDK does not initialize a framework. For this DrissionPage example, install `python -m pip install DrissionPage==4.1.1.4`.

```python
from DrissionPage import Chromium
from orbibrowser import launch

with launch(headless=False) as instance:
    browser = Chromium(instance.ws_endpoint)
    tab = browser.latest_tab
    tab.get("https://example.com")
    print(tab.title)
```

For Playwright on Node.js, install `playwright-core` in your own project.

```js
import { launch } from 'orbibrowser'
import { chromium } from 'playwright-core'

const instance = await launch()
try {
  const browser = await chromium.connectOverCDP(instance.wsEndpoint)
  const page = await browser.contexts()[0].newPage()
  await page.goto('https://example.com')
  await browser.close()
} finally {
  await instance.close()
}
```

Instances expose `pid`, `port`, `cdp_url` / `cdpUrl` and `ws_endpoint` / `wsEndpoint`. Playwright accepts `connect_over_cdp(instance.cdp_url)` or `connectOverCDP(instance.cdpUrl)`. Disconnecting the client leaves the browser running. `instance.close()` closes the whole browser.

The browser asks the OS for a random loopback port. Core checks the endpoint against `DevToolsActivePort` and `/json/version` before returning. The returned URLs point to the [Core gateway](core.md#managed-mode); `port` is the internal port, not a connection URL. Keep all endpoints private. By default the host's exit closes the browser.

### Detached sessions

`detached` requires a named profile. A second program can reconnect by name, including from another language. Do not use a Python `with` block or defer `Close()` in the launching program if the browser should outlive it.

```python
from orbibrowser import launch

instance = launch(profile="work", detached=True, headless=False)
# Exit this script without closing the instance.
```

```js
import { connect } from 'orbibrowser'

const instance = await connect('work')
// Use instance.wsEndpoint with a CDP client, then close the browser.
await instance.close()
```

For the reverse direction use `await launch({ profile: 'work', detached: true })` and `connect("work")`. Reconnection checks local profile records, endpoint files, the loopback service and the actual process ID. The browser publishes `.orbi-session` before the port. If the host exits after configuration, wait for the listener to start. Unsent startup pages aren't replayed. Don't edit session files to force reconnection.

## Lifecycle

[Orbi Core](core.md) creates a per-launch Unix socket or Windows named pipe before starting Chromium. The browser verifies the service process. Core checks a random token before sending launch data, then checks the process and request IDs in the receipt. The browser generates configuration in memory. The local handshake is separate from license verification. Do not log the normalized launch object or put it in profile metadata or command-line arguments.

With Core, a private connection owns each ordinary instance. Core reaps the browser and removes its verified temporary directory when the connection ends, including after an SDK crash. No per-browser cleanup program is required. Named profiles are never deleted by this path. A Playwright client disconnect does not release SDK ownership. Close the SDK instance explicitly and wait for completion.

| Operation | Python | Node.js | Go |
| --- | --- | --- | --- |
| Start | `launch()` | `await launch()` | `Launch()` |
| Reconnect to a running detached profile | `connect("work")` | `await connect("work")` | `Connect("work")` |
| Stop the browser | `instance.close()` | `await instance.close()` | `instance.Close()` |
| WebSocket endpoint | `ws_endpoint` | `wsEndpoint` | `WSEndpoint` |
| HTTP endpoint | `cdp_url` | `cdpUrl` | `CDPURL` |
| Process and port | `pid`, `port` | `pid`, `port` | `PID`, `Port` |
