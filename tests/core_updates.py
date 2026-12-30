"""Opt-in integration: two local debug builds, ephemeral signing key and loopback only."""
import functools
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import re
import subprocess
import tempfile
from threading import Thread
import time

from core_lifecycle import ROOT, IPC_FILE, SUFFIX, TEMP_ROOT, WIN, launch, wait_for, gone, _core
from orbibrowser._host import HOST

class Mirror(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

def test(root, port):
    work = root / "source"
    shutil.copytree(ROOT / "core", work, ignore=shutil.ignore_patterns("target"))
    key = root / "key"
    subprocess.run(["openssl","genpkey","-algorithm","ed25519","-out",key],check=True)
    pk = subprocess.check_output(["openssl","pkey","-in",key,"-pubout","-outform","DER"])[-32:]
    env = dict(os.environ, ORBI_CORE_UPDATE_PUBLIC_KEY=pk.hex(),
               ORBI_CORE_TEST_ORIGIN=f"http://127.0.0.1:{port}", CARGO_TARGET_DIR=str(root/"build"))
    catalog = {}
    for v in ["0.3.0","0.3.1"]:
        manifest = work / "Cargo.toml"
        manifest.write_text(re.sub(r'(?m)^version = "[^"]+"', f'version = "{v}"', manifest.read_text(),count=1))
        subprocess.run(["cargo","build","--quiet","--offline"],env=env,cwd=work,check=True)
        file = root / "public/core" / v / ("orbi-core-"+HOST+SUFFIX)
        file.parent.mkdir(parents=True)
        shutil.copy2(root/"build/debug"/("orbi"+SUFFIX),file)
        catalog[v] = {HOST:dict(bytes=file.stat().st_size,sha256=hashlib.sha256(file.read_bytes()).hexdigest())}
    payload = root/"payload"
    payload.write_text(json.dumps(dict(version=1,protocol=1,resources=1,sequence=1,channel="stable",
        latest="0.3.1",expires=int(time.time())+3600,revoked=[],releases=catalog)))
    signature = subprocess.check_output(["openssl","pkeyutl","-sign","-rawin","-inkey",key,"-in",payload])
    (root/"public/core/releases.json").write_text(json.dumps(dict(payload=payload.read_text(),signature=signature.hex())))
    os.environ.pop("ORBI_CORE_PATH",None)
    os.environ.pop("ORBI_CORE_VERSION",None)
    os.environ.update(ORBI_CORE_HOME=str(root/"rt"),ORBI_CORE_UPDATE_MODE="manual")
    base=root/"public/core/0.3.0"/("orbi-core-"+HOST+SUFFIX)
    os.environ["HOME"]=str(root)
    os.environ["LOCALAPPDATA"]=str(root)
    base_dir = root / ("OrbiBrowser/bin" if WIN else ".orbibrowser/bin")
    base_dir.mkdir(mode=0o700,parents=True)
    installed = base_dir / ("orbi"+SUFFIX)
    shutil.copy2(base,installed)
    _core.executable=lambda:installed
    def status():
        return _core.call("core.status",{})
    def prepare(action):
        return _core.call("core.prepare",dict(action=action))
    def apply(plan,confirm):
        return _core.call("core.apply",dict(review=plan["review"],confirmed=confirm))
    def refused(plan):
        try:
            apply(plan,False)
        except RuntimeError as e:
            assert "REVIEW_AGAIN" in str(e),e
        else:
            raise AssertionError("unsafe switch")
    initial=status()
    assert initial["version"]=="0.3.0"
    wait_for(lambda:status()["update"]["latest"]=="0.3.1")
    assert not (root/"rt/staged").exists()
    assert 86000 < status()["update"]["nextCheck"] - time.time() <= 86400
    for _ in range(2):
        with launch() as b:
            assert b._link.hello["latest"]=="0.3.1"
    assert installed.read_bytes()==base.read_bytes()
    assert prepare("check-update")["change"]
    stale=prepare("update")
    browser=launch()
    refused(stale)
    refused(prepare("update"))
    cli = [installed,"update"]
    attempt = subprocess.run(cli, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    assert attempt.returncode and b"CONFIRMATION_REQUIRED" in attempt.stderr, attempt.stderr
    assert b'"review"' not in attempt.stdout
    assert not gone(browser.pid)
    plan=prepare("update")
    assert plan["tasks"]==1
    assert apply(plan,True)
    wait_for(lambda:gone(browser.pid) and not list((root/"rt").glob("tmp-*")))
    time.sleep(.5)
    new=status()
    assert new["version"]=="0.3.1",new
    assert apply(prepare("rollback"),False)
    time.sleep(.5)
    assert status()["version"]=="0.3.0"
    print("PASS: signed update, stale review, refusal, managed shutdown, cleanup and rollback")
    assert installed.read_bytes()==base.read_bytes()
    assert (base_dir/"orbi.sha256").read_text()==hashlib.sha256(base.read_bytes()).hexdigest()
    assert _core.call("core.shutdown",{})
    wait_for(lambda: not (root/"rt"/IPC_FILE).exists())
    print("PASS: daily check, no implicit download or activation, repeated notice and receipt")

if __name__=="__main__":
    with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as folder:
        root=Path(folder)
        with ThreadingHTTPServer(("127.0.0.1",0),functools.partial(Mirror,directory=str(root/"public"))) as server:
            Thread(target=server.serve_forever,daemon=True).start()
            try:
                test(root,server.server_port)
            finally:
                server.shutdown()
