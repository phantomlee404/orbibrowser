"""Standalone Chromium launch. No automation framework or port reservation."""

from contextlib import ExitStack, suppress
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
from threading import Lock
import time

from . import _cleanup
from ._channel import launch_handle, sync_channel
from ._fonts import prefetch_fonts
from ._profile import profile_path


def _endpoint(directory):
    file = directory / "DevToolsActivePort"
    if file.is_symlink() or not file.is_file() or file.stat().st_size > 128:
        return None
    match = re.fullmatch(r"([1-9]\d{0,4})\n(/devtools/browser/[a-f0-9-]{36})\s*",
                         file.read_text(encoding="ascii"))
    if not match or int(match[1]) > 65535:
        return None
    port = int(match[1])
    address = f"127.0.0.1:{port}"
    endpoint = f"ws://{address}{match[2]}"
    connection = HTTPConnection("127.0.0.1", port, timeout=1)
    try:
        connection.request("GET", "/json/version")
        response = connection.getresponse()
        if response.status != 200 or json.loads(response.read(65537)).get("webSocketDebuggerUrl") != endpoint:
            raise RuntimeError("CDP_ENDPOINT_MISMATCH")
        return port, f"http://{address}", endpoint
    finally:
        connection.close()


def _control(pid, port, endpoint, close=False, urls=()):
    import websocket

    # A preconnected loopback socket keeps proxy settings out of CDP.
    with socket.create_connection(("127.0.0.1", port), timeout=5) as connection:
        ws = websocket.create_connection(endpoint, socket=connection, timeout=5,
                                         suppress_origin=True, redirect_limit=0)
        try:
            number = 0

            def command(method, params=None):
                nonlocal number
                number += 1
                ws.send(json.dumps({"id": number, "method": method, "params": params or {}}))
                reply = json.loads(ws.recv())
                if reply.get("id") != number or "result" not in reply:
                    raise RuntimeError("INVALID_CDP_RESPONSE")
                return reply["result"]

            processes = command("SystemInfo.getProcessInfo")["processInfo"]
            if not any(p["type"] == "browser" and p["id"] == pid for p in processes):
                raise RuntimeError("PROCESS_MISMATCH")
            if urls:
                blank = [t for t in command("Target.getTargets")["targetInfos"]
                         if t["type"] == "page" and t["url"] == "about:blank"]
                for url in urls:
                    if not command("Target.createTarget", {"url": url}).get("targetId"):
                        raise RuntimeError("STARTUP_NAVIGATION_FAILED")
                if len(blank) == 1:
                    command("Target.closeTarget", {"targetId": blank[0]["targetId"]})
            if close:
                command("Browser.close")
                with suppress(websocket.WebSocketConnectionClosedException):
                    if ws.recv():
                        raise RuntimeError("INVALID_CDP_RESPONSE")
        finally:
            ws.close()


def _session(directory, expected_pid=None):
    # Only Chromium publishes this record. Check it before opening any tabs.
    file = directory / ".orbi-session"
    if file.is_symlink() or not file.is_file() or file.stat().st_size > 1024:
        raise RuntimeError("INVALID_CDP_SESSION")
    try:
        record = json.loads(file.read_bytes())
    except (ValueError, OSError) as error:
        raise RuntimeError("INVALID_CDP_SESSION") from error
    if not isinstance(record, dict):
        raise RuntimeError("INVALID_CDP_SESSION")
    pid = record.get("pid")
    if record.get("profileId") != directory.name or type(pid) is not int or pid <= 1:
        raise RuntimeError("INVALID_CDP_SESSION")
    if expected_pid is not None and expected_pid != pid:
        raise RuntimeError("PROCESS_MISMATCH")
    return record


def _verify_endpoint(record, endpoint):
    if (not endpoint or type(record.get("port")) is not int or
            endpoint != (record["port"], record.get("cdpUrl"), record.get("wsEndpoint"))):
        raise RuntimeError("CDP_ENDPOINT_MISMATCH")


def connect(profile):
    """Reconnect to a running detached browser by profile name."""
    directory = profile_path(profile, create=False)
    record = _session(directory)
    pid = record["pid"]
    endpoint = _endpoint(directory)
    _verify_endpoint(record, endpoint)
    _control(pid, endpoint[0], endpoint[2])
    instance = CDPInstance()
    instance._pid = pid
    instance.port, instance.cdp_url, instance.ws_endpoint = endpoint
    instance._detached = (pid, endpoint[0], endpoint[2])
    return instance


class CDPInstance:
    """Owns the browser, including after the last CDP client disconnects."""

    def __init__(self):
        self._lock = Lock()
        self._pid = None
        self._process = self._watcher = self._writer = None
        self._exited = False
        self._detached = None

    @property
    def pid(self):
        return self._pid

    def _spawn(self, argv, env):
        # Keep the write end private to this instance. EOF asks Chromium to
        # close even when the calling process cannot run a finally block.
        with ExitStack() as stack:
            reader, self._writer = os.pipe()
            stack.callback(os.close, reader)
            self._output, output = os.pipe()
            stack.callback(os.close, output)
            if os.name == "nt":
                import msvcrt
                handles = [msvcrt.get_osfhandle(fd) for fd in (reader, output)]
                for fd in (reader, output):
                    os.set_inheritable(fd, True)
                startup = subprocess.STARTUPINFO(lpAttributeList={"handle_list": handles})
                argv.append(f"--remote-debugging-io-pipes={handles[0]},{handles[1]}")
                self._process = subprocess.Popen(
                    argv, env=env, startupinfo=startup, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self._pid = self._process.pid
            else:
                # Map to Chromium's fixed descriptors only in the child. Never
                # change the calling process's fd 3 or 4 during concurrent starts.
                actions = [(os.POSIX_SPAWN_OPEN, fd, os.devnull, os.O_RDWR, 0) for fd in range(3)]
                actions += [(os.POSIX_SPAWN_DUP2, reader, 3), (os.POSIX_SPAWN_DUP2, output, 4)]
                self._pid = os.posix_spawn(argv[0], argv, env, file_actions=actions)

    def _done(self):
        if not self._exited:
            if self._process:
                self._exited = self._process.poll() is not None
            else:
                self._exited = os.waitpid(self.pid, os.WNOHANG)[0] != 0
        return self._exited

    def _ready(self, directory):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self._done():
                raise RuntimeError("BROWSER_DISCONNECTED")
            with suppress(OSError, HTTPException, json.JSONDecodeError):
                endpoint = _endpoint(directory)
                if endpoint:
                    self.port, self.cdp_url, self.ws_endpoint = endpoint
                    return
            time.sleep(.04)
        raise RuntimeError("CDP_TIMEOUT")

    def _watch(self, directory):
        env = {key: str(directory.parent) for key in ("TEMP", "TMPDIR", "TMP")}
        if os.name == "nt":
            env["SystemRoot"] = os.environ["SystemRoot"]
        self._watcher = subprocess.Popen(
            [sys.executable, "-I", "-S", _cleanup.__file__, str(directory),
             str(self.pid), _cleanup.identity(directory)],
            env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=os.name != "nt",
            creationflags=subprocess.DETACHED_PROCESS if os.name == "nt" else 0)

    def close(self):
        with self._lock:
            self._close()

    def _close(self):
        if self._detached:
            if not self._exited and (not self._process or self._process.poll() is None):
                _control(*self._detached, close=True)
                if self._process:
                    self._process.wait(timeout=10)
            self._exited = True
            return
        if self._writer is not None:
            os.close(self._writer)
            self._writer = None
            if hasattr(self, "_output"):
                os.close(self._output)
        if self.pid and not self._done():
            deadline = time.monotonic() + 10
            while not self._done() and time.monotonic() < deadline:
                time.sleep(.05)
            if not self._done():
                if self._process:
                    self._process.kill()
                    self._process.wait(timeout=5)
                else:
                    os.kill(self.pid, signal.SIGKILL)
                    os.waitpid(self.pid, 0)
                self._exited = True
        if self._watcher:
            self._watcher.stdin.close()
            if self._watcher.wait(timeout=20):
                raise RuntimeError("CLEANUP_FAILED")
            self._watcher = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def start_cdp(executable, prepared):
    temporary = "directory" not in prepared
    directory = (Path(tempfile.mkdtemp(prefix="orbi-cdp-py-")).absolute()
                 if temporary else prepared["directory"])
    args = [executable, launch_handle(prepared), "--remote-debugging-pipe",
            f"--user-data-dir={directory}", "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
            "--disable-default-apps", "--disable-sync", "--metrics-recording-only",
            "--disable-stack-profiler", "--disable-features=CalculateNativeWinOcclusion",
            *prepared["args"], "about:blank"]
    if os.name == "nt":
        args.insert(1, "--do-not-de-elevate")
    if prepared["headless"]:
        args.insert(1, "--headless")
    instance = CDPInstance()
    detached = prepared["request"].get("detached", False)
    published = []
    try:
        with sync_channel(dict(prepared["request"], transport="cdp"), published.append, prepared["authorize"]) as env:
            if detached:
                instance._process = subprocess.Popen(
                    args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, start_new_session=os.name != "nt",
                    creationflags=subprocess.DETACHED_PROCESS if os.name == "nt" else 0)
                instance._pid = instance._process.pid
            else:
                instance._spawn(args, env)
        if published != [instance.pid] or instance._done():
            raise RuntimeError("PROCESS_MISMATCH")
        if temporary:
            instance._watch(directory)
        instance._ready(directory)
        if (temporary and instance._watcher.poll() is not None) or instance._done():
            raise RuntimeError("BROWSER_DISCONNECTED")
        target = (instance.pid, instance.port, instance.ws_endpoint)
        if detached:
            _verify_endpoint(_session(directory, instance.pid), (instance.port, instance.cdp_url, instance.ws_endpoint))
        if detached or prepared["startupUrls"]:
            _control(*target, urls=prepared["startupUrls"])
        if detached:
            instance._detached = target
        prefetch_fonts(prepared["target_platform"])
        return instance
    except BaseException:
        if detached and instance._process and instance._process.poll() is None:
            instance._process.kill()
        instance.close()
        if temporary:
            with suppress(OSError):
                directory.rmdir()
        raise
