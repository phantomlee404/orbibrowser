"""Simultaneous public SDK launches on one isolated local dev Core."""
import argparse
import os
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, as_completed
import subprocess
import sys
import tempfile
import time

from core_lifecycle import ROOT, EXE, CHILD, WIN, SUFFIX, TEMP_ROOT, _core, gone, status, wait_for


def run(folder, real, copies):
    home = folder / "ipc"
    for key in ("ORBI_LICENSE_KEY", "ORBI_LICENSE_ORIGIN"):
        os.environ.pop(key, None)
    os.environ.update(ORBI_CORE_PATH=str(EXE), ORBI_CORE_HOME=str(home),
                      ORBI_PROFILE_ROOT=str(folder / "profiles"), ORBI_PREFETCH_FONTS="0",
                      ORBI_FONT_BASE_URL="http://127.0.0.1:1", PYTHONPATH=str(ROOT/"python"))
    if not real:
        from core_resources import catalog, font
        fonts = folder / "fonts"
        fonts.mkdir(mode=0o700)
        for platform in ("windows", "mac", "android"):
            base = fonts / platform
            base.mkdir(mode=0o700)
            (base / "catalog").write_bytes(catalog)
            (base / "Demo.ttf").write_bytes(font)
        os.environ.update(ORBI_EXECUTABLE_PATH=str(CHILD), ORBI_FONT_ROOT=str(fonts))
    assert Path(os.environ["ORBI_EXECUTABLE_PATH"]).is_file()
    go = folder / "client.go"
    go.write_text('''package main
import ("fmt"; "os"; sdk "github.com/phantomlee404/orbibrowser/go")
func main(){
  b,err:=sdk.Launch(); if err!=nil{panic(err)}
  fmt.Println(b.PID,b.Port)
  os.Stdin.Read(make([]byte,1))
  if err=b.Close();err!=nil{panic(err)}
}
''')
    subprocess.run(["go", "build", "-o", folder/("client"+SUFFIX), go], cwd=ROOT/"go", check=True)
    commands = [
        [sys.executable, "-B", "-c", 'from orbibrowser import launch\nwith launch() as b:\n print(b.pid,b.port,flush=True)\n input()'],
        ["node", "--input-type=module", "-e",
         'import {launch} from "orbibrowser"; import {once} from "node:events"; const b=await launch(); console.log(b.pid,b.port); await once(process.stdin,"data"); await b.close()'],
        [folder/("client"+SUFFIX)],
    ]
    children = []
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=len(commands)*copies) as pool:
        try:
            for cmd in commands*copies:
                child = subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                children.append(child)
            readers = [pool.submit(child.stdout.readline) for child in children]
            browsers = {}
            for ready in as_completed(readers, timeout=120):
                pid, port = map(int, ready.result().split())
                assert pid not in browsers and port not in browsers.values()
                browsers[pid] = port
            daemon = status()
            routes = _core.call("core.list", {})
            assert {r["pid"]: r["port"] for r in routes} == browsers
            if not WIN:
                for pid in browsers:
                    parent = subprocess.check_output(["ps", "-p", str(pid), "-o", "ppid="])
                    assert int(parent) == daemon
            kind = "real" if real else "fixture"
            print(f"{len(children)} {kind} launches, 3 SDKs, one Core, distinct ports, {time.monotonic()-started:.2f}s", flush=True)
        finally:
            for child in children:
                try:
                    child.stdin.write(b"\n")
                    child.stdin.close()
                except BrokenPipeError:
                    pass
            for child in children:
                try:
                    child.wait(45)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
        assert all(c.returncode == 0 for c in children)
        wait_for(lambda: all(gone(pid) for pid in browsers) and not any(home.glob("tmp-*")) and not any(home.glob("owner-*")))
        wait_for(lambda: gone(daemon), 45)
        print("all browsers reclaimed and Core idle exit passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--real", action="store_true")
    mode.add_argument("--fixture", action="store_true")
    parser.add_argument("--copies", type=int, default=2, choices=range(1, 8))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="mix-", dir=TEMP_ROOT) as tmp:
        run(Path(tmp), args.real, args.copies)
