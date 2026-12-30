"""Exchange the kernel challenge for a short-lived, scoped launch grant."""

import json
import os
import re
import secrets
import stat
import subprocess

from ._city import CURL, FLAGS
from ._host import HOST
from ._profile import profile_root


def _installation():
    root = profile_root()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = root.lstat()
    if (not stat.S_ISDIR(info.st_mode) or getattr(info, "st_reparse_tag", 0)
            or (os.name != "nt" and (info.st_uid != os.geteuid() or info.st_mode & 0o077))):
        raise ValueError("INVALID_PROFILE_DIRECTORY")
    file = root / ".orbi-device"
    try:
        entry = file.lstat()
    except FileNotFoundError:
        temp = file.with_suffix("." + secrets.token_hex(16))
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
            stream.write(secrets.token_hex(16).encode())
        try:
            os.link(temp, file)
        except FileExistsError:
            pass
        finally:
            temp.unlink()
        entry = file.lstat()
    if not stat.S_ISREG(entry.st_mode) or getattr(entry, "st_reparse_tag", 0) or entry.st_size != 32:
        raise ValueError("INVALID_INSTALLATION")
    device = file.read_bytes()
    if not re.fullmatch(rb"[0-9a-f]{32}", device):
        raise ValueError("INVALID_INSTALLATION")
    return device.decode()


def license_options(key, route, proxy_config):
    if key is None and route is None:
        return None
    if not key or not re.fullmatch(r"orbi_[a-f0-9]{64}", key):
        raise ValueError("INVALID_LICENSE")
    origin = os.environ.get("ORBI_LICENSE_ORIGIN", "https://api.orbibrowser.com")
    local = re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}", origin)
    if (not (local or re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[1-9][0-9]{0,4})?", origin))
            or (origin.count(":") == 2 and int(origin.rsplit(":", 1)[1]) > 65535)):
        raise ValueError("INVALID_LICENSE_ORIGIN")
    if route == "proxy" and (not proxy_config or local):
        raise ValueError("INVALID_LICENSE_ROUTE")
    via = None if local or route == "direct" else proxy_config
    if not HOST:
        raise RuntimeError("UNSUPPORTED_HOST")
    device = _installation()

    def authorize(challenge, build, request, target=HOST):
        if target not in ("linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"):
            raise ValueError("UNSUPPORTED_HOST")
        if not re.fullmatch("[0-9a-f]{64}", challenge) or not re.fullmatch(r"[0-9]+(?:\.[0-9]+){4}", build):
            raise ValueError("INVALID_GRANT")
        scope = dict(challenge=challenge, device=device, host=target, build=build,
                     profileId=request.get("profileId", "-"), detached=request.get("detached", False))
        config = f'header = "Authorization: Bearer {key}"\ndata = {json.dumps(json.dumps(scope))}\n'
        if via:
            config += via + "\n"
        try:
            output = subprocess.check_output([
                CURL, "-q", "--silent", "--proto", "=http" if local else "=https",
                "--max-time", "7", "--max-filesize", "4096", "--noproxy", "" if via else "*",
                "--config", "-", "--header", "Content-Type: application/json",
                "--write-out", "%{http_code}", origin + "/v2/launch",
            ], input=config.encode(), timeout=8, creationflags=FLAGS, stderr=subprocess.DEVNULL)
            result = json.loads(output[:-3])
        except (OSError, subprocess.SubprocessError, ValueError):
            raise ValueError("LICENSE_UNAVAILABLE") from None
        if not isinstance(result, dict) or len(output) > 4099:
            raise ValueError("LICENSE_UNAVAILABLE")
        if not output.endswith(b"200"):
            if result.get("error") in ("INVALID_LICENSE", "SUBSCRIPTION_INACTIVE", "ACCOUNT_SUSPENDED", "CONCURRENCY_LIMIT", "INVALID_SCOPE"):
                raise ValueError(result["error"])
            raise ValueError("LICENSE_UNAVAILABLE")
        if (type(result.get("expires")) is not int or not isinstance(result.get("signature"), str)
                or not re.fullmatch("[0-9a-f]{128}", result["signature"])):
            raise ValueError("INVALID_GRANT")
        return dict(device=device, origin=origin, viaProxy=bool(via),
                    expires=result["expires"], signature=result["signature"])

    return authorize
