# Contributing to OrbiBrowser

See [verification](docs/verification.md) to set up the SDKs and run local checks. Keep changes scoped and include tests for public behavior.

| Path | Responsibility |
| --- | --- |
| `python/orbibrowser/` | Python SDK and package entry points |
| `js/` and `bin/` | JavaScript SDK and the `orbi` CLI |
| `go/` | Go module and Go tests |
| `contract/` | Shared options and embedded release manifest |
| `tests/` | JS, Python and cross-language checks |
| `tools/` | Offline [release preparation](docs/distribution.md#preparing-a-release-manifest) |
| `docs/` | User guides, compatibility notes and test scope |

Keep each SDK independently usable. Document language-specific differences in the [parameter reference](docs/options.md). New cross-language behavior needs fixtures for each affected SDK. Keep the two embedded release manifests in sync. Future container assets belong in a top-level `docker/` directory; this checkout does not ship a Docker image.

Use synthetic data and loopback servers in tests. Do not commit keys, local environment files, profiles, downloaded browsers, fonts, databases, or machine-specific paths. Before sharing logs, remove identifying details and local endpoints. See [data handling](docs/privacy.md).
