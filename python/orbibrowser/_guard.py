"""Cross-SDK cache guard. Byte 0 is locked, byte 1 is advisory progress."""

from contextlib import contextmanager
import errno
import os
import stat
import struct
import sys
import time

from ._progress import stage

# Some filesystems do not expose intermediate sizes while curl writes.
KERNEL_DOWNLOAD_SECONDS = 3600


def _try_lock(fd, shared):
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        import msvcrt

        # Synchronous file, zero-offset OVERLAPPED (two pointers, two DWORDs, handle).
        overlapped = ctypes.create_string_buffer(3 * ctypes.sizeof(ctypes.c_void_p) + 8)
        handle = wintypes.HANDLE(msvcrt.get_osfhandle(fd))
        flags = 1 if shared else 3  # FAIL_IMMEDIATELY, optionally EXCLUSIVE_LOCK
        if ctypes.windll.kernel32.LockFileEx(handle, flags, 0, 1, 0, overlapped):
            return True
        error = ctypes.GetLastError()
        if error == 33:  # ERROR_LOCK_VIOLATION
            return False
        raise ctypes.WinError(error)

    import fcntl
    try:
        if sys.platform == "linux":
            # Linux x64/arm64: open-file-description locks also exclude sibling threads.
            kind = fcntl.F_RDLCK if shared else fcntl.F_WRLCK
            fcntl.fcntl(fd, fcntl.F_OFD_SETLK, struct.pack("@hhqqi4x", kind, 0, 0, 1, 0))
        else:
            kind = fcntl.LOCK_SH if shared else fcntl.LOCK_EX
            fcntl.flock(fd, kind | fcntl.LOCK_NB)
        return True
    except OSError as error:
        if error.errno not in (errno.EACCES, errno.EAGAIN):
            raise
        return False


@contextmanager
def cache_guard(path, label, *, shared=False, background=False, kernel=False):
    # Never unlink this inode: other processes may have opened it already.
    invalid = "INVALID_KERNEL_CACHE" if kernel else "INVALID_FONT_ROOT"
    if path.is_symlink():
        raise RuntimeError(invalid)
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    fd = os.open(path, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise RuntimeError(invalid)

        def publish(value):
            try:
                os.lseek(fd, 1, os.SEEK_SET)
                os.write(fd, bytes([value]))
            except OSError:
                pass  # Reporting is optional and must not abort an install.

        last = 0
        timeout = KERNEL_DOWNLOAD_SECONDS + 330 if kernel else 630
        deadline = time.monotonic() + timeout
        while not _try_lock(fd, shared):
            if background:
                yield None
                return
            os.lseek(fd, 1, os.SEEK_SET)
            value = int.from_bytes(os.read(fd, 1), "little")
            if 1 <= value <= 101 and value != last:
                if not last or (value - 1) // 10 != (last - 1) // 10:
                    stage(f"Shared download: {label} {value - 1}%")
                last = value
                deadline = time.monotonic() + timeout
            if time.monotonic() >= deadline:
                raise RuntimeError("KERNEL_INSTALL_TIMEOUT" if kernel else "FONT_SYNC_TIMEOUT")
            time.sleep(.1)

        if not shared:
            publish(0)
        try:
            yield publish
        finally:
            if not shared:
                publish(0)
    finally:
        os.close(fd)
