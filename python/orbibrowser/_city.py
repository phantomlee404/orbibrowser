"""SDK-owned GeoLite cache. The format and update lock are shared with JS."""

from hashlib import sha256
from importlib.util import find_spec
from io import BytesIO
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys
from threading import Thread
import time


_MIRROR = "https://raw.githubusercontent.com/P3TERX/GeoLite.mmdb/download/GeoLite2-City.mmdb"
_LIMIT = 128 * 1024 * 1024
_DAY = 86400
_WIN = os.name == "nt"
CURL = Path(os.environ["SystemRoot"]) / "System32/curl.exe" if _WIN else "/usr/bin/curl"
FLAGS = subprocess.CREATE_NO_WINDOW if _WIN else 0


def _location():
    default = (Path(os.environ["LOCALAPPDATA"]) / "OrbiBrowser/Cache" if _WIN
               else Path.home() / "Library/Caches/OrbiBrowser")
    root = Path(os.environ.get("ORBI_CACHE_ROOT", default))
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError
    folder = root / "geoip"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(not stat.S_ISDIR(p.lstat().st_mode) for p in (root, folder)):
        raise ValueError
    return folder / "GeoLite2-City.cache"


def _decode(data):
    import maxminddb
    reader = maxminddb.open_database(BytesIO(data), mode=maxminddb.MODE_FD)
    m = reader.metadata()
    if (m.database_type != "GeoLite2-City" or m.ip_version != 6
            or m.binary_format_major_version != 2 or m.node_count < 1000000):
        raise ValueError
    return reader


def _expired(epoch, now):
    return epoch <= now - 30 * _DAY or epoch > now + _DAY


def _read(file, locked=False):
    try:
        info = file.lstat()
    except FileNotFoundError:
        return None, False
    if not stat.S_ISREG(info.st_mode):
        raise ValueError
    if not 64 < info.st_size <= _LIMIT + 64:
        return None, False
    with file.open("rb") as stream:
        digest, data = stream.read(64), stream.read(_LIMIT + 1)
    if len(data) > _LIMIT or sha256(data).hexdigest().encode() != digest:
        return None, False
    reader = _decode(data)
    now = time.time()
    epoch = reader.metadata().build_epoch
    if _expired(epoch, now):
        reader.close()
        if locked and epoch <= now - 30 * _DAY:
            file.unlink()
        return None, False
    age = now - info.st_mtime
    return reader, not 0 <= age < 30 * _DAY or (now - epoch >= 23 * _DAY and age >= _DAY)


def _update(file, background):
    lock = file.with_name(file.name + ".sdk-lock")
    deadline = time.monotonic() + 400
    while True:
        try:
            lock.touch(mode=0o600, exist_ok=False)
            break
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise
            try:
                info = lock.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(info.st_mode):
                raise
            if time.time() - info.st_mtime > 450:
                lock.unlink(missing_ok=True)
            elif background:
                return
            else:
                time.sleep(0.1)
    temp = file.with_name(file.name + "." + secrets.token_hex(16))
    try:
        old, stale = _read(file, locked=True)
        if old and not stale:
            return old
        status = subprocess.check_output([
            CURL, "-q", "--silent", "--fail", "--proto", "=https", "--connect-timeout", "15",
            "--max-time", "360", "--retry", "1", "--retry-max-time", "30", "--max-filesize",
            str(_LIMIT), "--output", temp, "--write-out", "%{http_code}", _MIRROR,
        ], timeout=395, creationflags=FLAGS, stderr=subprocess.DEVNULL)
        info = temp.lstat()
        if status != b"200" or not stat.S_ISREG(info.st_mode) or info.st_size > _LIMIT:
            raise ValueError
        data = temp.read_bytes()
        reader = _decode(data)
        epoch = reader.metadata().build_epoch
        if (_expired(epoch, time.time())
                or (old and epoch < old.metadata().build_epoch)):
            raise ValueError
        with temp.open("wb") as stream:
            stream.write(sha256(data).hexdigest().encode())
            stream.write(data)
        temp.replace(file)
        return reader
    finally:
        temp.unlink(missing_ok=True)
        lock.unlink(missing_ok=True)


def city_reader():
    if find_spec("maxminddb") is None:
        raise RuntimeError("GeoIP requires orbibrowser[geoip]")
    try:
        file = _location()
        reader, stale = _read(file)
        if not reader:
            return _update(file, False)
        if stale:
            try:
                child = subprocess.Popen(
                    [sys.executable, "-B", __file__, "--refresh"], creationflags=FLAGS,
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, start_new_session=not _WIN,
                )
                Thread(target=child.wait, daemon=True).start()
            except (OSError, RuntimeError):
                pass
        return reader
    except Exception:
        raise RuntimeError("GEOIP_UNAVAILABLE") from None


if __name__ == "__main__" and sys.argv[1:] == ["--refresh"]:
    _update(_location(), True)
