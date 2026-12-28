"""Download and incrementally reconcile managed fonts under ~/.orbibrowser/fonts."""

from contextlib import nullcontext
from hashlib import sha256
import gzip
from io import BytesIO
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
from threading import Thread
import time
from urllib.parse import urlsplit
import zlib

from ._city import CURL, FLAGS
from ._progress import Progress, stage
from ._environment import TARGET_PLATFORMS, default_target_platform, font_platform

_MAX_CATALOG_COMPRESSED = 2 * 1024 * 1024
_MAX_CATALOG_JSON = 8 * 1024 * 1024
_MAX_FILE_SIZE = 512 * 1024 * 1024
_MAX_TOTAL_SIZE = 2 * 1024 * 1024 * 1024
_MAX_FILES = 4096
_MAX_FACES = 256
_SHA = re.compile("[0-9a-f]{64}")
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.-]*")
_FACE_KEYS = {"index", "family", "fullName", "postScriptName"}


def _base_url():
    raw = os.environ.get("ORBI_FONT_BASE_URL", "https://download.orbibrowser.com")
    try:
        url = urlsplit(raw)
    except ValueError:
        raise ValueError("INVALID_FONT_BASE_URL") from None
    loopback = url.hostname in ("127.0.0.1", "localhost", "::1")
    local = "ORBI_FONT_BASE_URL" in os.environ and url.scheme == "http" and loopback
    if ((url.scheme != "https" and not local) or not url.hostname or url.username or url.password
            or url.query or url.fragment or url.path not in ("", "/")):
        raise ValueError("INVALID_FONT_BASE_URL")
    return f"{url.scheme}://{url.netloc}", local


def font_root():
    root = Path(os.environ.get("ORBI_FONT_ROOT", Path.home() / ".orbibrowser" / "fonts"))
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("INVALID_FONT_ROOT")
    return root


def _font_filename(name):
    if (not isinstance(name, str) or not name or len(name.encode()) > 255
            or _NAME.fullmatch(name) is None):
        return False
    dot = name.rfind(".")
    if dot <= 0 or name[dot:].lower() not in (".ttf", ".otf", ".ttc", ".otc"):
        return False
    stem = name[:name.find(".")].rstrip(" ").upper()
    return stem not in ("CON", "PRN", "AUX", "NUL") and re.fullmatch(r"(?:COM|LPT)[1-9]", stem) is None


def _valid_name(value):
    return (isinstance(value, str) and 0 < len(value) <= 1024 and len(value.encode()) <= 1024
            and value == value.strip() and re.search(r"[\x00-\x1f\x7f]", value) is None)


def _validate_faces(faces):
    if not isinstance(faces, list) or not 0 < len(faces) <= _MAX_FACES:
        raise RuntimeError("INVALID_FONT_CATALOG")
    indexes = set()
    for face in faces:
        if (not isinstance(face, dict) or set(face) != _FACE_KEYS
                or type(face["index"]) is not int or not 0 <= face["index"] <= 65535
                or face["index"] in indexes or not _valid_name(face["family"])
                or not _valid_name(face["fullName"]) or not _valid_name(face["postScriptName"])):
            raise RuntimeError("INVALID_FONT_CATALOG")
        indexes.add(face["index"])


def parse_catalog(data):
    if (not isinstance(data, bytes) or not 18 <= len(data) <= _MAX_CATALOG_COMPRESSED
            or data[:2] != b"\x1f\x8b"):
        raise RuntimeError("INVALID_FONT_CATALOG")
    try:
        with gzip.GzipFile(fileobj=BytesIO(data)) as stream:
            raw = stream.read(_MAX_CATALOG_JSON + 1)
    except (OSError, EOFError, ValueError, zlib.error):
        raise RuntimeError("INVALID_FONT_CATALOG") from None
    if len(raw) > _MAX_CATALOG_JSON:
        raise RuntimeError("INVALID_FONT_CATALOG")
    try:
        value = json.loads(raw)
    except ValueError:
        raise RuntimeError("INVALID_FONT_CATALOG") from None
    if (not isinstance(value, dict) or set(value) != {"version", "files"}
            or type(value["version"]) is not int or value["version"] <= 0
            or not isinstance(value["files"], list) or not 0 < len(value["files"]) <= _MAX_FILES):
        raise RuntimeError("INVALID_FONT_CATALOG")
    names = set()
    total = 0
    files = []
    for entry in value["files"]:
        if (not isinstance(entry, dict) or set(entry) != {"name", "sizeBytes", "sha256", "faces"}
                or not _font_filename(entry["name"])
                or type(entry["sizeBytes"]) is not int
                or not 12 <= entry["sizeBytes"] <= _MAX_FILE_SIZE
                or not isinstance(entry["sha256"], str) or _SHA.fullmatch(entry["sha256"]) is None):
            raise RuntimeError("INVALID_FONT_CATALOG")
        _validate_faces(entry["faces"])
        folded = entry["name"].lower()
        if folded in names:
            raise RuntimeError("INVALID_FONT_CATALOG")
        names.add(folded)
        total += entry["sizeBytes"]
        if total > _MAX_TOTAL_SIZE:
            raise RuntimeError("INVALID_FONT_CATALOG")
        files.append({"name": entry["name"], "sizeBytes": entry["sizeBytes"],
                      "sha256": entry["sha256"], "faces": entry["faces"]})
    return {"version": value["version"], "files": files}


def _digest(file):
    result = sha256()
    with file.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            result.update(chunk)
    return result.hexdigest()


def _matches(file, entry):
    try:
        info = file.lstat()
    except FileNotFoundError:
        return False
    if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
            or info.st_size != entry["sizeBytes"]):
        return False
    return _digest(file) == entry["sha256"]


def _read_local_catalog(file):
    try:
        info = file.lstat()
        if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
                or info.st_size > _MAX_CATALOG_COMPRESSED):
            return None
        return parse_catalog(file.read_bytes())
    except (OSError, RuntimeError):
        return None


def _catalog_matches(directory, catalog):
    return all(_matches(directory / entry["name"], entry) for entry in catalog["files"])


def _protocols(local):
    return ["--noproxy", "*", "--proto", "=http"] if local else [
        "--location", "--max-redirs", "4", "--proto", "=https", "--proto-redir", "=https"]


def _download(url, destination, max_bytes, local, timeout):
    try:
        result = subprocess.run([
            CURL, "-q", "--silent", "--fail", *_protocols(local), "--connect-timeout", "15",
            "--max-time", str(timeout), "--max-filesize", str(max_bytes), "--output", str(destination),
            "--write-out", "%{http_code}", "--url", url,
        ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=FLAGS, timeout=timeout + 5)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("FONT_DOWNLOAD_FAILED") from None
    if result.stdout != b"200":
        raise RuntimeError("FONT_DOWNLOAD_FAILED")
    try:
        info = Path(destination).lstat()
    except OSError:
        raise RuntimeError("FONT_DOWNLOAD_FAILED") from None
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_size > max_bytes:
        raise RuntimeError("FONT_DOWNLOAD_FAILED")


def _ensure_dir(directory, mode=0o700):
    directory.mkdir(mode=mode, parents=True, exist_ok=True)
    try:
        info = directory.lstat()
    except OSError:
        raise RuntimeError("INVALID_FONT_ROOT") from None
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise RuntimeError("INVALID_FONT_ROOT")


def _remove_file(file):
    try:
        info = file.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise RuntimeError("INVALID_FONT_PACK")
    file.unlink()


class _Lock:
    def __init__(self, directory, background):
        self.background = background
        self.file = directory / ".sync-lock"
        self.owner = secrets.token_hex(16)

    def __enter__(self):
        deadline = time.monotonic() + 630
        last = None
        while True:
            try:
                fd = os.open(self.file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                try:
                    os.write(fd, self.owner.encode())
                finally:
                    os.close(fd)
                return self
            except FileExistsError:
                if time.monotonic() >= deadline:
                    raise RuntimeError("FONT_SYNC_TIMEOUT") from None
                try:
                    info = self.file.lstat()
                except FileNotFoundError:
                    continue
                if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
                    raise RuntimeError("INVALID_FONT_ROOT")
                if info.st_mtime_ns != last:
                    last = info.st_mtime_ns
                    deadline = time.monotonic() + 630
                # Go prefetch workers use a short, renewable "bg:" + 32 hex lease.
                age = time.time() - info.st_mtime
                abandoned = age > 600
                if not abandoned and info.st_size == 35 and age > 15:
                    try:
                        abandoned = self.file.read_bytes().startswith(b"bg:")
                    except FileNotFoundError:
                        continue
                if abandoned:
                    try:
                        current = self.file.lstat()
                        if os.path.samestat(info, current) and info.st_mtime_ns == current.st_mtime_ns:
                            self.file.unlink()
                    except FileNotFoundError:
                        pass
                    continue
                if self.background:
                    return None
                time.sleep(.1)

    def refresh(self):
        if self.file.read_text() != self.owner:
            raise RuntimeError("FONT_SYNC_TIMEOUT")
        os.utime(self.file)

    def __exit__(self, *exc):
        try:
            if self.file.read_text() == self.owner:
                self.file.unlink()
        except OSError:
            pass


def sync_fonts(platform=None, root=None, *, background=False):
    platform = platform or default_target_platform()
    if platform not in TARGET_PLATFORMS:
        raise ValueError("INVALID_TARGET_PLATFORM")
    folder = font_platform(platform)
    root = Path(root) if root is not None else font_root()
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("INVALID_FONT_ROOT")
    _ensure_dir(root)
    directory = root / folder
    _ensure_dir(directory)
    origin, local = _base_url()
    catalog_url = f"{origin}/fonts/{folder}/catalog"
    with _Lock(directory, background) as lock:
        catalog_path = directory / "catalog"
        if lock is None or (background and catalog_path.is_file()):
            return
        catalog_temp = directory / f".catalog.{secrets.token_hex(8)}.download"
        try:
            _remove_file(catalog_temp)
            _download(catalog_url, catalog_temp, _MAX_CATALOG_COMPRESSED, local, 30)
            fetched_bytes = catalog_temp.read_bytes()
            fetched = parse_catalog(fetched_bytes)
        except RuntimeError as error:
            try:
                _remove_file(catalog_temp)
            except (OSError, RuntimeError):
                pass
            if str(error) == "INVALID_FONT_CATALOG":
                raise
            local_catalog = _read_local_catalog(catalog_path)
            if local_catalog and _catalog_matches(directory, local_catalog):
                return {"updated": False, "offline": True, "version": local_catalog["version"],
                        "files": len(local_catalog["files"]), "downloaded": 0}
            raise RuntimeError("FONT_CATALOG_UNAVAILABLE") from None
        finally:
            try:
                _remove_file(catalog_temp)
            except (OSError, RuntimeError):
                pass
        try:
            previous_bytes = catalog_path.read_bytes()
        except OSError:
            previous_bytes = None
        old_catalog = _read_local_catalog(catalog_path) if previous_bytes is not None else None
        missing = [entry for entry in fetched["files"] if not _matches(directory / entry["name"], entry)]
        label = {"macos": "macOS", "android": "Android", "windows": "Windows"}[platform] + " fonts"
        progress = None
        if missing and not background:
            progress = Progress(label, sum(entry["sizeBytes"] for entry in missing))
        pending = []
        for entry in missing:
            lock.refresh()
            target = directory / entry["name"]
            temp = directory / (entry["name"] + ".new")
            _remove_file(temp)
            url = f"{origin}/fonts/{folder}/objects/{entry['sha256']}"
            with progress.track(temp, entry["sizeBytes"]) if progress else nullcontext():
                _download(url, temp, entry["sizeBytes"], local, 120)
            info = temp.lstat()
            if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
                    or info.st_size != entry["sizeBytes"]
                    or _digest(temp) != entry["sha256"]):
                try:
                    _remove_file(temp)
                except (OSError, RuntimeError):
                    pass
                raise RuntimeError("INVALID_FONT_FILE")
            pending.append((entry, target, temp, target.with_name(target.name + ".old")))
        lock.refresh()
        if progress:
            stage(f"Installing verified {label}")
        for _, target, temp, old in pending:
            _remove_file(old)
            try:
                existing = target.lstat()
            except FileNotFoundError:
                existing = None
            if existing is not None:
                if not stat.S_ISREG(existing.st_mode) or stat.S_ISLNK(existing.st_mode):
                    raise RuntimeError("INVALID_FONT_PACK")
                os.replace(target, old)
            os.replace(temp, target)
        same_catalog = previous_bytes is not None and previous_bytes == fetched_bytes
        if not same_catalog:
            temp_catalog = directory / f".catalog.{secrets.token_hex(8)}.tmp"
            try:
                with os.fdopen(os.open(temp_catalog, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
                    stream.write(fetched_bytes)
                os.replace(temp_catalog, catalog_path)
            except BaseException:
                try:
                    temp_catalog.unlink()
                except OSError:
                    pass
                raise
        for _, _, _, old in pending:
            _remove_file(old)
        if old_catalog:
            current = {entry["name"].lower() for entry in fetched["files"]}
            for old in old_catalog["files"]:
                if old["name"].lower() in current:
                    continue
                _remove_file(directory / old["name"])
                _remove_file(directory / (old["name"] + ".new"))
                _remove_file(directory / (old["name"] + ".old"))
        if progress:
            stage(f"{label} ready")
        return {"updated": bool(pending) or not same_catalog, "offline": False,
                "version": fetched["version"], "files": len(fetched["files"]),
                "downloaded": len(pending)}


def _prefetch(platforms):
    for platform in platforms:
        try:
            sync_fonts(platform, background=True)
        except Exception:
            pass  # Foreground sync retries and reports failures if the pack is needed.


def prefetch_fonts(active):
    """Run outside the caller so even a short script can warm the other caches."""
    if os.environ.get("ORBI_PREFETCH_FONTS") == "0":
        return
    try:
        root = font_root()
        targets = [p for p in TARGET_PLATFORMS if p != active and
                   not (root / font_platform(p) / "catalog").is_file()]
        if not targets:
            return
        env = {k: v for k, v in os.environ.items() if k.upper() != "ORBI_LICENSE_KEY"}
        code = ("import sys; sys.path.insert(0, sys.argv[1]); "
                "from orbibrowser._fonts import _prefetch; _prefetch(sys.argv[2:])")
        child = subprocess.Popen(
            [sys.executable, "-I", "-S", "-B", "-c", code, str(Path(__file__).resolve().parents[1]), *targets],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=FLAGS, start_new_session=os.name != "nt")
        Thread(target=child.wait, daemon=True).start()
    except (OSError, RuntimeError, ValueError):
        pass
