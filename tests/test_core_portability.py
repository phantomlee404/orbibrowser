"""Offline regression checks for the release image inspection tool."""
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from core_portability import check


class PortabilityTests(unittest.TestCase):
    def test_known_roots_and_anonymous_paths(self):
        mac = b"\xcf\xfa\xed\xfe"
        self.assertFalse(check("darwin-arm64", mac + b"/build/toolchain/src/lib.rs\0/tmp/orbi-"))
        for root in ("/Users/example/", "/Volumes/build/", "/home/builder/", "/private/var/folders/"):
            for encoding in ("ascii", "utf-16le"):
                self.assertTrue(check("darwin-x64", mac + root.encode(encoding)))

    def test_windows_paths_and_debug_record(self):
        header = b"MZ" + b"RSDS" + bytes(20)
        self.assertFalse(check("win32-x64", header + b"orbi_core.pdb\0"))
        self.assertTrue(check("win32-x64", header + b"other/dir/orbi_core.pdb\0"))
        for encoding in ("ascii", "utf-16le"):
            path = r"D:\build\project\src\lib.rs".encode(encoding)
            self.assertTrue(check("win32-x64", b"MZ" + path))

    def test_glibc_versions_are_numeric(self):
        with redirect_stdout(StringIO()):
            for host in ("linux-x64", "linux-arm64"):
                elf = b"\x7fELF"
                self.assertTrue(check(host, elf))
                old = elf + b"GLIBC_2.9\0GLIBC_2.31\0"
                self.assertFalse(check(host, old))
                self.assertTrue(check(host, old + b"GLIBC_2.39\0"))
                self.assertTrue(check(host, old + b"GLIBC_PRIVATE\0"))
