"""Compare publishable archives to the staged source and build without extracting them."""
import argparse
from email.parser import BytesParser
import json
from pathlib import Path
import stat
import tarfile
import tomllib
import zipfile


def archive_files(path, prefix):
    files = {}

    def add(name, regular, read):
        if not regular or not name.startswith(prefix) or name[len(prefix):] in files:
            raise ValueError(f"unexpected or duplicate archive member: {name}")
        files[name[len(prefix):]] = read()

    if path.suffix == ".whl":
        with zipfile.ZipFile(path) as z:
            for item in z.infolist():
                mode = stat.S_IFMT(item.external_attr >> 16)
                add(item.filename, mode in (0, stat.S_IFREG), lambda: z.read(item))
    else:
        with tarfile.open(path, "r:gz") as t:
            for item in t:
                add(item.name, item.isfile(), lambda: t.extractfile(item).read())
    return files


def compare(files, sources, generated=()):
    unexpected = files.keys() ^ (sources.keys() | set(generated))
    if unexpected:
        raise ValueError(f"archive file list differs: {sorted(unexpected)}")
    for name, source in sources.items():
        if files[name] != source.read_bytes():
            raise ValueError(f"packaged file differs: {name}")


def verify(root, pypi, npm):
    project = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    pkg = json.loads((root / "package.json").read_bytes())
    version = project["version"]
    if (pkg.get("private") or pkg["name"] != "orbibrowser" or project["name"] != pkg["name"]
            or version != pkg["version"]):
        raise ValueError("not a staged SDK release")
    base = "orbibrowser-" + version
    whl = archive_files(pypi / (base + "-py3-none-any.whl"), "")
    src = archive_files(pypi / (base + ".tar.gz"), base + "/")
    node = archive_files(npm / (base + ".tgz"), "package/")
    info = base + ".dist-info/"
    for data in (src["PKG-INFO"], whl[info + "METADATA"]):
        meta = BytesParser().parsebytes(data)
        if meta["Name"] != pkg["name"] or meta["Version"] != version:
            raise ValueError("package metadata differs")

    docs = {"LICENSE": root / "LICENSE", "README.md": root / "README.md"}
    contracts = {"contract/" + n: root / "contract" / n
                 for n in ("core.json", "options.json", "releases.json")}
    py = {"python/orbibrowser/" + p.name: p for p in (root / "python/orbibrowser").glob("*.py")}
    sdist = {**docs, **contracts, **py, "pyproject.toml": root / "pyproject.toml"}
    if ".gitignore" in src:
        sdist[".gitignore"] = root / ".gitignore"
    compare(src, sdist, ["PKG-INFO"])
    wheel = {"orbibrowser/" + p.name: p for p in [*py.values(), *contracts.values()]}
    wheel[info + "licenses/LICENSE"] = root / "LICENSE"
    compare(whl, wheel, [info + n for n in ("METADATA", "RECORD", "WHEEL")])
    js = {**docs, **contracts, "package.json": root / "package.json"}
    for pattern in ("dist/typescript/*.js", "dist/typescript/*.d.ts", "dist/cli/*.js", "docs/*.md"):
        js.update({p.relative_to(root).as_posix(): p for p in root.glob(pattern)})
    compare(node, js)
    for entry in (pkg["exports"]["."]["default"], pkg["types"], pkg["bin"]["orbi"]):
        if entry.removeprefix("./") not in node:
            raise ValueError(f"missing Node entry point: {entry}")
    print(f"SDK {version}: wheel, sdist and npm package match staged files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pypi", type=Path)
    parser.add_argument("npm", type=Path)
    args = parser.parse_args()
    verify(Path(__file__).resolve().parents[1], args.pypi, args.npm)
