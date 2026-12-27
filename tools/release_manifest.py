"""Prepare a release manifest and optional CDN upload tree from final ZIPs, offline."""

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import tempfile
from urllib.parse import urlsplit
import zipfile


MANIFEST = Path(__file__).resolve().parents[1] / "contract/releases-v1.json"
VERSION = r"[0-9]+(?:\.[0-9]+){4}"
CHANNELS = ("preview", "stable")
MAC_APP = "OrbiBrowser.app/Contents/MacOS/OrbiBrowser"
# ZIP label: (SDK host, executable at the archive root, legacy option)
TARGETS = {
    "mac-arm64": ("darwin-arm64", MAC_APP, "mac"),
    "mac-x64": ("darwin-x64", MAC_APP, None),
    "win-x64": ("win32-x64", "orbibrowser.exe", "win"),
    "linux-x64": ("linux-x64", "orbibrowser", None),
    "linux-arm64": ("linux-arm64", "orbibrowser", None),
}
HOSTS = {host for host, _, _ in TARGETS.values()}
SIZE_LIMIT = 2**31


def digest(stream):
    result = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        result.update(chunk)
    return result.hexdigest()


def check_url(value):
    url = urlsplit(value)
    if (url.scheme != "https" or not url.hostname or "@" in url.netloc or url.port == 0 or
            any(c in value for c in "\\?#") or any(ord(c) <= 32 or ord(c) >= 127 for c in value)):
        raise ValueError("expected a public HTTPS URL without credentials or query")


def check_executable(executable):
    if not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._ -]*", p) and not p.endswith((" ", "."))
               for p in executable.split("/")):
        raise ValueError("invalid executable path")


def package_version(path, label, version):
    name = re.fullmatch(rf"OrbiBrowser-{label}-({VERSION})-[0-9]{{12}}\.zip", path.name)
    if name:
        if version and name[1] != version:
            raise ValueError("kernel versions differ")
        return name[1]
    if version and path.name == f"OrbiBrowser-{label}.zip":
        return version
    raise ValueError(f"{label}: invalid kernel package name (use --version for a CDN filename)")


def release(path, label, executable, channel, base, version, staging):
    host = TARGETS[label][0]
    check_executable(executable)
    if not path.is_file() or not 0 < path.stat().st_size <= SIZE_LIMIT:
        raise ValueError(f"{host}: expected a ZIP within the SDK size limit")
    filename = f"OrbiBrowser-{label}.zip"
    if staging:
        # Hash the actual copy that will be uploaded. Never unpack or re-sign it.
        destination = staging / version / filename
        destination.parent.mkdir(exist_ok=True)
        shutil.copyfile(path, destination)
        path = destination
    with path.open("rb") as stream:
        size = stream.seek(0, 2)
        if not 0 < size <= SIZE_LIMIT:
            raise ValueError(f"{host}: ZIP exceeds SDK size limit")
        stream.seek(0)
        archive_hash = digest(stream)
        with zipfile.ZipFile(stream) as bundle:
            members = {}
            for entry in bundle.infolist():
                key = entry.filename.removesuffix("/").casefold()
                if (entry.orig_filename != entry.filename or not key or "\\" in key or ":" in key or
                        key in members or any(p in ("", ".", "..") for p in key.split("/"))):
                    raise ValueError(f"{host}: ambiguous or unsafe ZIP path")
                if entry.filename != executable and not host.startswith("darwin-"):
                    kind = stat.S_IFMT(entry.external_attr >> 16)
                    if kind not in (0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG):
                        raise ValueError(f"{host}: only regular files and directories are supported")
                members[key] = entry
            main = members.get(executable.casefold())
            if not main or main.filename != executable or not main.file_size or main.is_dir():
                raise ValueError(f"{host}: missing executable")
            mode = main.external_attr >> 16
            if stat.S_IFMT(mode) not in (0, stat.S_IFREG) or (host != "win32-x64" and not mode & stat.S_IXUSR):
                raise ValueError(f"{host}: invalid executable mode")
            for parent in PurePosixPath(executable).parents:
                entry = members.get(parent.as_posix().casefold())
                if entry and (not entry.is_dir() or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFDIR)):
                    raise ValueError(f"{host}: invalid executable parent")
            with bundle.open(main) as binary:
                binary_hash = digest(binary)
    return dict(host=host, channel=channel, version=version, url=f"{base}/{version}/{filename}",
                bytes=size, sha256=archive_hash, executable=executable, executableSha256=binary_hash)


def merge(data, incoming):
    if (not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1
            or not isinstance(data.get("releases"), list)):
        raise ValueError("invalid source manifest")
    entries, assets = {}, {}
    for item in data["releases"] + incoming:
        if (not isinstance(item, dict) or item.get("host") not in HOSTS or item.get("channel") not in CHANNELS
                or not all(isinstance(item.get(k), str) for k in ("url", "executable", "version"))
                or not re.fullmatch(VERSION, item["version"])
                or type(item.get("bytes")) is not int or not 0 < item["bytes"] <= SIZE_LIMIT
                or not all(re.fullmatch("[0-9a-f]{64}", item.get(k, "")) for k in ("sha256", "executableSha256"))):
            raise ValueError("invalid source release")
        check_url(item["url"])
        check_executable(item["executable"])
        key = item["host"], item["channel"], item["version"]
        if entries.setdefault(key, item) != item:
            raise ValueError("conflicting release: increase the product revision")
        # Stable and preview may share a CDN key, never different content at one URL.
        asset = (item["bytes"], item["sha256"], item["executable"], item["executableSha256"])
        if assets.setdefault(item["url"], asset) != asset:
            raise ValueError("conflicting release at the same URL: increase the product revision")
    data["releases"] = sorted(entries.values(), reverse=True,
                              key=lambda item: tuple(map(int, item["version"].split("."))))
    return data


def candidate(args, staging=None):
    base = args.base_url.rstrip("/")
    check_url(base)
    version = args.version
    if version is not None and not re.fullmatch(VERSION, version):
        raise ValueError("expected a five-part product version")
    incoming = []
    for label, (_, default, _) in TARGETS.items():
        key = label.replace("-", "_")
        path = getattr(args, key)
        executable = getattr(args, key + "_executable")
        if path is None:
            if executable is not None:
                raise ValueError(f"--{label}-executable requires --{label}")
            continue
        version = package_version(path, label, version)
        incoming.append(release(path, label, default if executable is None else executable,
                                args.channel, base, version, staging))
    if not incoming:
        raise ValueError("supply at least one kernel ZIP")
    return merge(json.loads(args.manifest.read_bytes()), incoming)


def encode_manifest(data):
    text = json.dumps(data, indent=2) + "\n"
    if len(text.encode("utf-8")) > 2 << 20:
        raise ValueError("release manifest exceeds the SDK size limit")
    return text


def prepare(args):
    if args.go_manifest is not None:
        go = args.go_manifest.resolve()
        if go in (args.manifest.resolve(), MANIFEST.resolve()) or go.suffix != ".json":
            raise ValueError("use a separate JSON file for --go-manifest")
        if args.output_dir and go.is_relative_to(args.output_dir.resolve()):
            raise ValueError("--go-manifest must be outside --output-dir")
    output = args.output_dir
    if output is None:
        return encode_manifest(candidate(args))
    if output.is_symlink() or (output.exists() and (not output.is_dir() or any(output.iterdir()))):
        raise ValueError("--output-dir must be empty or absent")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".release-", dir=output.parent) as temp:
        kernels = Path(temp) / "kernels"
        kernels.mkdir()
        text = encode_manifest(candidate(args, kernels))
        (kernels / "releases-v1.json").write_bytes(text.encode("utf-8"))
        # Publish the complete subtree together, only after all archives pass.
        output.mkdir(exist_ok=True)
        if output.is_symlink() or any(output.iterdir()):
            raise ValueError("--output-dir must be empty or absent")
        kernels.rename(output / "kernels")
    return text


def write_go(path, text):
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with tmp:
            tmp.write(text.encode("utf-8"))
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--manifest", type=Path, default=MANIFEST, help="read-only source manifest")
    parser.add_argument("--go-manifest", type=Path, help="also write a separate Go manifest copy")
    parser.add_argument("--output-dir", type=Path, help="new or empty directory for kernels/releases-v1.json "
                        "and the supplied ZIPs only; upload the ZIPs before the manifest")
    parser.add_argument("--base-url", default="https://download.orbibrowser.com/kernels")
    parser.add_argument("--channel", required=True, choices=CHANNELS)
    parser.add_argument("--version", help="five-part product version (required for already renamed CDN ZIPs)")
    for label, (_, default, alias) in TARGETS.items():
        flags = ["--" + label]
        if alias:
            flags.append("--" + alias)
        parser.add_argument(*flags, type=Path, metavar="ZIP")
        parser.add_argument(*(flag + "-executable" for flag in flags), metavar="PATH",
                            help=f"path in ZIP (default: {default})")
    args = parser.parse_args()
    try:
        text = prepare(args)
        if args.go_manifest is not None:
            write_go(args.go_manifest, text)
        print(text, end="")
    except (ValueError, OSError, KeyError, TypeError, RuntimeError, zipfile.BadZipFile) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
