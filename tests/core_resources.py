"""Opt-in integration test: slow loopback transfers, real SDKs, synthetic payloads."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import contextlib
import gzip
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Thread
import time
import zipfile

from core_lifecycle import ROOT, EXE, CHILD, IPC_FILE, SUFFIX, TEMP_ROOT, wait_for
from orbibrowser import _core
from orbibrowser._host import HOST

font = b"synthetic-font" * 32768
digest = sha256(font).hexdigest()
catalog = gzip.compress(json.dumps(dict(version=1, files=[
    dict(name="Demo.ttf", sizeBytes=len(font), sha256=digest, faces=[
        dict(index=0, family="Demo", fullName="Demo", postScriptName="Demo")])
])).encode())
payload = b"synthetic-kernel" * 32768
archive = io.BytesIO()
with zipfile.ZipFile(archive, "w") as z:
    info = zipfile.ZipInfo("Browser")
    info.external_attr = 0o100755 << 16
    z.writestr(info, payload)


class Mirror(BaseHTTPRequestHandler):
    counts = Counter()
    corrupt = True

    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path.split("?")[0]
        self.counts[path] += 1
        files = {"/fonts/android/catalog": catalog,
                 "/fonts/android/objects/" + digest: font,
                 "/kernel.zip": archive.getvalue()}
        if path not in files:
            self.send_error(404)
            return
        data = files[path]
        if self.corrupt and path == "/kernel.zip":
            data = b"x" * len(data)
        if path == "/kernel.zip" and not self.corrupt and self.counts[path] == 2:
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data[:65536])
            self.close_connection = True
            return
        if path == "/kernel.zip" and not self.corrupt:
            if self.headers.get("Range") != "bytes=65536-":
                self.send_error(400)
                return
            self.send_response(206)
            self.send_header("Content-Range", f"bytes 65536-{len(data)-1}/{len(data)}")
            data = data[65536:]
        else:
            self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data == catalog or self.corrupt and path == "/kernel.zip":
            self.wfile.write(data)
            return
        mid = len(data)//2
        self.wfile.write(data[:mid])
        self.wfile.flush()
        time.sleep(3.2)
        self.wfile.write(data[mid:])


def check(root, base):
    for key in ("ORBI_LICENSE_KEY", "ORBI_LICENSE_ORIGIN"):
        os.environ.pop(key, None)
    os.environ.update(ORBI_CORE_PATH=str(EXE), ORBI_CORE_HOME=str(root / "ipc"),
                      ORBI_FONT_BASE_URL=base, ORBI_FONT_ROOT=str(root / "fonts"),
                      ORBI_EXECUTABLE_PATH=str(CHILD), ORBI_PREFETCH_FONTS="0",
                      PYTHONPATH=str(ROOT/"python"))
    go = root / "client.go"
    go.write_text('''package main
import ("fmt"; sdk "github.com/phantomlee404/orbibrowser/go")
func main() {
  b, err := sdk.Launch(sdk.Options{Platform:"android"})
  if err != nil {panic(err)}
  if err=b.Close(); err!=nil {panic(err)}
  fmt.Println("ok")
}
''')
    subprocess.run(["go", "build", "-o", root/("client"+SUFFIX), go], cwd=ROOT/"go", check=True)
    commands = [
        [sys.executable, "-B", "-c", 'from orbibrowser import launch; launch(platform="android").close(); print("ok")'],
        ["node", "--input-type=module", "-e",
         'import {launch} from "orbibrowser"; await (await launch({platform:"android"})).close(); console.log("ok")'],
        [root/("client"+SUFFIX)],
    ]

    def invoke(cmd):
        proc = subprocess.run(cmd, cwd=ROOT, timeout=30, capture_output=True, text=True)
        assert proc.returncode == 0 and proc.stdout.strip() == "ok", (proc.stdout, proc.stderr)
        assert "Fonts: download" in proc.stderr and "Fonts: ready" in proc.stderr, proc.stderr
        assert "%" in proc.stderr and base not in proc.stderr and str(root) not in proc.stderr
        return proc.stderr

    with ThreadPoolExecutor(max_workers=3) as pool:
        messages = list(pool.map(invoke, commands))
    assert sum("Waiting for shared" in m for m in messages) == 2, messages
    assert Mirror.counts == {"/fonts/android/catalog": 1, "/fonts/android/objects/" + digest: 1}
    assert (root/"fonts/android/Demo.ttf").read_bytes() == font
    print("Python, Node, Go: one font transfer, two waiters, progress on stderr only", flush=True)

    item = dict(host=HOST, version="159.0.1.2.3", url=base+"/kernel.zip?private=never-print",
                executable="Browser", executableSha256=sha256(payload).hexdigest(),
                bytes=len(archive.getvalue()), sha256=sha256(archive.getvalue()).hexdigest())
    params = dict(root=str(root/"cache"), item=item)
    log = io.StringIO()
    with contextlib.redirect_stderr(log):
        try:
            _core.call("runtime.kernel", params)
            raise AssertionError("corrupt kernel accepted")
        except RuntimeError as exc:
            assert str(exc) == "INVALID_KERNEL_ARCHIVE", exc
        assert not list((root/"cache/kernels").iterdir())
        Mirror.corrupt = False
        exe = Path(_core.call("runtime.kernel", params))
        assert exe.read_bytes() == payload
        assert _core.call("runtime.kernel", params) == str(exe)
    text = log.getvalue()
    assert Mirror.counts["/kernel.zip"] == 3
    assert all("Kernel: "+s in text for s in ["download", "failed", "ready"]), text
    assert text.count("Kernel: download") >= 3 and "never-print" not in text and base not in text, text
    manifest = root / "releases.json"
    manifest.write_text(json.dumps({"version": 1, "releases": [dict(item, channel="stable")]}))
    env = dict(os.environ, ORBI_RELEASE_MANIFEST=str(manifest), ORBI_CACHE_ROOT=params["root"])
    env.pop("ORBI_EXECUTABLE_PATH", None)
    cmd = ["node", "--input-type=module","-e", """import {coreCall} from './dist/typescript/core.js';
       console.log(JSON.stringify(await coreCall('runtime.kernel',JSON.parse(process.argv[1]))))""", json.dumps(params)]
    run = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True, timeout=20)
    assert run.returncode == 0, run.stderr
    assert json.loads(run.stdout) == str(exe)
    assert Mirror.counts["/kernel.zip"] == 3 and Mirror.counts["/fonts/android/objects/"+digest] == 1
    print(text, end="", flush=True)
    print("Kernel: failed digest discarded, range resume verified, warm cache reused", flush=True)
    wait_for(lambda: not (root/"ipc"/IPC_FILE).exists(), 45)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="res-", dir=TEMP_ROOT) as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Mirror) as http:
        Thread(target=http.serve_forever, daemon=True).start()
        try:
            check(Path(tmp), f"http://127.0.0.1:{http.server_port}")
        finally:
            http.shutdown()
