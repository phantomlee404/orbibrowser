"""Install only publisher-pinned bundles, using the same cache layout as JS."""

from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import tempfile
import time
import zipfile
import zlib
from urllib.parse import urlsplit

from ._city import CURL, FLAGS
from ._host import HOST, HOST_LABELS
from ._progress import Progress, stage

_WIN = os.name == "nt"
_CDN = "https://download.orbibrowser.com/kernels"
_MAX_MANIFEST = 2 << 20
_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+")
_MAJOR = re.compile(r"[0-9]+")


def _digest(file):
    result = hashlib.sha256()
    with file.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            result.update(chunk)
    return result.hexdigest()


def _bundled_manifest():
    path = Path(__file__).resolve().with_name("releases-v1.json")
    if not path.is_file():
        path = path.parents[2] / "contract/releases-v1.json"
    return path.read_bytes()


def _fetch_manifest():
    # Only transport failures and unavailable services may use the bundled copy.
    try:
        response = subprocess.run([
            CURL, "-q", "--silent", "--proto", "=https", "--max-redirs", "0",
            "--max-time", "10", "--max-filesize", str(_MAX_MANIFEST),
            "--write-out", "%{http_code}", "--url", f"{_CDN}/releases-v1.json",
        ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=FLAGS, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    body, status = response.stdout[:-3], response.stdout[-3:]
    # curl uses exit code 63 when the advertised or received file exceeds the limit.
    if response.returncode == 63 or len(body) > _MAX_MANIFEST or status.startswith(b"3"):
        raise ValueError("INVALID_RELEASE_MANIFEST")
    if response.returncode or status.startswith((b"4", b"5")):
        return None
    if status != b"200":
        raise ValueError("INVALID_RELEASE_MANIFEST")
    return body


def _release_url(item):
    return f"{_CDN}/{item['version']}/OrbiBrowser-{HOST_LABELS[item['host']]}.zip"


def _validate_release(item, private_manifest):
    fields = ("host", "channel", "version", "url", "sha256", "executableSha256", "executable")
    if (not isinstance(item, dict) or not all(isinstance(item.get(k), str) for k in fields)
            or item["host"] not in HOST_LABELS or item["channel"] not in ("stable", "preview")
            or not _VERSION.fullmatch(item["version"])
            or not all(re.fullmatch("[a-f0-9]{64}", item[k]) for k in ("sha256", "executableSha256"))
            or not all(re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9._ -]*", p) and not p.endswith((".", " "))
                       for p in item["executable"].split("/"))
            or type(item.get("bytes")) is not int or not 0 < item["bytes"] <= 2**31):
        raise ValueError("INVALID_RELEASE_MANIFEST")
    if not private_manifest and item["url"] != _release_url(item):
        raise ValueError("INVALID_KERNEL_URL")
    try:
        if re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", item["url"]):
            raise ValueError
        url = urlsplit(item["url"])
        local = url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost", "::1")
        valid = url.scheme == "https" or (private_manifest and local)
        if (not valid or not url.hostname or url.username is not None or url.password is not None
                or url.fragment or url.port == 0):
            raise ValueError
    except ValueError:
        raise ValueError("INVALID_KERNEL_URL") from None


def _releases():
    override = os.environ.get("ORBI_RELEASE_MANIFEST")
    fallback = False
    if override is not None:
        path = Path(override)
        try:
            if not path.is_absolute() or not path.is_file():
                raise ValueError("INVALID_RELEASE_MANIFEST")
            with path.open("rb") as file:
                raw = file.read(_MAX_MANIFEST + 1)
        except OSError:
            raise ValueError("INVALID_RELEASE_MANIFEST") from None
    else:
        raw = _fetch_manifest()
        if raw is None:
            fallback = True
            raw = _bundled_manifest()
    try:
        if len(raw) > _MAX_MANIFEST:
            raise ValueError
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        raise ValueError("INVALID_RELEASE_MANIFEST") from None
    if (not isinstance(data, dict) or type(data.get("version")) is not int
            or data["version"] != 1 or not isinstance(data.get("releases"), list)):
        raise ValueError("INVALID_RELEASE_MANIFEST")
    if fallback and not data["releases"]:
        raise RuntimeError("RELEASE_MANIFEST_UNAVAILABLE")
    seen = set()
    for item in data["releases"]:
        _validate_release(item, private_manifest=override is not None)
        key = (item["host"], item["channel"], item["version"])
        if key in seen:
            raise ValueError("INVALID_RELEASE_MANIFEST")
        seen.add(key)
    return data["releases"]


def _select(version, channel):
    if HOST not in HOST_LABELS:
        raise RuntimeError("UNSUPPORTED_HOST")
    if channel not in ("stable", "preview") or (version is not None and (
            not isinstance(version, str) or not (_VERSION.fullmatch(version) or _MAJOR.fullmatch(version)))):
        raise ValueError("INVALID_KERNEL_VERSION")
    candidates = (r for r in _releases() if r["host"] == HOST and r["channel"] == channel and
                  (version is None or version == r["version"] or version == r["version"].split(".")[0]))
    item = max(candidates, key=lambda r: tuple(map(int, r["version"].split("."))), default=None)
    if item is None:
        raise RuntimeError("KERNEL_NOT_PUBLISHED")
    return {**item, "local": urlsplit(item["url"]).scheme == "http"}


def _check(directory, item):
    exe = directory / item["executable"]
    if (not stat.S_ISDIR(directory.lstat().st_mode) or not stat.S_ISREG(exe.lstat().st_mode)
            or exe.resolve() != directory.resolve() / item["executable"]
            or not os.access(exe, os.X_OK) or _digest(exe) != item["executableSha256"]):
        raise RuntimeError("INVALID_KERNEL_EXECUTABLE")
    return str(exe)


def _lock_io(work):
    # Windows may report access denied while another waiter finishes deleting.
    for attempt in range(5):
        try:
            return work()
        except PermissionError:
            if not _WIN or attempt == 4:
                raise
            time.sleep(.025 * (attempt + 1))


def _release(lock, marker):
    try:
        if marker:
            _lock_io((lock / marker).unlink)
        _lock_io(lock.rmdir)
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST):
            raise


@contextmanager
def _install_lock(directory, staging):
    # Same nonempty directory and unique owner marker as typescript/kernel.ts.
    lock = directory.with_name(directory.name + ".install-lock")
    marker = secrets.token_hex(16)
    pending = staging / "pending"
    pending.mkdir(mode=0o700)
    (pending / marker).touch(mode=0o600, exist_ok=False)
    deadline = time.monotonic() + 930
    while not directory.exists() and not directory.is_symlink():
        if time.monotonic() >= deadline:
            raise RuntimeError("KERNEL_INSTALL_TIMEOUT")
        try:
            info = _lock_io(lock.lstat)
        except FileNotFoundError:
            os.utime(pending)
            try:
                pending.rename(lock)
            except OSError as error:
                if error.errno not in (errno.EEXIST, errno.ENOTEMPTY, errno.EACCES, errno.EPERM):
                    raise
                if not lock.exists() and not directory.exists():
                    raise
            else:
                try:
                    yield
                finally:
                    _release(lock, marker)
                return
        else:
            if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_reparse_tag", 0):
                raise RuntimeError("INVALID_KERNEL_CACHE")
            if time.time() - info.st_mtime > 900:
                try:
                    names = _lock_io(lambda: os.listdir(lock))
                    current = _lock_io(lock.lstat)
                except FileNotFoundError:
                    continue
                if len(names) > 1 or (names and not re.fullmatch("[a-f0-9]{32}", names[0])):
                    raise RuntimeError("INVALID_KERNEL_CACHE")
                if stat.S_ISDIR(current.st_mode) and current.st_mtime_ns == info.st_mtime_ns:
                    _release(lock, names[0] if names else None)
                continue
        time.sleep(.15)
    yield


def select_release(browser_version=None, release_channel="stable"):
    return _select(browser_version, release_channel)


def _cleanup_kernels(kernels, protected_name=None):
    try:
        entries = list(kernels.iterdir())
    except FileNotFoundError:
        return
    groups = {}
    for entry in entries:
        match = re.fullmatch(r"(.+)-([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)-([0-9a-f]{16})", entry.name)
        if not match or match.group(1) != HOST:
            continue
        try:
            info = entry.lstat()
        except OSError:
            continue
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
            continue
        groups.setdefault(match.group(2).split(".")[0], {}).setdefault(match.group(2), []).append(entry)
    keep = set()
    for versions in groups.values():
        ordered = sorted(versions, key=lambda v: tuple(map(int, v.split("."))), reverse=True)
        keep.update(ordered[:2])
    for version, directories in ((v, dirs) for vs in groups.values() for v, dirs in vs.items()):
        if version in keep:
            continue
        for directory in directories:
            if directory.name == protected_name:
                continue
            try:
                shutil.rmtree(directory)
            except OSError:
                pass


def _unpack_linux(archive, bundle, executable):
    # zipfile.extractall does not restore executable bits for the helper binaries.
    deadline = time.monotonic() + 240
    with zipfile.ZipFile(archive) as source:
        for entry in source.infolist():
            name = entry.filename.removesuffix("/")
            mode = entry.external_attr >> 16
            expected = stat.S_IFDIR if entry.is_dir() else stat.S_IFREG
            if (entry.orig_filename != entry.filename or "\\" in name or ":" in name
                    or any(part in ("", ".", "..") for part in name.split("/"))
                    or stat.S_IFMT(mode) not in (0, expected)):
                raise RuntimeError("INVALID_KERNEL_ARCHIVE")
            target = bundle / name
            if entry.is_dir():
                target.mkdir(mode=0o700, parents=True, exist_ok=True)
                continue
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with source.open(entry) as src, target.open("xb") as dst:
                while chunk := src.read(1024 * 1024):
                    if time.monotonic() > deadline:
                        raise RuntimeError("INVALID_KERNEL_ARCHIVE")
                    dst.write(chunk)
            target.chmod(0o700 if mode & 0o111 or name == executable else 0o600)


def _cache_root():
    if "ORBI_CACHE_ROOT" in os.environ:
        return Path(os.environ["ORBI_CACHE_ROOT"])
    if HOST.startswith("linux-"):
        xdg = Path(os.environ.get("XDG_CACHE_HOME", ""))
        return (xdg if xdg.is_absolute() else Path.home() / ".cache") / "OrbiBrowser"
    if _WIN:
        return Path(os.environ["LOCALAPPDATA"]) / "OrbiBrowser/Cache"
    return Path.home() / "Library/Caches/OrbiBrowser"


def install_kernel(*, browser_version=None, release_channel="stable"):
    return _install(_select(browser_version, release_channel))


def _install(item):
    root = _cache_root()
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("INVALID_KERNEL_CACHE")
    kernels = root / "kernels"
    kernels.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(not stat.S_ISDIR(p.lstat().st_mode) for p in (root, kernels)):
        raise ValueError("INVALID_KERNEL_CACHE")
    directory = kernels / f"{HOST}-{item['version']}-{item['sha256'][:16]}"
    if directory.is_symlink() or directory.exists():
        result = _check(directory, item)
        _cleanup_kernels(kernels, directory.name)
        return result
    with tempfile.TemporaryDirectory(dir=kernels, prefix=".install-") as temp, _install_lock(directory, Path(temp)):
        if directory.is_symlink() or directory.exists():
            result = _check(directory, item)
            _cleanup_kernels(kernels, directory.name)
            return result
        archive = Path(temp) / "kernel.zip"
        bundle = Path(temp) / "bundle"
        bundle.mkdir(mode=0o700)
        protocols = ["--proto", "=https"]
        if item["local"]:
            protocols = ["--noproxy", "*", "--proto", "=http"]
        # Send possibly signed URLs via a single quoted curl config entry on stdin.
        config = "url = " + json.dumps(item["url"], ensure_ascii=False) + "\n"
        progress = Progress(f"kernel {item['version']} ({HOST})", item["bytes"])
        with progress.track(archive, item["bytes"]):
            try:
                response = subprocess.run([
                    CURL, "-q", "--silent", "--fail", "--globoff", *protocols, "--max-time", "600",
                    "--max-filesize", str(item["bytes"]), "--output", archive, "--write-out",
                    "%{http_code}", "--config", "-"], input=config.encode(), stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL, check=True, creationflags=FLAGS, timeout=605)
            except (OSError, subprocess.SubprocessError):
                raise RuntimeError("KERNEL_DOWNLOAD_FAILED") from None
            if response.stdout != b"200":
                raise RuntimeError("KERNEL_DOWNLOAD_FAILED")
        stage("Verifying kernel archive")
        if archive.stat().st_size != item["bytes"] or _digest(archive) != item["sha256"]:
            raise RuntimeError("INVALID_KERNEL_ARCHIVE")
        stage("Extracting kernel")
        try:
            if HOST.startswith("linux-"):
                _unpack_linux(archive, bundle, item["executable"])
            else:
                unpack = ([Path(os.environ["SystemRoot"]) / "System32/tar.exe", "-xf", archive, "-C", bundle]
                          if _WIN else ["/usr/bin/ditto", "-x", "-k", archive, bundle])
                subprocess.run(unpack, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               creationflags=FLAGS, check=True, timeout=240)
        except (zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, FileExistsError,
                EOFError, RuntimeError, ValueError):
            raise RuntimeError("INVALID_KERNEL_ARCHIVE") from None
        except (OSError, subprocess.SubprocessError):
            raise RuntimeError("KERNEL_UNPACK_FAILED") from None
        _check(bundle, item)
        try:
            bundle.rename(directory)
        except OSError:
            if not directory.is_dir():
                raise
        result = _check(directory, item)
        _cleanup_kernels(kernels, directory.name)
        stage("Kernel ready")
        return result


def executable(selection, *, release=None):
    if "ORBI_EXECUTABLE_PATH" not in os.environ:
        if release is not None:
            return _install(release)
        return install_kernel(browser_version=selection.get("browserVersion"),
                              release_channel=selection.get("releaseChannel", "stable"))
    if selection:
        raise ValueError("KERNEL_SELECTION_CONFLICT")
    path = Path(os.environ["ORBI_EXECUTABLE_PATH"])
    if not path.is_absolute() or not path.is_file():
        raise RuntimeError("INVALID_EXECUTABLE_PATH")
    return str(path)
