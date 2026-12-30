"""The SDK pins the Core binary; no mutable remote manifest is trusted."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

from ._guard import cache_guard
from ._progress import Progress
from ._host import HOST
from ._notice import binary, notice


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def manifest():
    file = Path(__file__).with_name("core.json")
    if not file.is_file():
        file = file.resolve().parents[2] / "contract/core.json"
    return json.loads(file.read_bytes())


def install(data=None):
    data = manifest() if data is None else data
    version = data["version"]
    if data["protocol"] != 1 or not re.fullmatch(r"\d+\.\d+\.\d+", version, re.ASCII):
        raise RuntimeError("INVALID_CORE_MANIFEST")
    pin = data["targets"].get(HOST)
    if not pin:
        raise RuntimeError("CORE_NOT_INSTALLED")
    size, digest = pin["bytes"], pin["sha256"]
    if type(size) is not int or not 0 < size <= 128 << 20 or not re.fullmatch("[a-f0-9]{64}", digest):
        raise RuntimeError("INVALID_CORE_MANIFEST")
    base = os.environ.get("ORBI_CORE_BASE_URL", "https://download.orbibrowser.com")
    if base != "https://download.orbibrowser.com" and not re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}", base):
        raise RuntimeError("INVALID_CORE_ORIGIN")
    name = "orbi-core-" + HOST + (".exe" if os.name == "nt" else "")
    folder = binary().parent
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = folder.lstat()
    if (not stat.S_ISDIR(st.st_mode) or getattr(st, "st_reparse_tag", 0) or
            os.name != "nt" and (st.st_uid != os.geteuid() or st.st_mode & 0o077)):
        raise RuntimeError("INVALID_CORE_CACHE")
    target = binary()
    with cache_guard(folder / ".guard", "Core", kernel=True) as publish:
        try:
            info = target.lstat()
        except FileNotFoundError:
            pass
        else:
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise RuntimeError("INVALID_CORE_CACHE")
            if info.st_size > 128 << 20:
                raise RuntimeError("INVALID_CORE_CACHE")
            actual = sha256(target.read_bytes()).hexdigest()
            receipt = folder / "orbi.sha256"
            if (info.st_size == size and actual == digest or
                    receipt.is_file() and receipt.read_text("ascii").strip() == actual):
                if os.name != "nt":
                    target.chmod(0o700)
                return target
            if receipt.exists():
                raise RuntimeError("CORE_INTEGRITY_FAILED")
        try:
            progress = Progress("Core", size, publish)
            opener = build_opener(_NoRedirect, ProxyHandler({}))
            opener.addheaders = [("User-Agent", f"OrbiBrowser-Python CoreBootstrap/{version}")]
            with opener.open(f"{base}/core/{version}/{name}", timeout=90) as response:
                content = bytearray()
                while len(content) <= size:
                    chunk = response.read(min(262144, size + 1 - len(content)))
                    if not chunk:
                        break
                    content.extend(chunk)
                    progress.advance(len(content))
                if response.status != 200 or len(content) != size or sha256(content).hexdigest() != digest:
                    raise RuntimeError("CORE_INTEGRITY_FAILED")
        except (OSError, ValueError) as exc:
            raise RuntimeError("CORE_DOWNLOAD_FAILED") from exc
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as f:
            temp = Path(f.name)
            try:
                f.write(content)
                f.flush()
                os.fsync(f.fileno())
                f.close()
                temp.chmod(0o700)
                temp.replace(target)
                notice(version)
            finally:
                f.close()
                temp.unlink(missing_ok=True)
        return target
