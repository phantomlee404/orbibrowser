"""Offline SDK checks; the standalone lifecycle stress test is separate."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from orbibrowser import _runtime, launch


class CoreTests(unittest.TestCase):
    def test_core_download_identifies_the_sdk_and_reuses_verified_cache(self):
        import hashlib
        import tempfile
        from orbibrowser import _bootstrap

        data = b"fixture" * 32
        pin = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        manifest = {"version": "1.2.3", "protocol": 1, "targets": {_bootstrap.HOST: pin}}
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path, "home", return_value=Path(tmp)), \
                patch.object(_bootstrap, "build_opener") as build, \
                patch.dict(os.environ, LOCALAPPDATA=tmp, ORBI_CORE_BASE_URL="http://127.0.0.1:1234"):
            opener = build.return_value
            response = opener.open.return_value.__enter__.return_value
            response.status = 200
            response.read.side_effect = [data, b""]
            target = _bootstrap.install(manifest)
            self.assertEqual(target.read_bytes(), data)
            self.assertEqual(opener.addheaders, [("User-Agent", "OrbiBrowser-Python CoreBootstrap/1.2.3")])
            self.assertEqual(_bootstrap.install(manifest), target)
            opener.open.assert_called_once()

    def test_explicit_roots_do_not_require_user_home(self):
        import tempfile
        from orbibrowser import _core, _fonts

        with tempfile.TemporaryDirectory() as tmp, patch.object(Path, "home", side_effect=RuntimeError), \
                patch.dict(os.environ, ORBI_CORE_HOME=tmp, ORBI_FONT_ROOT=tmp):
            self.assertEqual(_core._home(), Path(tmp))
            self.assertEqual(_fonts.font_root(), Path(tmp))

    def test_invalid_override_fails_before_preflight(self):
        with patch.dict(os.environ, ORBI_CORE_PATH="relative"):
            with self.assertRaisesRegex(RuntimeError, "INVALID_CORE_PATH"):
                launch()

    def test_only_share_in_flight_checks(self):
        # Synchronize on Future.result so the leader cannot finish before
        # all followers have actually joined the same operation.
        waiting = threading.Barrier(8)
        previous = _runtime.Future

        class Observed(previous):
            def result(self, timeout=None):
                if not self.done():
                    waiting.wait(5)
                return super().result(timeout)

        def sync(platform):
            waiting.wait(5)
            raise RuntimeError("fixture")

        with patch.object(_runtime, "Future", Observed), \
                patch.object(_runtime, "sync_fonts", side_effect=sync) as check, \
                ThreadPoolExecutor(max_workers=8) as pool:
            futures = [pool.submit(_runtime._fonts, "windows") for _ in range(8)]
            for f in futures:
                self.assertEqual(str(f.exception(timeout=10)), "fixture")
            check.assert_called_once()
        with patch.object(_runtime, "sync_fonts", return_value="fresh") as fresh:
            self.assertEqual(_runtime._fonts("windows"), "fresh")
            fresh.assert_called_once()
        self.assertFalse(_runtime._flights)


@unittest.skipIf(sys.version_info < (3, 11), "release tooling needs tomllib")
class ReleasePinTests(unittest.TestCase):
    def test_only_complete_matching_pins_can_ship(self):
        from tools.core_manifest import check_pins, HOSTS
        import tempfile
        import json

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("core", "go", "contract"):
                (root / name).mkdir()
            (root / "core/Cargo.toml").write_text('[package]\nversion="1.2.3"\n')
            data = dict(version="1.2.3", protocol=1, targets={})

            def write():
                for folder in ("go", "contract"):
                    (root / folder / "core.json").write_text(json.dumps(data))

            write()
            with self.assertRaisesRegex(ValueError, "five"):
                check_pins(root)
            data["targets"] = {host: dict(bytes=256, sha256="a"*64) for host in HOSTS}
            write()
            check_pins(root)
            (root / "go/core.json").write_text("{}")
            with self.assertRaisesRegex(ValueError, "differ"):
                check_pins(root)

    def test_independent_readback_and_architectures(self):
        import tempfile
        import struct
        from tools.core_manifest import HOSTS, name, compare_readback

        with tempfile.TemporaryDirectory() as tmp:
            local, fetched = Path(tmp)/"local", Path(tmp)/"fetched"
            local.mkdir()
            fetched.mkdir()
            for host in HOSTS:
                buf = bytearray(256)
                arm = host.endswith("arm64")
                if host.startswith("darwin"):
                    struct.pack_into("<II", buf, 0, 0xfeedfacf, 0x100000c if arm else 0x1000007)
                elif host.startswith("linux"):
                    buf[:6] = bytes.fromhex("7f454c460201")
                    struct.pack_into("<H", buf, 18, 183 if arm else 62)
                else:
                    buf[:2] = b"MZ"
                    struct.pack_into("<I", buf, 60, 128)
                    buf[128:134] = bytes.fromhex("504500006486")
                for folder in (local, fetched):
                    (folder/name(host)).write_bytes(buf)
            self.assertEqual(len(compare_readback(local, fetched)["targets"]), 5)
            stale = fetched/name("linux-arm64")
            stale.write_bytes(stale.read_bytes()+b"x")
            with self.assertRaisesRegex(ValueError, "differs"):
                compare_readback(local, fetched)
            stale.write_bytes((local/name("linux-x64")).read_bytes())
            with self.assertRaisesRegex(ValueError, "architecture"):
                compare_readback(local, fetched)
