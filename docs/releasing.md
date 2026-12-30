# Releasing the SDKs

A stable Git tag versions the Python package, Node.js package
and Go module together. Kernel versions are independent. This workflow does not
build browsers, upload fonts, change the CDN or use production licenses.

Before tagging, follow [Core installation and upgrades](core.md#installation-and-upgrades) to verify and pin the five native executables. Tag builds and manual rehearsals both reject missing or inconsistent pins. Manual rehearsals build and verify the archives without publishing them.

## Native Core portability gate

Build from one source snapshot in clean target directories. Remap the checkout,
dependency cache, home, temporary and toolchain roots to anonymous prefixes with
`--remap-path-prefix`. For releases use a pinned toolchain with matching Rust
sources and rebuild the standard library (`-Zbuild-std=std,panic_abort` with an
explicit target and locked dependencies); application flags cannot rewrite a
precompiled standard library. On MSVC keep only the PDB basename in the image.
Use the target-specific Debian 11 sysroot for both Linux architectures, not
the build host's libc.

Run `python tools/core_portability.py ARTIFACTS` on the five final files before
signing and again on the staged images. This offline screen checks known path
patterns and GLIBC version strings, not arbitrary metadata or runtime support.
On Linux also inspect version requirements and the dynamic section with
`readelf -V -d`; reject GLIBC requirements above 2.31 and unexpected RPATH or
RUNPATH entries. Exercise each architecture with actual glibc 2.31 runtime
libraries and confirm their loaded paths; linker stubs are not runtime tests.
Do not edit signed binaries to remove paths. Rebuild and repeat acceptance.

## Independent stable catalog

Build all five images with the same trusted ORBI_CORE_UPDATE_PUBLIC_KEY (32 raw Ed25519 public-key bytes encoded as 64 hex characters at compile time). Do not use a license signing key for updates. Only a new bootstrap or a change to the SDK contract needs an SDK release. Keep previously pinned artifacts available.

1. Generate an unsigned payload with Python 3.11+: python tools/core_catalog.py payload.json --artifacts ARTIFACTS. On every subsequent publication pass --previous VERIFIED_ENVELOPE. Verify the previous envelope independently before using it. To withdraw a version use --revoke VERSION and select a remaining --latest VERSION. Do not reuse version identifiers.
2. Have the authorized offline signer sign the exact payload bytes. Run python tools/core_catalog.py releases.json --seal payload.json SIGNATURE with the raw 64-byte detached signature. The tool wraps but does not verify signatures. Never put the payload workspace, signing material or detached signature directory in the upload tree.
3. Stage only core/<version>/<native file> and core/releases.json. The operator checks signatures, expiry, immutable entries, sequence and all five new artifacts. Upload and verify images first, publish the envelope last. Recheck a clean installation and an upgrade. Test locally with python -B tests/core_updates.py (Unix, OpenSSL 3+, offline Cargo dependencies, SDK and fixture built).
4. A new trust root needs a separately distributed bootstrap. Do not withdraw a bootstrap without a migration plan.

### Offline signing helper

On a dedicated signing Mac with Python 3.11+ and OpenSSL 3+, use a reviewed copy of the tools and the matching Core package metadata. Set up a private directory outside the repository with an encrypted PKCS#8 `private.p8`, `public.pem`, raw public key as `public.hex`, and an owner-only executable `bin/core-keychain` that supplies the passphrase to OpenSSL through a pipe. Keep recovery material separate from the encrypted backup.

```sh
python3 -B tests/test_core_sign.py
python3 -B tools/sign_core.py IMAGES OUTPUT/core KEYS OPENSSL RECEIPTS --first --dry
python3 -B tools/sign_core.py IMAGES OUTPUT/core KEYS OPENSSL RECEIPTS --previous PRIOR_ENVELOPE
```

Use `--first` instead of `--previous PRIOR_ENVELOPE` only for the initial release. A dry run does not check receipts or sign. Real signing requires a trusted `<host>.log` for each tested image with two lines: `PASS 20 launches + rejection + cleanup + public key <lowercase SHA-256 of the final executable>` and `PASS idle shutdown`. These records bind the operator's test results to the staged bytes; they are not independent attestations. Protect the build and receipt directories from modification.

The signer validates the prior signature, checks the images, signs and verifies the new envelope, and creates a new output directory without publishing. Import only the generated `core` directory for operator review. Check the new sequence and verify the published bytes.

There is no scheduled re-signing. Protocol 1 requires a signed expiry timestamp. The publisher uses 253402300799 (the last second of year 9999 UTC) for new stable catalogs. Older catalogs retain their signed deadlines. A one-time migration can publish only the catalog for the same version, after checking the original five images and receipts. It must preserve release and revocation data and increase the sequence. A second publication of that version is refused.

## Native Core release order

1. Use an independent Core version. Test each final binary under its native OS and CPU, including both cross-built architectures. Check executable format, signing where applicable, and the output of `orbi --version`.
2. After release approval, stage immutable binaries at `core/<version>/orbi-core-<host>` (add `.exe` on Windows). Never overwrite a published version. Download each object back into an independent directory.
3. Run `python tools/core_manifest.py ARTIFACTS CANDIDATE.json --readback FETCHED` with Python 3.11+. This checks file headers, sizes, and SHA-256 against the supplied readback. It does not perform networking, validate signatures or establish the source of those files.
4. Only when changing the SDK bootstrap, review the candidate, copy it to both `contract/core.json` and `go/core.json`, then test installed SDK packages with empty and warm caches. Release the SDKs only after these checks. Keep older binary URLs available for rollback.

5. Run `python tools/installers.py NEW_OUTPUT_DIR` after pin review. Check the standalone Unix and PowerShell scripts against real clean accounts before approving their publication. The generator does not upload anything.

## One-time configuration

1. Protect `main`, restrict creation of `v*` tags to release maintainers, and
   prevent changing or deleting release tags. Allow the repository workflow to
   create the separate `go/v*` tags and GitHub Releases.
2. Create the GitHub environments `npm`, `pypi` and `github-release`. Restrict
   deployments to release tags and configure required reviewers where appropriate.
3. Set up [PyPI trusted publishing](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/)
   for `orbibrowser` (a pending publisher works for a new project). Use owner
   `phantomlee404`, repository `orbibrowser`, workflow `release.yml` and environment
   `pypi`.
4. Set up [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
   for the same repository and workflow, environment `npm`, with direct publishing
   enabled. If the package does not yet have a settings page, see **First npm
   publication** below. Do not store registry passwords, publishing tokens,
   API keys or signing keys in this repository.

## Rehearse without publishing

Run **Actions → SDK release → Run workflow** on the intended branch with a
stable tag name such as `v0.2.0`. Manual runs only build and check packages.
Inspect the `sdk-packages` artifact (retained for 14 days), run
`sha256sum -c SHA256SUMS` from the extracted directory, and test the archives
in fresh projects. The Python wheel and sdist are in `pypi/`; the Node.js
tarball is in `npm/`. These files are public in a public repository.

The source checkout stays at its development versions with npm publishing
disabled. The staging tool exports tracked HEAD into a new directory, replaces
the version in that copy and removes the npm private flag there only. To inspect
the staged files locally with Python 3.12:

```sh
python3 tools/stage_sdk_release.py v0.2.0 "$(mktemp -d)/sdk"
```

## Publish

Review [browser availability](distribution.md) separately. Only embed a verified
public manifest in both SDK copies. Never include unpublished URLs or local
credentials. Merge tested changes to `main` before issuing a new, unused tag:

```sh
git switch main
git pull --ff-only origin main
git tag -a v0.2.0 -m "Release OrbiBrowser SDKs 0.2.0"
git push origin refs/tags/v0.2.0
```

Only a pushed stable `vMAJOR.MINOR.PATCH` tag on a commit reachable from
`main` can publish. CI must pass first. The workflow builds and checks the
archives in an unprivileged job, then sends the exact artifacts to npm and
PyPI via separate OIDC jobs. Finally, it creates `go/v0.2.0` at the same
commit and uploads the release archives and checksums to GitHub. The Go
subdirectory prefix is required. Do not use a branch name as a stable version.

**First npm publication:** If npm requires an initial interactive publish,
use the exact tarball from the **tag run**, not the rehearsal. After checking
the artifact and registry ownership, sign in locally with 2FA and run
`npm publish ./npm/orbibrowser-0.2.0.tgz --access public --ignore-scripts`.
Configure the trusted publisher, then re-run the failed jobs. An existing npm
version is accepted only if its registry integrity matches the checked tarball.

Re-run only failed jobs to reuse the original artifacts. Never move a tag or
overwrite a conflicting registry version. If published bytes must change, fix
the source and issue a new patch release. Check all three installs from clean
consumer projects after the release:

```sh
python -m pip install orbibrowser==0.2.0
npm install orbibrowser@0.2.0
orbi --help
go get github.com/phantomlee404/orbibrowser/go@v0.2.0
```
