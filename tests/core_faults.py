"""Unix-only download fault tests. No real disk is filled or rebooted."""
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Event, Thread

from core_lifecycle import BIN, wait_for, gone
from core_resources import catalog, digest, font
from orbibrowser import _core


class Server(BaseHTTPRequestHandler):
    mode = "limited"
    ranges = []
    suspended = Event()
    release = Event()
    closed = Event()

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/fonts/android/catalog":
            self.send_response(200)
            self.send_header("Content-Length", str(len(catalog)))
            self.end_headers()
            self.wfile.write(catalog)
            return
        if self.path != "/fonts/android/objects/"+digest:
            self.send_error(404)
            return
        offset = int(self.headers.get("Range", "bytes=0-")[6:-1])
        self.ranges.append(offset)
        self.send_response(206 if offset else 200)
        if offset:
            self.send_header("Content-Range", f"bytes {offset}-{len(font)-1}/{len(font)}")
        self.send_header("Content-Length", str(len(font)-offset))
        self.end_headers()
        if self.mode == "pause":
            self.wfile.write(font[offset:131072])
            self.wfile.flush()
            self.suspended.set()
            self.release.wait(10)
            self.closed.set()
        else:
            try:
                self.wfile.write(font[offset:])
            except OSError:
                pass


def check(root, base):
    home = root/"ipc"
    home.mkdir(mode=0o700)
    os.environ.update(ORBI_CORE_HOME=str(home), ORBI_CORE_PATH=str(BIN/"orbi-core"))
    params = dict(root=str(root/"fonts"), base=base, platform="android", prefetch=False)
    folder = root/"fonts/android"
    part = folder/("."+digest+".part")

    def request():
        return _core.call("runtime.fonts", params)

    # Impose a 64 KiB per-file limit only on this test service and its curl child.
    code = '''import os, resource, signal
resource.setrlimit(resource.RLIMIT_FSIZE, (65536,65536))
signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
os.execl(os.environ["ORBI_CORE_PATH"], "orbi-core", "serve")
'''
    child = subprocess.Popen([sys.executable, "-c", code], env={
        k:v for k,v in os.environ.items() if k in {"PATH","HOME","ORBI_CORE_PATH","ORBI_CORE_HOME"}})
    try:
        wait_for(lambda: (home/"core.sock").exists())
        assert _core.call("core.status", {})["pid"] == child.pid
        try:
            request()
            raise AssertionError("published incomplete font")
        except RuntimeError as error:
            assert str(error) in ("CACHE_WRITE_FAILED", "FONT_DOWNLOAD_FAILED"), error
        assert not (folder/"catalog").exists() and not (folder/"Demo.ttf").exists()
    finally:
        child.kill()
        child.wait()
    print("write limit: failed without publishing catalog or font", flush=True)

    Server.mode = "pause"
    with ThreadPoolExecutor(max_workers=1) as pool:
        daemon = _core.call("core.status", {})["pid"]
        future = pool.submit(request)
        try:
            assert Server.suspended.wait(10)
            wait_for(lambda: part.is_file() and part.stat().st_size >= 65536)
            os.kill(daemon, 9)
            wait_for(lambda: gone(daemon))
        finally:
            Server.release.set()
        assert Server.closed.wait(10)
        try:
            future.result(timeout=10)
            raise AssertionError("interrupted transfer succeeded")
        except (RuntimeError, OSError):
            pass
    wait_for(lambda: part.stat().st_size == 131072)
    assert not (folder/"catalog").exists()
    Server.mode = "resume"
    assert request()["downloaded"] == 1
    assert Server.ranges[-1] == 131072 and not part.exists()
    assert (folder/"Demo.ttf").read_bytes() == font
    print("Core restart: resumed font from 131072 bytes and verified digest", flush=True)
    wait_for(lambda: not (home/"core.sock").exists(), 45)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="fault-", dir="/tmp") as folder, ThreadingHTTPServer(("127.0.0.1",0),Server) as http:
        Thread(target=http.serve_forever,daemon=True).start()
        try:
            check(Path(folder),f"http://127.0.0.1:{http.server_port}")
        finally:
            http.shutdown()
