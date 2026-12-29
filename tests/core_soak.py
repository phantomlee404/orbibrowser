"""Opt-in Linux dev soak: hold one browser open and repeatedly create a second."""
from concurrent.futures import ThreadPoolExecutor
import argparse
import json
import os
from pathlib import Path
import signal
import tempfile
import time

from core_lifecycle import BIN, gone, status, wait_for
from orbibrowser import launch


def sample(pid, start, cycles, event):
    proc = Path("/proc") / str(pid)
    metrics = {k: int(v.split()[0]) for k, v in
               (line.split(":", 1) for line in (proc / "status").read_text().splitlines())
               if k in {"VmRSS", "Threads"}}
    print(json.dumps(dict(event=event, elapsed=round(time.monotonic()-start, 2),
                          cycles=cycles, pid=pid, fds=len(list((proc/"fd").iterdir())),
                          **metrics)), flush=True)


def soak(home, duration, interval, workers):
    os.environ.update(ORBI_CORE_HOME=str(home), ORBI_CORE_PATH=str(BIN / "orbi-core"),
                      ORBI_PROFILE_ROOT=str(home.parent / "profiles"), ORBI_PREFETCH_FONTS="0",
                      ORBI_FONT_BASE_URL="http://127.0.0.1:1")
    for key in ("ORBI_LICENSE_KEY", "ORBI_LICENSE_ORIGIN"):
        os.environ.pop(key, None)
    assert Path(os.environ["ORBI_EXECUTABLE_PATH"]).is_file()
    with launch() as anchor:
        pid = anchor._link.hello["pid"]
        start = time.monotonic()
        cycles = 0
        sample(pid, start, cycles, "start")
        times = []
        def cycle(_):
            before = time.monotonic()
            with launch() as probe:
                elapsed = time.monotonic()-before
                assert probe._link.hello["pid"] == pid
                assert probe.pid != anchor.pid and probe.port != anchor.port
            assert gone(probe.pid)
            return elapsed

        with ThreadPoolExecutor(max_workers=workers) as pool:
            while time.monotonic() - start < duration:
                times.extend(pool.map(cycle, range(workers)))
                wait_for(lambda: len(list(home.glob("tmp-*"))) == 1)
                assert status() == pid and not gone(anchor.pid)
                cycles += workers
                sample(pid, start, cycles, "sample")
                time.sleep(max(0, min(interval, duration - (time.monotonic()-start))))
        assert status() == pid and not gone(anchor.pid)
        times.sort()
        print(json.dumps(dict(event="latency", p50=times[len(times)//2],
                              p95=times[int(len(times)*.95)], maximum=times[-1])), flush=True)
    wait_for(lambda: gone(anchor.pid) and not any(home.glob("tmp-*")) and not any(home.glob("owner-*")))
    sample(pid, start, cycles, "closed")
    wait_for(lambda: gone(pid), 45)
    print(json.dumps(dict(event="passed", cycles=cycles, seconds=duration)), flush=True)


def stop(signum, frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--seconds", type=int, default=86400)
    parser.add_argument("--interval", type=int, default=60)
    parser.add_argument("--workers", type=int, choices=range(1, 21), default=1)
    args = parser.parse_args()
    assert args.seconds > 0 and args.interval >= 0 and Path("/proc/self/fd").is_dir()
    signal.signal(signal.SIGTERM, stop)
    with tempfile.TemporaryDirectory(dir=Path.cwd(), prefix="soak-") as d:
        soak(Path(d) / "ipc", args.seconds, args.interval, args.workers)
