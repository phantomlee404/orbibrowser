# Verification

## SDK 0.2.0 and Core 0.3.0

Install the SDK dependencies below and build the [local Core and fixture](core.md#development-and-verification). On Windows or Unix, run the following from the checkout root. Set `ORBI_TEST_RANDOM_PORT=1` for parallel debug fixture runs. Release builds ignore this setting.

- `python -B tests/core_gateway.py` exercises all three Server clients with and without TLS. Use OpenSSL 3. The Windows run does not exercise Unix signal handling or edit the user PATH.
- `python -B tests/core_mixed.py --fixture` checks concurrent launches, distinct routing and cleanup across all three SDKs.
- `python -B tests/core_forwarding.py --fixture` checks Playwright WebSocket and HTTP discovery against separate Managed and Server targets. Both forwarding modes need free loopback ports 9222 and 9223, even with `ORBI_TEST_RANDOM_PORT=1`. Run this check serially. The fixture checks protocol routing, not page rendering.
- `python -B tests/core_lifecycle.py --count 1000` checks process ownership, cancellation and leak indicators. Windows records the cold handle count and warms up with 100 launches before comparing steady-state handle counts.
- `python -B tests/core_bootstrap.py`, `python -B tests/core_resources.py` and `python -B tests/core_updates.py` check installation, recovery and upgrades. Use OpenSSL 3 and locally cached Cargo dependencies for disposable signed catalogs. Run `python -B tests/core_faults.py` on Unix only.

With a compatible local development kernel in `ORBI_EXECUTABLE_PATH` and verified font packs, run `python -B tests/core_mixed.py --real` and `python -B tests/core_forwarding.py`. On Windows, use an ordinary interactive desktop session for real browser checks. The latter script requires ports 9222 and 9223 free and tests two local processes, not a container. Real production grants, native targets and published archives require separate acceptance.

## Historical checks before the 0.2.0 SDK

The results below do not establish compatibility of the new gateway or installer.

### Example: read the title of a real page

All three [README examples](../README.md#print-a-page-title) were run with OrbiBrowser 159.0.8154.112.1 on macOS arm64 using a local development executable and a prepared font cache. Each opened `https://example.com`, printed `Example Domain` and exited successfully. Python and Node.js used Playwright; Go used Rod. The Node.js example ran both as JavaScript and as compiled TypeScript against the packed npm archive. The check did not use a production API key or a public kernel download.

## Release candidate installation checks

Each SDK installed a kernel from the public distribution service in its own empty cache. The installers checked the archive and executable. These checks used local candidate packages, not installations from public package registries.

| Runtime host | Kernel | Python | Node.js | Go |
| --- | --- | --- | --- | --- |
| macOS arm64 | 159.0.8154.112.2 | Pass | Pass | Pass |
| macOS x64 under Rosetta | 159.0.8154.112.2 | Pass | Pass | Pass |
| Linux x64 | 159.0.8154.112.1 | Pass | Pass | Pass |
| Linux arm64 | 159.0.8154.112.1 | Pass | Pass | Pass |
| Windows x64 | 159.0.8154.112.1 | Pass | Pass | Pass |

Rosetta is not a native Intel Mac. Installation does not validate license acquisition, renewal or cleanup. In a separate controlled transfer test, all three standalone installers completed a download lasting more than ten minutes and aborted a stalled transfer in roughly two minutes.

## Local installation fixtures

The following checks used local fixtures and a loopback HTTP server. They verify version selection, extraction and cache behavior, not browser startup on every OS.

| Host | Evidence |
| --- | --- |
| macOS arm64 | CLI installed the actual macOS arm64 ZIP. Python and Go reused the cache. |
| macOS x64 | Under Rosetta, Go installed the x64 ZIP and Python reused it. Both macOS archives passed architecture and ad-hoc signature checks. |
| Windows x64 | JavaScript, Python and Go installation fixtures. POSIX-only checks excluded. |
| Linux x64 | JavaScript, Python and Go installation fixtures. |
| Linux arm64 | Python and Go fixtures. Node.js was not available for the CLI check. |

Fixture coverage includes numeric version ordering, exact pins, host and channel isolation, cache reuse, integrity checks and profile version constraints. These results do not certify production CDN availability, licensing or third-party detection services.

## Reproduce

For the independent Rust build, cross-language lifecycle fixture, failure injection and optional live parallel test, follow [Core verification](core.md#development-and-verification). The checks below do not require a Rust compiler.

Run from the checkout with a supported Python interpreter, Node.js and Go. Use an isolated virtual environment. Leave `ORBI_EXECUTABLE_PATH` and license variables unset for the fixture suite.

```sh
python -m pip install ".[test,geoip]"
npm ci
npm test
python -B -m unittest discover -s tests -p 'test_*.py'
(cd go && go test ./... && go vet ./...)
```

`npm test` builds the Node.js SDK, type-checks the public API against the generated declarations and shared option keys, then runs the JavaScript tests against the compiled package. `npm pack --dry-run` shows what would ship.

Set `PYTHON` if the Node tests should use an interpreter other than `python3`. Browser-dependent tests are skipped unless you configure a compatible local executable. For integration runs, use separate test profiles and caches. A skipped test is not a passing browser check.
