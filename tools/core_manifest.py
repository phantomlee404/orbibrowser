"""Pin final native executables from a local staging directory. Never upload."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import tempfile
import tomllib

# Protocol 1 requires this signed field. The last second of year 9999 UTC
# represents a release-bound catalog without periodic re-signing.
CATALOG_EXPIRY = 253402300799
HOSTS = ("darwin-arm64", "darwin-x64", "win32-x64", "linux-x64", "linux-arm64")


def name(host):
    return "orbi-core-" + host + (".exe" if host == "win32-x64" else "")


def matches(data, host):
    arm = host.endswith("arm64")
    if host.startswith("linux-"):
        return data[:6] == b"\x7fELF\x02\x01" and struct.unpack_from("<H", data, 18)[0] == (183 if arm else 62)
    if host.startswith("darwin-"):
        return data[:4] == b"\xcf\xfa\xed\xfe" and struct.unpack_from("<I", data, 4)[0] == (0x100000c if arm else 0x1000007)
    offset = struct.unpack_from("<I", data, 60)[0]
    return data[:2] == b"MZ" and data[offset:offset+6] == b"PE\x00\x00\x64\x86"


def check_pins(root):
    raw = (root / "contract/core.json").read_bytes()
    if raw != (root / "go/core.json").read_bytes():
        raise ValueError("Core manifests differ")
    data = json.loads(raw)
    # A stable SDK bootstrap can be older than the current Core source.
    version = data.get("version")
    if (type(data["protocol"]) is not int or data["protocol"] != 1 or not isinstance(version, str)
            or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
            or tuple(map(int, version.split("."))) < (0, 3, 0)):
        raise ValueError("Core version mismatch")
    if set(data["targets"]) != set(HOSTS):
        raise ValueError("all five Core pins are required before publishing")
    for host, pin in data["targets"].items():
        if (type(pin["bytes"]) is not int or not 128 <= pin["bytes"] <= 128 << 20
                or not re.fullmatch("[0-9a-f]{64}", pin["sha256"])):
            raise ValueError("invalid Core pin for " + host)


def generate(folder):
    targets = {}
    for host in HOSTS:
        path = folder / name(host)
        if path.is_symlink() or not path.is_file() or not 128 <= path.stat().st_size <= 128 << 20:
            raise ValueError("invalid artifact for " + host)
        data = path.read_bytes()
        if not matches(data, host):
            raise ValueError("wrong architecture for " + host)
        targets[host] = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    version = tomllib.loads((Path(__file__).resolve().parents[1] / "core/Cargo.toml").read_text())["package"]["version"]
    return dict(protocol=1, version=version, targets=targets)


def compare_readback(artifacts, readback):
    if artifacts.resolve() == readback.resolve():
        raise ValueError("use an independent readback folder")
    local = generate(artifacts)
    returned = generate(readback)
    for host in HOSTS:
        if (local["targets"][host] != returned["targets"][host]
                or (artifacts / name(host)).samefile(readback / name(host))):
            raise ValueError("Core readback differs or is not independent: " + host)
    return local


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("artifacts", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--readback", type=Path, help="directory of independently fetched CDN files")
    args = parser.parse_args()
    obj = compare_readback(args.artifacts, args.readback) if args.readback else generate(args.artifacts)
    with tempfile.NamedTemporaryFile("w", dir=args.output.parent, delete=False) as f:
        f.write(json.dumps(obj, indent=2) + "\n")
    os.replace(f.name, args.output)
