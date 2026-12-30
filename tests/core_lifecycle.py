"""Opt-in integration test: build core + lifecycle_fixture, then run this file."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))
from orbibrowser import _core

WIN = os.name == "nt"
SUFFIX = ".exe" if WIN else ""
IPC_FILE = "pipe" if WIN else "core.sock"
TEMP_ROOT = None if WIN else "/tmp"
BIN = ROOT / "core/target/debug"
EXE = BIN / ("orbi" + SUFFIX)
CHILD = BIN / "examples" / ("lifecycle_fixture" + SUFFIX)


def launch(case="", child=CHILD):
    return _core.launch(dict(executable=child, args=[], headless=True, startupUrls=[],
                             authorize=None, request=dict(stableOptions={}, observation={},
                                                          runtime={"fixture": case} if case else {})), None)


def wait_for(predicate, seconds=15):
    until = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() >= until:
            raise AssertionError(f"timeout waiting for {predicate}")
        time.sleep(.05)


def gone(pid):
    if WIN:
        import _winapi
        try:
            handle = _winapi.OpenProcess(0x100000, False, pid)
        except OSError as error:
            return error.winerror == 87
        try:
            return _winapi.WaitForSingleObject(handle, 0) == 0
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


def resource_count(pid):
    if WIN:
        import _winapi
        import ctypes
        from ctypes import wintypes

        count = wintypes.DWORD()
        query = ctypes.WinDLL("kernel32", use_last_error=True).GetProcessHandleCount
        query.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        query.restype = wintypes.BOOL
        handle = _winapi.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        try:
            if not query(handle, ctypes.byref(count)):
                raise ctypes.WinError(ctypes.get_last_error())
            return count.value
        finally:
            _winapi.CloseHandle(handle)
    descriptors = Path(f"/proc/{pid}/fd")
    return len(list(descriptors.iterdir())) if descriptors.is_dir() else None


def status():
    return _core.call("core.status", {})["pid"]


def worker(kind):
    if kind == "status":
        print(status())
    else:
        if kind == "real-owner-exit":
            from orbibrowser import launch as public_launch
            instance = public_launch()
            assert instance._link is not None
        else:
            instance = launch()
        print(instance.pid, flush=True)
        os._exit(0)


def scenario(home, count, real, parallel):
    def clean():
        return not any(home.glob("tmp-*")) and not any(home.glob("owner-*"))

    def run(kind):
        return int(subprocess.check_output([sys.executable, "-B", __file__, kind], timeout=30))

    def owned(_):
        with launch() as b:
            assert b._link.hello["pid"] == daemon
            assert b._link.call("browser.status", {}, 2)["pid"] == b.pid
        b.close()
        assert gone(b.pid)

    with ThreadPoolExecutor(max_workers=20) as pool:
        pids = set(pool.map(run, ["status"] * 20))
        assert len(pids) == 1, pids
        daemon = status()
        assert pids == {daemon}
        # An immediately disconnected client must not tear down the listener.
        for _ in range(32):
            _core._open().close()
        assert status() == daemon
        print("20 independent SDK processes shared one Core", flush=True)
        # A bad version must fail without breaking other clients.
        incompatible = _core._Link.__new__(_core._Link)
        incompatible.stream = _core._dial(home)
        try:
            incompatible.send({"id": 0, "method": "core.hello", "protocol": 99})
            try:
                incompatible.read()
                raise AssertionError("accepted incompatible protocol")
            except RuntimeError as error:
                assert str(error) == "INCOMPATIBLE_CORE", error
        finally:
            incompatible.close()
        assert status() == daemon
        link = _core._Link()
        try:
            link.send({"id": 1, "method": "browser.launch", "params": {
                "headless": True, "executable": str(CHILD),
                "request": {"runtime": {"fixture": "stall"}}}})
            wait_for(lambda: any(home.glob("tmp-*/child")))
        finally:
            link.close()
        wait_for(clean)
        for case, child, codes in [
            ("", home / "missing", {"INVALID_EXECUTABLE_PATH"}),
            ("reject", CHILD, {"FIXTURE_REJECTED"}),
            ("crash", CHILD, {"CORE_IO", "BROWSER_DISCONNECTED", "LAUNCH_CHANNEL_FAILED"}),
        ]:
            try:
                launch(case, child)
                raise AssertionError("failed launch accepted")
            except RuntimeError as error:
                assert str(error) in codes, error
            assert clean()
        with launch("partial") as partial:
            assert partial.port > 0
        assert clean()
        pid = run("owner-exit")
        wait_for(lambda: gone(pid) and clean())
        b = launch()
        os.kill(b.pid, signal.SIGTERM)
        wait_for(lambda: gone(b.pid) and clean())
        b.close()
        print("startup cancellation, failure, owner death and child death passed", flush=True)
        if WIN:
            # Compare the same workload: first concurrent use initializes
            # worker pools that a single serial launch does not exercise.
            cold = resource_count(daemon)
            list(pool.map(owned, range(100)))
            wait_for(clean)
            time.sleep(.3)
        baseline = resource_count(daemon)
        if WIN:
            print(f"Core handles cold/after 100 warm-ups: {cold}/{baseline}", flush=True)
        started = time.monotonic()
        list(pool.map(owned, range(count)))
        if baseline is not None:
            label = "handles" if WIN else "FDs"
            try:
                wait_for(lambda: resource_count(daemon) <= baseline + 2)
            finally:
                print(f"Core {label} before/after: {baseline}/{resource_count(daemon)}", flush=True)
        wait_for(clean)
        assert status() == daemon
        print(f"{count} fixture launches, 20 workers: {time.monotonic()-started:.2f}s", flush=True)
    if real:
        from orbibrowser import connect, launch as public_launch
        assert Path(os.environ["ORBI_EXECUTABLE_PATH"]).is_file()
        pid = run("real-owner-exit")
        wait_for(lambda: gone(pid) and clean())
        try:
            public_launch(timezone="Invalid/Zone")
            raise AssertionError("kernel accepted an invalid time zone")
        except RuntimeError as error:
            assert str(error) == "GENERATION_FAILED", error
        assert clean() and status() == daemon
        print("real kernel: abrupt SDK exit and launch rejection reclaimed", flush=True)
        if parallel:
            from contextlib import ExitStack
            started = time.monotonic()
            with ExitStack() as stack, ThreadPoolExecutor(max_workers=parallel) as pool:
                futures = [pool.submit(public_launch) for _ in range(parallel)]
                browsers = [stack.enter_context(f.result()) for f in futures]
                assert len({b.pid for b in browsers}) == parallel
                assert len({b.port for b in browsers}) == parallel
                assert {b._link.hello["pid"] for b in browsers} == {daemon}
                print(f"{parallel} concurrent real instances ready: {time.monotonic()-started:.2f}s", flush=True)
                list(pool.map(lambda b: b.close(), browsers))
                assert all(gone(b.pid) for b in browsers)
                wait_for(clean)
        with public_launch() as instance:
            assert instance._link.hello["pid"] == daemon
            os.kill(instance.pid, signal.SIGTERM)
            wait_for(lambda: gone(instance.pid) and clean())
        # Allow helpers to finish any delayed writes after an external exit.
        time.sleep(1)
        assert clean(), "profile recreated after external exit"
        detached = public_launch(profile="long-lived", detached=True)
        recovered = None
        try:
            attached = public_launch()
            assert attached._link.hello["pid"] == daemon
            # Only the process in this test's fresh, private runtime is targeted.
            os.kill(daemon, signal.SIGTERM if WIN else signal.SIGKILL)
            attached._link.close()
            wait_for(lambda: gone(daemon))
            # Race restart against Chromium shutdown, not just a dead PID.
            assert status() != daemon
            wait_for(lambda: gone(attached.pid))
            try:
                wait_for(clean)
            except AssertionError:
                print("remaining records:", len(list(home.glob("owner-*"))),
                      "directories:", [(len(list(d.iterdir())), (d / ".orbi-ephemeral").exists())
                                      for d in home.glob("tmp-*")], flush=True)
                raise
            recovered = connect("long-lived")
            assert recovered.pid == detached.pid
            # A restarted service grants a new route; do not reuse a stale URL.
            assert recovered.ws_endpoint != detached.ws_endpoint
        finally:
            (recovered or detached).close()
            wait_for(lambda: gone(detached.pid))
        print("real kernel: external exit, Core death, recovery and detached reconnect passed", flush=True)
    pid = status()
    wait_for(lambda: gone(pid), 40)
    assert clean() and not (home / IPC_FILE).exists()
    print("idle exit passed", flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] in {"status", "owner-exit", "real-owner-exit"}:
        worker(sys.argv[1])
    else:
        parser = argparse.ArgumentParser()
        parser.add_argument("--real", action="store_true", help="also use a local dev kernel")
        parser.add_argument("--count", type=int, default=100)
        parser.add_argument("--parallel", type=int, choices=range(1, 51), default=None,
                            help="concurrent browsers in the real-kernel check")
        args = parser.parse_args()
        for key in ("ORBI_LICENSE_KEY", "ORBI_LICENSE_ORIGIN"):
            os.environ.pop(key, None)
        assert CHILD.is_file()
        os.environ["ORBI_CORE_PATH"] = str(EXE)
        with tempfile.TemporaryDirectory(prefix="orbi-", ignore_cleanup_errors=True) as folder:
            home = Path(folder).resolve() / "ipc"
            os.environ.update(ORBI_CORE_HOME=str(home), ORBI_PROFILE_ROOT=str(home.parent / "profiles"))
            scenario(home, args.count, args.real, args.parallel)
