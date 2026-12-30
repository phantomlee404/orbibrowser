"""Cold-start real packaged clients against a locally pinned synthetic distribution."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from threading import Thread
import time

from core_lifecycle import ROOT, EXE, IPC_FILE, SUFFIX, TEMP_ROOT, WIN, gone, wait_for
from orbibrowser._host import HOST

binary = EXE.read_bytes()
digest = sha256(binary).hexdigest()


class Mirror(BaseHTTPRequestHandler):
    count = 0
    corrupt = False

    def log_message(self, *args):
        pass

    def do_GET(self):
        Mirror.count += 1
        time.sleep(.15)
        self.send_response(200)
        self.send_header("Content-Length", str(len(binary)))
        self.end_headers()
        self.wfile.write(bytes(len(binary)) if Mirror.corrupt else binary)


def check(root, port):
    pin = json.loads((ROOT / "contract/core.json").read_text())
    pin["targets"] = {HOST: {"bytes": len(binary), "sha256": digest}}
    for folder in ("go", "python", "contract", "dist"):
        shutil.copytree(ROOT / folder, root / folder, ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copyfile(ROOT / "package.json", root / "package.json")
    for folder in ("contract", "go"):
        (root / folder / "core.json").write_text(json.dumps(pin))
    if WIN:
        shutil.copytree(ROOT / "node_modules", root / "node_modules")
    else:
        (root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
    (root / "go/pin_test.go").write_text('''package orbibrowser
import ("context"; "testing"; "fmt"; "encoding/json")
func TestPinned(t *testing.T) {
  c,e:=openCore(context.Background()); if e!=nil{t.Fatal(e)}; defer c.Close()
  r,e:=rpc(c,object{"id":0,"protocol":1,"method":"core.hello"}); if e!=nil||r.Protocol!=1{t.Fatal(e)}
  r,e=rpc(c,object{"id":1,"method":"core.status"}); if e!=nil{t.Fatal(e)}
  var s struct{PID int}; if json.Unmarshal(r.Result,&s)!=nil||s.PID<2{t.Fatal("bad pid")};fmt.Println(s.PID)
}
''')
    subprocess.run(["go", "test", "-c", "-o", str(root / ("client" + SUFFIX))], cwd=root / "go", check=True)
    env = dict(os.environ, HOME=str(root), USERPROFILE=str(root), LOCALAPPDATA=str(root), PYTHONPATH=str(root / "python"),
               ORBI_CORE_HOME=str(root / "ipc"), ORBI_CORE_BASE_URL=f"http://127.0.0.1:{port}")
    env.pop("ORBI_CORE_PATH", None)
    clients = [
        [sys.executable, "-B", "-c", 'from orbibrowser import _core; print(_core.call("core.status", {})["pid"])'],
        ["node", "--input-type=module", "-e", """import {coreCall} from './dist/typescript/core.js';console.log(JSON.stringify(await coreCall('core.status',{})))"""],
        [str(root / ("client" + SUFFIX)), "-test.run", "TestPinned"],
    ]

    notifications = []

    def invoke(i):
        proc = subprocess.run(clients[i % 3], env=env, cwd=root, capture_output=True, text=True, timeout=40)
        assert proc.returncode == 0, (proc.stdout, proc.stderr)
        if "installed successfully." in proc.stderr:
            notifications.append(i)
        return json.loads(proc.stdout)["pid"] if i % 3 == 1 else int(proc.stdout.splitlines()[0])

    with ThreadPoolExecutor(max_workers=20) as pool:
        ids = set(pool.map(invoke, range(20)))
    assert len(notifications) == 1, notifications
    assert len(ids) == Mirror.count == 1, (ids, Mirror.count)
    print("20 clients, three languages, one HTTP download, one Core", flush=True)
    target = root / ("OrbiBrowser/bin/orbi.exe" if WIN else ".orbibrowser/bin/orbi")
    if WIN:
        # Windows holds an executable image open until its last process exits.
        subprocess.run([target, "shutdown"], env=env, check=True, capture_output=True, timeout=10)
        wait_for(lambda: gone(next(iter(ids))))
    assert sha256(target.read_bytes()).hexdigest() == digest
    # Use a new runtime, so a connected client cannot bypass bootstrap.
    for i, cmd in enumerate(clients):
        env["ORBI_CORE_HOME"] = str(root / f"isolated-{i}")
        target.unlink()
        target.write_bytes(b"damaged")
        Mirror.corrupt = True
        bad = subprocess.run(cmd, cwd=root, env=env, capture_output=True, timeout=30)
        assert bad.returncode and target.read_bytes() == b"damaged" and Mirror.count == 2 + i
    Mirror.corrupt = False
    invoke(0)
    assert sha256(target.read_bytes()).hexdigest() == digest
    print("all clients rejected corrupt downloads; verified repair passed", flush=True)
    # Change the SDK pin, not the binary: exercise fixed-path paths and
    # compatible service reuse without claiming a second signed release.
    old_pid = invoke(2)
    pin["version"] = "999.0.1"
    (root / "contract/core.json").write_text(json.dumps(pin))
    downloads = Mirror.count
    assert invoke(0) == invoke(1) == old_pid and Mirror.count == downloads
    env["ORBI_CORE_HOME"] = str(root / "new-pin")
    assert invoke(1) != old_pid and Mirror.count == downloads
    assert invoke(2) == invoke(0)
    assert sha256(target.read_bytes()).hexdigest() == digest
    print("compatible pin upgrade, SDK reuse and fixed-path cache passed", flush=True)
    deadline = time.monotonic() + 40
    while list(root.glob("*/" + IPC_FILE)):
        assert time.monotonic() < deadline
        time.sleep(.2)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="ob-", dir=TEMP_ROOT) as folder, ThreadingHTTPServer(("127.0.0.1", 0), Mirror) as http:
        Thread(target=http.serve_forever, daemon=True).start()
        try:
            check(Path(folder), http.server_port)
        finally:
            http.shutdown()
