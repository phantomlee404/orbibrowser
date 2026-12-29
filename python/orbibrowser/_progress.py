"""Report only actual payload transfers; never log paths, URLs or credentials."""

from contextlib import contextmanager
import sys
from threading import Event, Thread


def _write(text):
    if sys.stderr is not None:
        try:
            sys.stderr.write(text)
            sys.stderr.flush()
        except (OSError, ValueError):
            pass


def stage(message):
    _write(f"[OrbiBrowser] {message}\n")


class Progress:
    def __init__(self, label, total, publish, quiet=False):
        self.publish = publish
        self.quiet = quiet
        self.label = label
        self.total = total
        self.done = 0
        self.last = -10
        self.tty = bool(sys.stderr and sys.stderr.isatty())
        self.advance(0)

    def advance(self, size):
        percent = min(100, size * 100 // self.total)
        if percent <= self.last or (not self.tty and percent // 10 == self.last // 10):
            return
        self.last = percent
        self.publish(percent + 1)
        if self.quiet:
            return
        blocks = percent // 5
        line = (f"Downloading {self.label} "
                f"[{'#' * blocks}{'-' * (20 - blocks)}] {percent:3}%")
        if self.tty:
            _write('\r[OrbiBrowser] ' + line + ('\n' if percent == 100 else ''))
        else:
            stage(line)

    @contextmanager
    def track(self, file, size):
        stop = Event()

        def poll():
            while not stop.wait(.25):
                try:
                    self.advance(self.done + min(size, file.lstat().st_size))
                except OSError:
                    pass

        worker = Thread(target=poll, daemon=True)
        worker.start()
        try:
            yield
        finally:
            stop.set()
            worker.join()
            if not self.quiet and self.tty and self.last < 100 and sys.exc_info()[0] is not None:
                _write("\n")
        self.done += size
        self.advance(self.done)


def resource_status(msg):
    label = {"fonts": "Fonts", "kernel": "Kernel", "geoip": "GeoIP"}.get(msg.get("resource"))
    action = msg.get("stage")
    if not label or action not in ("checking", "waiting", "download", "verify", "extract", "ready", "failed"):
        return
    received, total = msg["received"], msg["total"]
    detail = ""
    if action == "download":
        detail = f" {received * 100 // total}%" if total else f" {received} bytes"
    prefix = "Waiting for shared " if msg.get("shared") and action not in ("ready", "failed") else ""
    stage(f"{prefix}{label}: {action}{detail} ({msg['elapsed']}s)")
