"""Orbi Core protocol 1. A live socket owns one attached browser."""
import json
import os
from pathlib import Path
import re
import socket
import stat
import struct
import subprocess
from threading import Lock, Thread
import time
import weakref

from . import _bootstrap
from ._profile import profile_root, profile_path

_MAX = 256 * 1024
_WIN = os.name == "nt"
_LOCK = Lock()
_LINKS = weakref.WeakSet()


def _after_fork():
    global _LOCK
    _LOCK = Lock()
    for link in list(_LINKS):
        link.close()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_after_fork)


def executable():
    if "ORBI_CORE_PATH" in os.environ:
        path = Path(os.environ["ORBI_CORE_PATH"])
        if not path.is_absolute() or not path.is_file():
            raise RuntimeError("INVALID_CORE_PATH")
        return path
    pin = _bootstrap.manifest()
    if pin["targets"]:
        return _bootstrap.install(pin)
    # Only a development checkout has the adjacent Cargo project.
    project = Path(__file__).resolve().parents[2] / "core"
    if (project / "Cargo.toml").is_file():
        for mode in ("debug", "release"):
            path = project / "target" / mode / ("orbi-core.exe" if _WIN else "orbi-core")
            if path.is_file():
                return path
    installed = Path.home() / ".orbibrowser/core/v1/bin" / ("orbi-core.exe" if _WIN else "orbi-core")
    if installed.is_file():
        return installed
    raise RuntimeError("CORE_NOT_INSTALLED")


def _home():
    folder = Path(os.environ.get("ORBI_CORE_HOME", Path.home() / ".orbibrowser/runtime/v1"))
    if not folder.is_absolute() or ".." in folder.parts:
        raise RuntimeError("INVALID_CORE_HOME")
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = folder.lstat()
    if (not stat.S_ISDIR(info.st_mode) or getattr(info, "st_reparse_tag", 0)
            or not _WIN and (info.st_uid != os.geteuid() or info.st_mode & 0o077)):
        raise RuntimeError("INVALID_CORE_HOME")
    return folder


def _dial(folder):
    if _WIN:
        token = (folder / "pipe").read_text("ascii")
        if not re.fullmatch("[0-9a-f]{32}", token):
            raise RuntimeError("INVALID_CORE_ENDPOINT")
        return open(r"\\.\pipe\orbi-core-" + token, "r+b", buffering=0)
    sock = socket.socket(socket.AF_UNIX)
    try:
        sock.settimeout(1200)
        sock.connect(os.fspath(folder / "core.sock"))
        return sock
    except BaseException:
        sock.close()
        raise


def _open():
    folder = _home()
    with _LOCK:
        try:
            return _dial(folder)
        except OSError:
            pass
        path = executable()
        if path is None:
            raise RuntimeError("CORE_NOT_INSTALLED")
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "PATH", "HOME", "USER", "LANG", "TMP", "TEMP", "TMPDIR", "USERPROFILE",
            "SYSTEMROOT", "LOCALAPPDATA", "APPDATA", "DISPLAY", "WAYLAND_DISPLAY",
            "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "ORBI_CORE_HOME",
            "ORBI_CORE_PATH", "ORBI_CORE_UPDATE_MODE", "ORBI_CORE_VERSION"}}
        p = subprocess.Popen([str(path), "serve"], env=env, cwd=folder,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=not _WIN,
                             creationflags=subprocess.DETACHED_PROCESS if _WIN else 0)
        Thread(target=p.wait, daemon=True).start()
        for _ in range(200):
            time.sleep(.025)
            try:
                return _dial(folder)
            except OSError:
                pass
        raise RuntimeError("CORE_UNAVAILABLE")


class _Link:
    def __init__(self):
        self.stream = _open()
        _LINKS.add(self)
        try:
            self.send({"id": 0, "method": "core.hello", "protocol": 1,
                       "minimum": "0.2.0", "exact": os.environ.get("ORBI_CORE_VERSION")})
            self.hello = self.read()
            if self.hello.get("protocol") != 1 or self.hello.get("resources") != 1:
                raise RuntimeError("INCOMPATIBLE_CORE")
        except BaseException:
            self.close()
            raise

    def send(self, message):
        data = json.dumps(message, allow_nan=False, ensure_ascii=False,
                          separators=(",", ":")).encode()
        if not 0 < len(data) <= _MAX:
            raise RuntimeError("INVALID_FRAME")
        frame = struct.pack("<I", len(data)) + data
        if _WIN:
            if self.stream.write(frame) != len(frame):
                raise RuntimeError("CORE_DISCONNECTED")
        else:
            self.stream.sendall(frame)

    def exact(self, size):
        data = bytearray()
        while len(data) < size:
            read = self.stream.read if _WIN else self.stream.recv
            part = read(size - len(data))
            if not part:
                raise RuntimeError("CORE_DISCONNECTED")
            data.extend(part)
        return data

    def read(self):
        size, = struct.unpack("<I", self.exact(4))
        if not 0 < size <= _MAX:
            raise RuntimeError("INVALID_FRAME")
        msg = json.loads(self.exact(size))
        if not isinstance(msg, dict):
            raise RuntimeError("INVALID_FRAME")
        if "error" in msg:
            raise RuntimeError(msg["error"])
        return msg

    def call(self, method, params, number=1, authorize=None):
        self.send({"id": number, "method": method, "params": params})
        msg = self.read()
        while msg.get("event") == "progress":
            from ._progress import resource_status
            resource_status(msg)
            msg = self.read()
        if msg.get("event") == "grant" and authorize:
            grant = authorize(msg["challenge"], msg["build"], params["request"])
            self.send({"grant": grant})
            msg = self.read()
        if method == "browser.close" and msg.get("event") == "browser.exited":
            return True
        if msg.get("id") != number or "result" not in msg:
            raise RuntimeError("INVALID_FRAME")
        return msg["result"]

    def close(self):
        self.stream.close()


def call(method, params):
    link = _Link()
    try:
        return link.call(method, params)
    finally:
        link.close()


class Instance:
    def __init__(self, endpoint, link, profile):
        self.pid, self.port = endpoint["pid"], endpoint["port"]
        self.cdp_url, self.ws_endpoint = endpoint["cdpUrl"], endpoint["wsEndpoint"]
        self._link = link
        self._profile = profile
        self._lock = Lock()
        self._closed = False

    def close(self):
        with self._lock:
            if self._closed:
                return
            if self._link:
                try:
                    self._link.call("browser.close", {}, 2)
                except OSError as error:
                    # An exited Windows named pipe can report EINVAL on
                    # write while the terminal event is still readable.
                    if not _WIN and not isinstance(error, BrokenPipeError):
                        raise
                    if self._link.read().get("event") != "browser.exited":
                        raise
                finally:
                    self._link.close()
            else:
                call("browser.close", dict(self._profile, pid=self.pid, wsEndpoint=self.ws_endpoint))
            self._closed = True

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def connect(profile):
    profile_path(profile, create=False)
    name = dict(profile=profile, root=str(profile_root()))
    return Instance(call("browser.connect", name), None, name)


def launch(prepared, profile):
    name = dict(profile=profile, root=str(profile_root())) if profile else {}
    authorize = prepared["authorize"]
    args = {k: prepared[k] for k in ("headless", "args", "startupUrls", "request")}
    args.update(name, executable=str(prepared["executable"]), authorized=bool(authorize))
    link = _Link()
    try:
        endpoint = link.call("browser.launch", args, authorize=authorize)
        if prepared["request"].get("detached"):
            link.close()
            return Instance(endpoint, None, name)
        return Instance(endpoint, link, None)
    except BaseException:
        link.close()
        raise
