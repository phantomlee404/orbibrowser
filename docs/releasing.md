# Releasing the SDKs

A stable Git tag versions the Python package, Node.js package (including the CLI)
and Go module together. Kernel versions are independent. This workflow does not
build browsers, upload fonts, change the CDN or use production licenses.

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
stable tag name such as `v0.1.0`. Manual runs only build and check packages.
Inspect the `sdk-packages` artifact (retained for 14 days), run
`sha256sum -c SHA256SUMS` from the extracted directory, and test the archives
in fresh projects. The Python wheel and sdist are in `pypi/`; the Node.js
tarball is in `npm/`. These files are public in a public repository.

The source checkout stays at its development versions with npm publishing
disabled. The staging tool exports tracked HEAD into a new directory, replaces
the version in that copy and removes the npm private flag there only. To inspect
the staged files locally with Python 3.12:

```sh
python3 tools/stage_sdk_release.py v0.1.0 "$(mktemp -d)/sdk"
```

## Publish

Review [browser availability](distribution.md) separately. Only embed a verified
public manifest in both SDK copies. Never include unpublished URLs or local
credentials. Merge tested changes to `main` before issuing a new, unused tag:

```sh
git switch main
git pull --ff-only origin main
git tag -a v0.1.0 -m "Release OrbiBrowser SDKs 0.1.0"
git push origin refs/tags/v0.1.0
```

Only a pushed stable `vMAJOR.MINOR.PATCH` tag on a commit reachable from
`main` can publish. CI must pass first. The workflow builds and checks the
archives in an unprivileged job, then sends the exact artifacts to npm and
PyPI via separate OIDC jobs. Finally, it creates `go/v0.1.0` at the same
commit and uploads the release archives and checksums to GitHub. The Go
subdirectory prefix is required. Do not use a branch name as a stable version.

**First npm publication:** If npm requires an initial interactive publish,
use the exact tarball from the **tag run**, not the rehearsal. After checking
the artifact and registry ownership, sign in locally with 2FA and run
`npm publish ./npm/orbibrowser-0.1.0.tgz --access public --ignore-scripts`.
Configure the trusted publisher, then re-run the failed jobs. An existing npm
version is accepted only if its registry integrity matches the checked tarball.

Re-run only failed jobs to reuse the original artifacts. Never move a tag or
overwrite a conflicting registry version. If published bytes must change, fix
the source and issue a new patch release. Check all three installs from clean
consumer projects after the release:

```sh
python -m pip install orbibrowser==0.1.0
npm install orbibrowser@0.1.0
npx --no-install orbi --help
go get github.com/phantomlee404/orbibrowser/go@v0.1.0
```
