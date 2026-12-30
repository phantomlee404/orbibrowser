# OrbiBrowser

Launch a local Chromium browser from **Python, TypeScript / JavaScript or Go**. Start with a clean profile, keep one by name, or reconnect from a different language using the same Chrome DevTools Protocol (CDP) endpoint.

SDKs 0.2.0 share [Orbi Core 0.3.0](docs/core.md). The Rust executable is both the runtime and the CLI. Use the default local service or connect to a trusted server. **Source candidate:** [build Core locally](docs/core.md#development-and-verification) before following the examples. Automatic downloads require the final release pins.

## Install a release

For a published release, choose **one** of the commands below. The Python and Node.js examples use Playwright; the Go example uses Rod. Run the Go command inside a Go module.

| Runtime | Install from the registry |
| --- | --- |
| Python 3.10+ | `python -m pip install orbibrowser playwright` |
| Node.js 22+ | `npm install orbibrowser playwright-core` |
| Go 1.23+ | `go get github.com/phantomlee404/orbibrowser/go@latest github.com/go-rod/rod@v0.116.2` |

If the release you need is not published yet, use the source instructions below. The first launch may download Core, the native browser and fonts. On slow connections, [install the browser separately](docs/distribution.md#standalone-installation) before launching. Closing the browser does not remove the shared download cache.

**Ubuntu 24.04:** If the browser exits before it opens, check [Linux sandbox requirements](docs/distribution.md#linux-sandbox-requirements). A successful download does not prove the host permits startup.

## Verification

See [test scope and previous release results](docs/verification.md). Earlier tests are not certification of this candidate.

> [!TIP]
> **[Get a free API key →](https://orbibrowser.com/)** · Set `ORBI_LICENSE_KEY` in the environment that runs your app. Keep the key out of source control.

## Print a page title

The [MIT license](LICENSE) covers the SDKs, CLI and [Rust Core source](core/). The browser kernel is distributed separately and is not covered by this license. Use a matching OrbiBrowser build, not the browser bundled with your automation framework. The SDK selects a compatible kernel on first launch. To use an unpacked build instead, set `ORBI_EXECUTABLE_PATH` to its absolute executable path. See [browser setup](docs/distribution.md) and [data handling](docs/privacy.md).

**From source only:** For Python and Node.js, clone the repository and run the source install commands from its **parent directory**. Skip these installation steps if you used the registry.

```sh
git clone https://github.com/phantomlee404/orbibrowser.git
```

### Python · Playwright

From source, install with `python -m pip install ./orbibrowser playwright`.

```python
from orbibrowser import launch
from playwright.sync_api import sync_playwright

with launch() as instance, sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(instance.ws_endpoint)
    page = browser.contexts[0].new_page()
    page.goto("https://example.com")
    print(page.title())
```

### TypeScript / JavaScript · Playwright

From source, build the checkout once, then install it in your project:

```sh
npm ci --prefix ./orbibrowser
npm install ./orbibrowser playwright-core
```

Save as `title.mjs` and run `node title.mjs`, or use the same code in a TypeScript ESM project. The package includes declarations for `LaunchOptions`, `KernelOptions` and `BrowserInstance`.

```js
import { launch } from 'orbibrowser'
import { chromium } from 'playwright-core'

const instance = await launch()
try {
  const browser = await chromium.connectOverCDP(instance.wsEndpoint)
  const page = await browser.contexts()[0].newPage()
  await page.goto('https://example.com')
  console.log(await page.title())
} finally {
  await instance.close()
}
```

### Go · Rod

To use the development branch instead of a release, run `go get github.com/phantomlee404/orbibrowser/go@main github.com/go-rod/rod@v0.116.2`.

```go
package main

import (
	"fmt"

	"github.com/go-rod/rod"
	orbi "github.com/phantomlee404/orbibrowser/go"
)

func main() {
	instance, err := orbi.Launch()
	if err != nil {
		panic(err)
	}
	defer instance.Close()

	browser := rod.New().ControlURL(instance.WSEndpoint).NoDefaultDevice().MustConnect()
	page := browser.MustPage("https://example.com").MustWaitLoad()
	fmt.Println(page.MustInfo().Title)
}
```

## Native CLI

A released SDK installs the executable on first use without changing PATH. To enable the global command on macOS or Linux, run `~/.orbibrowser/bin/orbi setup`. The CLI does not require Node.js.

```sh
orbi --help
orbi status
orbi list
orbi update --check
orbi update
```

[Windows setup, manual updates and Server mode](docs/core.md) · [Kernel selection and caches](docs/distribution.md)

## SDK parameters

Pass keyword arguments to `launch()` in Python, a `LaunchOptions` object to `launch()` in TypeScript or JavaScript, or `orbi.Options{...}` to `orbi.Launch()` in Go. Omit all options for a temporary, headless browser.

| Python | TypeScript / JavaScript | Go | Purpose |
| --- | --- | --- | --- |
| `core_url` | `coreUrl` | `CoreURL` | Omit for Managed. Use an explicit [Server address](docs/core.md#server-mode) otherwise. |
| `profile` | `profile` | `Profile` | Save local data under a name |
| `detached` | `detached` | `Detached` | Keep a named browser running after the caller exits |
| `headless` | `headless` | `Headed` | Show a window with `False` / `false` / `true` respectively |
| `platform` | `platform` | `Platform` | Profile target: `windows`, `macos` or `android`; does not select the download |
| `browser_version` | `browserVersion` | `BrowserVersion` | Major or exact five-part version |
| `release_channel` | `releaseChannel` | `ReleaseChannel` | `stable` (default) or `preview` |

Python and Node.js also support the following options. Use camelCase in TypeScript and JavaScript, and snake_case in Python.

| Scope | Options |
| --- | --- |
| Profile identity | `seed`, `platformVersion`, `locale`, `timezone`, `gpuVendor`, `hardwareConcurrency`, `deviceMemory` |
| Display and devices | `screenWidth`, `screenHeight`, `taskbarHeight`, `maxTouchPoints`, `mediaDevices`, `sapiVoices`, `noise` |
| Network and location | `proxy`, `geoip`, `geolocation`, `webrtc`, `webrtcIp` |
| Launch and preferences | `args`, `extensionPaths`, `startupUrls`, `userAgent`, `colorScheme`, `allow3pCookies`, `searchEngine` |
| Licensing | `licenseKey`, `licenseRoute` |

[Complete parameter reference](docs/options.md) · [Profiles and reconnection](docs/profiles.md) · [Contributing](CONTRIBUTING.md)
