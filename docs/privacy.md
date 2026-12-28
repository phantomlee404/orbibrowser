# Data handling

## Local data

Temporary profiles are intended for one run. Named [profiles](profiles.md) retain cookies and other browser data. Keep their directories and keys private. The kernel and font caches are separate from profile storage. Local CLI output can include profile names, absolute paths and OS details. Redact these, API keys, proxy credentials, signed URLs and CDP endpoints before sharing diagnostics.

## Licensing

The API key is supplied through `ORBI_LICENSE_KEY` by default. The SDK uses https://api.orbibrowser.com by default. Only set `ORBI_LICENSE_ORIGIN` for a trusted alternative licensing service (HTTPS origin without a path or trailing slash). The SDK sends your key to that service. The service must match the browser's built-in public key. Only specially configured development builds support unlicensed local tests.

For kernel 159 the SDKs report one of five native license hosts: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, or `win32-x64`. Use a kernel that matches the SDK process architecture. Mixed-architecture launches are not supported. The service decides which exact five-part builds and hosts it accepts. This is independent of the profile's target platform and managed downloads.

The Python and Node.js launch methods accept `license_key` in Python or `licenseKey` in Node.js. An explicit value takes precedence over `ORBI_LICENSE_KEY`. The SDK removes that variable from the browser environment. Do not log the key or put it in source control.

`license_route` / `licenseRoute` defaults to `auto`: use the configured fixed proxy, otherwise connect directly. `direct` always connects directly. `proxy` requires a configured proxy. Local loopback tests must connect directly. License requests never follow redirects or fall back to a different route after a failure.

Every running browser process uses one slot across your devices and keys. Tabs and reconnecting to an existing detached process don't use another slot. The SDKs share a random installation identifier, `.orbi-device`, in the profile root. Initial creation requires a file system that supports hard links. The identifier helps you recognize usage; it is not proof of physical device identity.

With protocol v2, the launch service receives a temporary public key, installation ID, host platform and architecture, build version, profile ID (`-` for temporary profiles) and detached status. The browser checks the signed grant and renews it independently. Normal shutdown releases the slot. After a crash, allow up to 60 seconds. A sustained outage, key revocation, suspension or a stop request prevents renewal and closes the browser at expiry. Keep the system clock synchronized.

| Error | What to check |
| --- | --- |
| `INVALID_LICENSE` | Check for a revoked key, extra spaces or the wrong environment. |
| `SUBSCRIPTION_INACTIVE` | Check the review status and expiration date in your account. |
| `ACCOUNT_SUSPENDED` | Contact support. Do not include your key in the message. |
| `CONCURRENCY_LIMIT` | Close an unused browser or check active sessions under Usage. |
| `KERNEL_NOT_PUBLISHED` | Check the native host, channel and requested kernel line. No compatible build is listed. |
| `RELEASE_MANIFEST_UNAVAILABLE` | Check connectivity or supply a trusted local release manifest. |

A persistent profile ID is a digest of its normalized name. Like the installation ID, it is a stable identifier, not an anonymity guarantee. Use nonidentifying profile names. The service receives the API key to authorize the launch; it does not need your profile directory.

## Downloads

Managed launches can fetch a version manifest, a native browser archive and a font catalog or individual font objects. After launch, the SDK also prefetches missing packs for other platforms in the background unless you set `ORBI_PREFETCH_FONTS=0`. Hosts serving those requests see the connecting IP and requested paths. See [distribution](distribution.md) for locations and local overrides.

## Network settings and GeoIP (Python and Node.js)

`proxy` accepts a fixed HTTP, HTTPS or SOCKS5 URL, or an object with a `server` field. Default ports are 80, 443 and 1080. SOCKS5 resolves hostnames through the proxy. A proxy alone doesn't switch language, time zone or location.

HTTP and HTTPS support Basic authentication with `proxy={"server": server, "username": user, "password": password}` or `proxy: { server, username: user, password }`. Supply both fields, each 1–256 printable ASCII characters. Usernames cannot contain a colon. Don't embed credentials in URLs. SOCKS5 accepts unauthenticated endpoints only. Basic authentication alone provides no encryption.

The SDK supplies credentials to system curl through standard input and to the browser through the private launch channel. They apply only to this run. Exit checks and proxied authorization use the same credentials. A rejected exit check returns `PROXY_EXIT_UNAVAILABLE`. Without a check, authentication failures surface on navigation.

`geoip` is off by default. Enabling it requires a fixed proxy and the optional database dependency. Install the Python `geoip` extra or Node.js `mmdb-lib` to enable it. The SDK queries `https://api.ipify.org/` through the configured proxy and looks up the observed address locally. A proxied session using custom or omitted WebRTC settings also checks the exit when GeoIP is off. With GeoIP off and native or disabled WebRTC, the SDK skips this check. It doesn't probe the host's direct address. The browser checks the address format and rejects conflicting settings; it does not independently attest the exit.

Both SDKs share `ORBI_CACHE_ROOT/geoip/GeoLite2-City.cache`. Cache roots default to `~/Library/Caches/OrbiBrowser` and `%LOCALAPPDATA%\OrbiBrowser\Cache`. The first lookup downloads the database using system curl on the host network. After 23 days from the database build and at least a day since the last write, the SDK can refresh in the background. At 30 days, the SDK rechecks under a shared lock, removes the expired copy and downloads a replacement before use. Failure returns `GEOIP_UNAVAILABLE`. Remove old caches when you stop using the SDK; there is no resident cleanup service.

Updates check the digest, database type, metadata and build version before atomic replacement. The embedded checksum detects corruption; it isn't a publisher signature.

GeoLite2 City is created by [MaxMind](https://www.maxmind.com/), downloaded by default from the [P3TERX mirror](https://github.com/P3TERX/GeoLite.mmdb) and subject to the [GeoLite EULA](https://www.maxmind.com/en/geolite2/eula). No database ships with the SDK.
