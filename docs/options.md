# SDK parameter reference

Use `launch(**options)` in Python and `await launch(options)` in TypeScript or JavaScript. These are **flat** arguments, not nested `stableOptions` and `runtime` objects. This reference covers arguments accepted by the current SDKs. A compatible browser build is required to apply them.

The Node.js package includes its own types. Use `satisfies` to check reusable settings without widening literal options:

```ts
import { launch, type LaunchOptions } from 'orbibrowser'

const options = { profile: 'work', headless: true, releaseChannel: 'stable' } satisfies LaunchOptions
const instance = await launch(options)
await instance.close()
```

Type checks complement runtime validation of ranges, paths and settings read from external data.

## Lifecycle, downloads and authorization

| Python | TS / JS | Go `Options` | Type and behavior |
| --- | --- | --- | --- |
| `core_url` | `coreUrl` | `CoreURL` | Omit for Managed. Use an explicit [Server address](core.md#server-mode) otherwise. |
| `profile` | `profile` | `Profile` | Name, not a path. Omit for a temporary profile. |
| `detached` | `detached` | `Detached` | Boolean, default false. Requires a name; the browser can outlive the caller. |
| `headless` | `headless` | `Headed` | Headless by default. Set Python/JS to false or Go to true to show a window. |
| `platform` | `platform` | `Platform` | `windows`, `macos` or `android`. New profiles default to macOS on a Mac, Windows elsewhere. |
| `browser_version` | `browserVersion` | `BrowserVersion` | String: a major such as `"159"` or an exact five-part build. See [selection](distribution.md). |
| `release_channel` | `releaseChannel` | `ReleaseChannel` | `stable` (default) or `preview`. No fallback across channels. |
| `license_key` | `licenseKey` | Environment only | API key. Prefer `ORBI_LICENSE_KEY`. An explicit option takes precedence. |
| `license_route` | `licenseRoute` | — | `auto` (use the configured proxy when present), `direct` or `proxy` (requires a proxy). |

Go accepts these seven exported fields in `Options`. Call `Launch()` or `Launch(Options{...})`. `LaunchContext(ctx, options)` bounds startup only. The remaining tables apply to Python and Node.js.

## Profile settings

Set these and `platform` when creating a [named profile](profiles.md). When reopening, reuse the same profile rather than reconfiguring its identity. Omitted values use browser defaults.

| Python | TS / JS | Type and behavior |
| --- | --- | --- |
| `seed` | `seed` | Integer 0 to 2⁵³−1 or a string of 32 hex digits. Not a backup of profile data. |
| `platform_version` | `platformVersion` | Nonempty string: target OS version. |
| `gpu_vendor` | `gpuVendor` | Nonempty GPU vendor string. |
| `hardware_concurrency` | `hardwareConcurrency` | Positive integer: logical processors. |
| `device_memory` | `deviceMemory` | Positive number: device memory in GiB. |
| `screen_width` | `screenWidth` | Positive integer: screen width in pixels. |
| `screen_height` | `screenHeight` | Positive integer: screen height in pixels. |
| `taskbar_height` | `taskbarHeight` | Nonnegative integer: vertical space reserved in pixels. |
| `max_touch_points` | `maxTouchPoints` | Nonnegative integer: supported touch points. |
| `media_devices` | `mediaDevices` | Object: optional camera, microphone and speaker counts, each an integer from 0 to 64. |
| `locale` | `locale` | Language tag, e.g. `en-US`. |
| `timezone` | `timezone` | Time zone ID, e.g. `Europe/Berlin`. |
| `webrtc` | `webrtc` | `disabled` (default, always disabled even with `geoip`), `default` (native) or `custom` (use the GeoIP exit address when `geoip` is true, otherwise native; an explicit address requires `custom`). |
| `noise` | `noise` | Boolean: browser noise setting for this profile. |
| `sapi_voices` | `sapiVoices` | Boolean: use the browser's SAPI voice setting. |

Media keys are `video_input`, `audio_input` and `audio_output` in Python; `videoInput`, `audioInput` and `audioOutput` in TypeScript and JavaScript. They do not grant capture permission. Screen dimensions are separate from a client-supplied viewport.

## Per-launch settings

| Python | TS / JS | Type and behavior |
| --- | --- | --- |
| `proxy` | `proxy` | Fixed HTTP, HTTPS or SOCKS5 URL, or an object with `server`. HTTP(S) can include both `username` and `password` as separate fields, never in the URL. |
| `geoip` | `geoip` | Boolean, default false. Requires a fixed proxy. Core reads the local database. See [network requests](privacy.md). |
| `geolocation` | `geolocation` | Object: latitude −90…90, longitude −180…180, optional accuracy 0…40,075,000 meters. Site permissions still apply. |
| `webrtc_ip` | `webrtcIp` | Address string for custom WebRTC mode; not a proxy setting. |
| `args` | `args` | Array of allowed window and presentation switches, listed below. |
| `extension_paths` | `extensionPaths` | Array of absolute unpacked extension directories containing `manifest.json`. No duplicates or commas. |
| `startup_urls` | `startupUrls` | Up to 16 HTTP(S) URLs without credentials or `about:blank`. Wait for navigation separately. |
| `user_agent` | `userAgent` | Application tag such as `App-Example/1.0`, or a compatible complete user agent. |
| `color_scheme` | `colorScheme` | `light`, `dark` or `no-preference`. |
| `allow_3p_cookies` | `allow3pCookies` | Boolean: set third-party cookie policy for this launch. Omit for browser defaults. |
| `search_engine` | `searchEngine` | `google`, `bing`, `duckduckgo`, `baidu` or `yahoo`. |

Allowed switches: `--window-size=1200,800`, `--window-position=-20,10`, `--start-maximized`, `--start-fullscreen`, `--mute-audio`, `--hide-scrollbars`. Dimensions must be positive and coordinates and dimensions cannot exceed 32767 in absolute value. Do not repeat switches.

## Other methods

| Action | Python | TS / JS | Go |
| --- | --- | --- | --- |
| Install only | `install_kernel(browser_version="159")` | `await installKernel({ browserVersion: '159' })` | `InstallKernel(KernelOptions{BrowserVersion: "159"})` |
| Reconnect | `connect("work")` | `await connect('work')` | `Connect("work")` |
| Stop | `instance.close()` | `await instance.close()` | `instance.Close()` |

Installation accepts only the version and channel options; both are optional. Reconnection accepts the name of a running detached profile. For environment variables and disk locations, see [distribution](distribution.md), [profiles](profiles.md) and [privacy](privacy.md).

**Reserved, not supported:** the [shared schema](../contract/options.json) also contains `transparentProxy`, `transparentProxyDns`, `fakeShadowRoot`, `humanize`, `humanPreset`, `humanConfig` and `stealthArgs`. Do not pass these or their Python equivalents to `launch`. The current launch path rejects them.
