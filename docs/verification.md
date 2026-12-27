# Verification

## Example: read the title of a real page

All three [README examples](../README.md#print-a-page-title) were run with OrbiBrowser 159.0.8154.112.1 on macOS arm64 using a local development executable and a prepared font cache. Each opened `https://example.com`, printed `Example Domain` and exited successfully. Python and Node.js used Playwright; Go used Rod. The Node.js example ran both as JavaScript and as compiled TypeScript against the packed npm archive. The check did not use a production API key or a public kernel download.

## Installation coverage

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

Run from the checkout with a supported Python interpreter, Node.js and Go. Use an isolated virtual environment. Leave `ORBI_EXECUTABLE_PATH` and license variables unset for the fixture suite.

```sh
python -m pip install ".[test,geoip]"
npm ci
npm test
python -B -m unittest discover -s tests -p 'test_*.py'
(cd go && go test ./... && go vet ./...)
```

`npm test` builds the SDK and CLI, type-checks the public API against the generated declarations and shared option keys, then runs the JavaScript tests against the compiled package. `npm pack --dry-run` shows what would ship.

Set `PYTHON` if the Node tests should use an interpreter other than `python3`. Browser-dependent tests are skipped unless you configure a compatible local executable. For integration runs, use separate test profiles and caches. A skipped test is not a passing browser check.
