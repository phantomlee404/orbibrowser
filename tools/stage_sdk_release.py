"""Export tracked HEAD to a new directory and version only that disposable copy."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import tomllib

from core_manifest import check_pins

NUMBER = r"(?:0|[1-9][0-9]*)"
TAG = re.compile(rf"v({NUMBER}\.{NUMBER}\.{NUMBER})")
MODULE = "github.com/phantomlee404/orbibrowser/go"


def stage(tag: str, target: Path) -> None:
    match = TAG.fullmatch(tag)
    if not match:
        raise ValueError("expected a stable vMAJOR.MINOR.PATCH tag")
    version = match[1]
    target.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryFile() as stream:
        subprocess.run(["git", "archive", "--format=tar", "HEAD"], stdout=stream, check=True)
        stream.seek(0)
        with tarfile.open(fileobj=stream) as archive:
            if any(not (item.isfile() or item.isdir()) for item in archive.getmembers()):
                raise ValueError("release source must contain only directories and regular files")
            archive.extractall(target, filter="data")

    project = target / "pyproject.toml"
    source = project.read_text(encoding="utf-8")
    py = tomllib.loads(source)["project"]
    npm = target / "package.json"
    lock = target / "package-lock.json"
    pkg = json.loads(npm.read_bytes())
    locked = json.loads(lock.read_bytes())
    root = locked["packages"][""]
    if (py["name"] != "orbibrowser" or pkg["name"] != "orbibrowser" or
            root["name"] != pkg["name"] or locked["name"] != pkg["name"] or
            (target / "go/go.mod").read_text().splitlines()[0] != f"module {MODULE}"):
        raise ValueError("unexpected package identity")
    if (target / "contract/releases.json").read_bytes() != (target / "go/releases.json").read_bytes():
        raise ValueError("embedded release manifests differ")

    check_pins(target)

    current = f'version = "{py["version"]}"'
    if source.count(current) != 1:
        raise ValueError("expected one static Python project version")
    project.write_text(source.replace(current, f'version = "{version}"'), encoding="utf-8")
    pkg["version"] = locked["version"] = root["version"] = version
    pkg.pop("private", None)
    for path, data in ((npm, pkg), (lock, locked)):
        path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tag")
    parser.add_argument("target", type=Path)
    args = parser.parse_args()
    try:
        stage(args.tag, args.target)
    except (ValueError, OSError, KeyError) as exc:
        parser.error(str(exc))
