# Contributing to OrbiBrowser

See [verification](docs/verification.md) to set up the SDKs and run local checks. For tag-based publishing and a dry run, see [Releasing the SDKs](docs/releasing.md). Keep changes scoped and include tests for public behavior.

| Path | Responsibility |
| --- | --- |
| `core/` | [Local Rust Core](docs/core.md), IPC, process ownership and profile recovery |
| `python/orbibrowser/` | Python SDK and package entry points |
| `typescript/` and `cli/` | Node.js SDK and the `orbi` CLI, written in strict TypeScript |
| `go/` | Go module and Go tests |
| `contract/` | Shared options and embedded release manifest |
| `tests/` | TypeScript declarations, JS, Python and cross-language checks |
| `tools/` | Offline [release preparation](docs/distribution.md#preparing-a-release-manifest) |
| `docs/` | User guides, compatibility notes and test scope |

Run `npm ci` to install dependencies and compile the Node.js package. After edits use `npm run build` or `npm test`. Keep ESM imports relative with `.js` extensions. Edit `typescript/types.ts` for the public types; keep them aligned with the runtime contract and `tests/public-api.ts`. Do not commit generated `dist/` files. The legacy checkout paths `js/index.mjs` and `bin/orbi.mjs` only forward to the build and are excluded from the npm package.

Keep each SDK independently usable. Document language-specific differences in the [parameter reference](docs/options.md). New cross-language behavior needs fixtures for each affected SDK. Keep both the release and Core manifests in sync between `contract/` and `go/`. Future container assets belong in a top-level `docker/` directory; this checkout does not ship a Docker image.

Use synthetic data and loopback servers in tests. Do not commit keys, local environment files, profiles, downloaded browsers, fonts, databases, or machine-specific paths. Before sharing logs, remove identifying details and local endpoints. See [data handling](docs/privacy.md).
