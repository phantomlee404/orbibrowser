# Data handling

## Local data

Temporary profiles are intended for one run. Named [profiles](profiles.md) retain cookies and other browser data. Keep their directories and keys private. The kernel and font caches are separate from profile storage. Local CLI output can include profile names, absolute paths and OS details. Redact these, API keys, proxy credentials, signed URLs and CDP endpoints before sharing diagnostics.

## Remote control

Treat the service token and complete CDP routes as secrets. Use a trusted server: it hosts browser data and receives the launch configuration and scoped grant. Keep license keys on the client. See [Server mode](core.md#server-mode).

## Licensing

The API key is supplied through `ORBI_LICENSE_KEY` by default. The SDK uses https://api.orbibrowser.com by default. Only set `ORBI_LICENSE_ORIGIN` for a trusted alternative licensing service (HTTPS origin without a path or trailing slash). The SDK sends your key to that service. The service must match the browser's built-in public key. Only specially configured development builds support unlicensed local tests.

For kernel 159 the SDKs report one of five native license hosts: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, or `win32-x64`. For Managed, use a kernel matching the SDK process architecture. For Server, match the kernel to the remote Core host instead. The service decides which exact five-part builds and hosts it accepts. This is independent of the profile's target platform and managed downloads.

The Python and Node.js launch methods accept `license_key` in Python or `licenseKey` in Node.js. An explicit value takes precedence over `ORBI_LICENSE_KEY`. The SDK removes that variable from the browser environment. Do not log the key or put it in source control.

`license_route` / `licenseRoute` defaults to `auto`: use the configured fixed proxy, otherwise connect directly. `direct` always connects directly. `proxy` requires a configured proxy. Local loopback tests must connect directly. License requests never follow redirects or fall back to a different route after a failure.

Every running browser process uses one slot across your devices and keys. Tabs and reconnecting to an existing detached process don't use another slot. The SDKs share a random installation identifier, `.orbi-device`, in the profile root. Initial creation requires a file system that supports hard links. The identifier helps you recognize usage; it is not proof of physical device identity.

With protocol v2, the launch service receives a temporary public key, installation ID, host platform and architecture, build version, profile ID (`-` for temporary profiles) and detached status. The browser checks the signed grant and renews it independently. Normal shutdown releases the slot. After a crash, allow up to 60 seconds. A sustained outage, key revocation, suspension or a stop request prevents renewal and closes the browser at expiry. Keep the system clock synchronized.

| Error | What to check |
| --- | --- |
| `INVALID_LICENSE` | Check for a revoked key, extra spaces or the wrong environment. |
| `INVALID_GRANT` | The signed authorization was not accepted. Check system time and the browser version. This is not necessarily a key format error. |
| `LICENSE_UNAVAILABLE` | Check service reachability and proxy settings. Report the time and error code, not the key. |
| `SUBSCRIPTION_INACTIVE` | Check the review status and expiration date in your account. |
| `ACCOUNT_SUSPENDED` | Contact support. Do not include your key in the message. |
| `CONCURRENCY_LIMIT` | Close an unused browser or check active sessions under Usage. |
| `KERNEL_NOT_PUBLISHED` | Check the native host, channel and requested kernel line. No compatible build is listed. |
| `RELEASE_MANIFEST_UNAVAILABLE` | Check connectivity or supply a trusted local release manifest. |

A persistent profile ID is a digest of its normalized name. Like the installation ID, it is a stable identifier, not an anonymity guarantee. Use nonidentifying profile names. The service receives the API key to authorize the launch; it does not need your profile directory.

## Downloads

Managed launches can fetch a pinned Core executable, a version manifest, a native browser archive and a font catalog or individual font objects. After target font preparation, Core can also prefetch missing packs for other platforms in the background unless you set `ORBI_PREFETCH_FONTS=0`. Hosts serving those requests see the connecting IP and requested paths. See [distribution](distribution.md) for locations and local overrides.

## Network settings and GeoIP (Python and Node.js)

`proxy` accepts a fixed HTTP, HTTPS or SOCKS5 URL, or an object with a `server` field. Default ports are 80, 443 and 1080. SOCKS5 resolves hostnames through the proxy. A proxy alone doesn't switch language, time zone or location.

HTTP and HTTPS support Basic authentication with `proxy={"server": server, "username": user, "password": password}` or `proxy: { server, username: user, password }`. Supply both fields, each 1–256 printable ASCII characters. Usernames cannot contain a colon. Don't embed credentials in URLs. SOCKS5 accepts unauthenticated endpoints only. Basic authentication alone provides no encryption.

The SDK supplies credentials to system curl through standard input and to the browser through the private launch channel. They apply only to this run. Exit checks and proxied authorization use the same credentials. A rejected exit check returns `PROXY_EXIT_UNAVAILABLE`. Without a check, authentication failures surface on navigation.

`geoip` is off by default. Enabling it requires a fixed proxy. The Rust Core reads the database; the launch path does not require a separate language decoder. The SDK probes the proxy exit only when `geoip` is true or when `webrtc` is `custom` together with an explicit `webrtcIp` / `webrtc_ip`. With GeoIP off and `webrtc` omitted, `disabled`, `default`, or `custom` without an explicit address, the SDK skips this check and custom WebRTC falls back to native mode. It doesn't probe the host's direct address. Probing tries these HTTPS services through the same proxy in order until one returns a public address: `https://cloudflare.com/cdn-cgi/trace`, `https://ifconfig.me/ip` and `https://api.ipify.org/`. The observed address is looked up locally. The browser checks the address format and rejects conflicting settings; it does not independently attest the exit.

Both SDKs share `ORBI_CACHE_ROOT/geoip/GeoLite2-City.cache`. Cache roots default to `~/Library/Caches/OrbiBrowser` on Unix and `%LOCALAPPDATA%\OrbiBrowser\Cache` on Windows. The first lookup downloads the database using system curl on the host network. With a valid cache, a lookup returns local results immediately and can trigger a background refresh once 24 hours have passed. After a lookup, a live Core also checks the last active cache directory on a minute timer while clients are connected. The timer retains no IP and does not keep Core alive. A later lookup catches up once after downtime. A server ETag enables conditional requests. If a mirror has no validator a check may transfer the whole database. Failed attempts back off from 15 minutes up to six hours. Once the database build reaches 30 days of age, Core will not use it, regardless of the last successful check. Missing or expired data requires a successful download, or the caller receives `GEOIP_UNAVAILABLE`. Remove old caches when you stop using the SDK.

Updates check the digest, database type, metadata and build version before atomic replacement. The embedded checksum detects corruption; it isn't a publisher signature.

GeoLite2 City is created by [MaxMind](https://www.maxmind.com/), downloaded by default from the [P3TERX mirror](https://github.com/P3TERX/GeoLite.mmdb) and subject to the [GeoLite EULA](https://www.maxmind.com/en/geolite2/eula). No database ships with the SDK.
