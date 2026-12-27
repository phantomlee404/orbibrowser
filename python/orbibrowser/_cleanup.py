"""Detached cleanup for one SDK-created temporary CDP directory."""

import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import sys
import tempfile
import time


def identity(directory):
    info = directory.lstat()
    marker = (directory / ".orbi-ephemeral").lstat()
    if (not stat.S_ISDIR(info.st_mode) or not stat.S_ISREG(marker.st_mode)
            or marker.st_size or marker.st_nlink != 1 or not info.st_ino or not marker.st_ino
            or getattr(info, "st_reparse_tag", 0) or getattr(marker, "st_reparse_tag", 0)):
        raise ValueError("INVALID_TEMP_PROFILE")
    return f"{info.st_dev}:{info.st_ino}:{marker.st_dev}:{marker.st_ino}"


def wait_exit(pid):
    if os.name == "nt":
        import _winapi
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except OSError as exc:
            return exc.winerror == 87  # No process with that ID.
        try:
            return _winapi.WaitForSingleObject(handle, 15000) == _winapi.WAIT_OBJECT_0
        finally:
            _winapi.CloseHandle(handle)
    for _ in range(150):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(.1)
    return False


def cleanup(directory, expected):
    if identity(directory) != expected:
        raise ValueError("PROFILE_CHANGED")
    tomb = directory.with_name("orbi-clean-" + secrets.token_hex(16))
    directory.rename(tomb)
    for attempt in range(7):
        if identity(tomb) != expected:
            raise ValueError("PROFILE_CHANGED")
        try:
            shutil.rmtree(tomb)
            return
        except PermissionError:
            if attempt == 6:
                raise
            time.sleep(.15)


if __name__ == "__main__":
    directory, pid, expected = sys.argv[1:]
    directory = Path(directory)
    if (not directory.is_absolute() or directory.parent.resolve() != Path(tempfile.gettempdir()).resolve()
            or not re.fullmatch(r"orbi-cdp-py-[a-z0-9_]{8}", directory.name)):
        sys.exit(1)
    # EOF when the owner closes the instance or dies, even under SIGKILL.
    sys.stdin.buffer.read(1)
    if not wait_exit(int(pid)):
        sys.exit(1)
    cleanup(directory, expected)
