# OrbiBrowser

Launch a local Chromium browser from **Python, TypeScript / JavaScript or Go**. Start with a clean profile, keep one by name, or reconnect from a different language using the same Chrome DevTools Protocol (CDP) endpoint.

## Test results

The three examples below opened `https://example.com` on **OrbiBrowser 159 · macOS arm64 · development build**.

| SDK | Client | Page title |
| --- | --- | --- |
| Python | Playwright | ✓ `Example Domain` |
| TypeScript / JavaScript | Playwright | ✓ `Example Domain` |
| Go | Rod | ✓ `Example Domain` |

[See what was tested on each platform](docs/verification.md). These are browser integration checks, not production service benchmarks.

> [!TIP]
> **[Get a free API key →](https://orbibrowser.com/)** · Set `ORBI_LICENSE_KEY` in the environment that runs your app. Set `ORBI_LICENSE_ORIGIN` to `https://api.orbibrowser.com`. Keep the key out of source control.

## Print a page title

The [MIT license](LICENSE) covers the SDKs and CLI. The browser is distributed separately. Use a matching OrbiBrowser build, not the browser bundled with your automation framework. Until your build is available for managed download, set `ORBI_EXECUTABLE_PATH` to its absolute path. See [browser setup](docs/distribution.md) and [data handling](docs/privacy.md).

For Python and Node.js, clone the repository and run the install commands from its **parent directory**:

```sh
git clone https://github.com/phantomlee404/orbibrowser.git
```

### Python · Playwright

Python 3.10+. Install with `python -m pip install ./orbibrowser playwright`.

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

Use Node.js 22+. Build the checkout once, then install it in your project:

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

Go 1.23+. In your Go module, run `go get github.com/phantomlee404/orbibrowser/go@main github.com/go-rod/rod@v0.116.2`.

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

## CLI

Use Node.js 22+. If you skipped the Node.js example, run `npm ci --prefix ./orbibrowser` first. The CLI and SDKs share one cache. You don't need the CLI to launch a browser.

```sh
npm install -g ./orbibrowser
orbi install                          # Latest stable for this OS and CPU
orbi install 159                      # Latest patch on major 159
orbi install 159.0.8154.112.1         # Exactly this build
orbi list                             # Local cache, no network
orbi upgrade                          # Latest stable, no profile migration
orbi info work                        # Inspect a named profile
orbi upgrade work --kernel 160        # Move a closed profile to a newer major
orbi fonts sync --platform windows    # Or macos / android
```

The resolver compares version numbers, not strings. Existing profiles stay on their major line unless explicitly upgraded. Use `--channel preview` to opt into preview builds. [Download and cache details](docs/distribution.md)

## SDK parameters

Pass keyword arguments to `launch()` in Python, a `LaunchOptions` object to `launch()` in TypeScript or JavaScript, or `orbi.Options{...}` to `orbi.Launch()` in Go. Omit all options for a temporary, headless browser.

| Python | TypeScript / JavaScript | Go | Purpose |
| --- | --- | --- | --- |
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
