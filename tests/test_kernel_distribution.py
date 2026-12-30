"""Offline release selection and installation tests. No browser or CDN required."""

import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from orbibrowser import _kernel as kernel
from orbibrowser import _runtime as runtime
from orbibrowser._environment import write_environment

LABELS = {
    "darwin-arm64": "mac-arm64", "darwin-x64": "mac-x64", "win32-x64": "win-x64",
    "linux-x64": "linux-x64", "linux-arm64": "linux-arm64",
}
CDN = "https://download.orbibrowser.com/kernels"
BUILD = "159.0.8154.112.1"
RUN = subprocess.run


def release(version=BUILD, host="linux-x64", channel="stable", **fields):
    return {"host": host, "channel": channel, "version": version,
            "url": f"{CDN}/{version}/OrbiBrowser-{LABELS[host]}.zip",
            "executable": "bin/chrome", "bytes": 100, "sha256": "a" * 64,
            "executableSha256": "b" * 64, **fields}


def manifest(*items):
    return json.dumps({"version": 1, "releases": items}).encode()


def response(data, status=b"200", code=0):
    return subprocess.CompletedProcess([], code, stdout=data + status)


class DistributionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.override(patch.dict(os.environ, {"ORBI_CACHE_ROOT": str(self.root),
                                               "ORBI_FONT_ROOT": str(self.root / "fonts")}, clear=True))
        self.override(patch.object(kernel, "HOST", "linux-x64"))
        self.run = self.override(patch.object(subprocess, "run", side_effect=AssertionError("unexpected process")))

    def override(self, context):
        result = context.start()
        self.addCleanup(context.stop)
        return result

    def local(self, *items):
        path = self.root / "manifest.json"
        path.write_bytes(manifest(*items))
        os.environ["ORBI_RELEASE_MANIFEST"] = str(path)

    def test_online_selection_on_all_hosts(self):
        self.run.side_effect = None
        self.run.return_value = response(manifest(*[release(host=host) for host in LABELS]))
        for host in LABELS:
            with self.subTest(host=host), patch.object(kernel, "HOST", host):
                self.assertEqual(kernel.select_release()["url"], release(host=host)["url"])
        cmd = self.run.call_args.args[0]
        self.assertIn(CDN + "/releases.json", cmd)
        self.assertIn(str(2 << 20), cmd)
        self.assertEqual(cmd[cmd.index("--max-time") + 1], "10")
        self.assertNotIn("--location", cmd)

    def test_unordered_numeric_selection_and_channel(self):
        self.local(release("159.0.8154.112.2"), release("99.0.1.1.20"),
                   release("159.0.8154.112.10"), release("160.0.1.1.1"),
                   release("161.0.1.1.1", channel="preview"), release(),
                   release("170.0.0.0.1", host="win32-x64"))
        self.assertEqual(kernel.select_release()["version"], "160.0.1.1.1")
        self.assertEqual(kernel.select_release("159")["version"], "159.0.8154.112.10")
        self.assertEqual(kernel.select_release(BUILD)["version"], BUILD)
        self.assertEqual(kernel.select_release(release_channel="preview")["version"], "161.0.1.1.1")
        with self.assertRaisesRegex(RuntimeError, "KERNEL_NOT_PUBLISHED"):
            kernel.select_release("159.0.8154.112.3")
        self.run.assert_not_called()

    def test_profile_pins_major_but_honors_exact_version(self):
        self.local(release("160.0.1.1.1"), release("159.0.8154.112.2"), release())
        write_environment(self.root, {"targetPlatform": "windows", "kernelVersion": BUILD})
        with patch.object(runtime, "sync_fonts"), patch.object(kernel, "_install", return_value="fixture"):
            def resolve(request):
                prepared = {"directory": self.root, "profile": "test", "kernel": request,
                            "request": {"stableOptions": {}}}
                runtime.prepare_runtime(prepared)
                return prepared["kernel"]["browserVersion"]

            self.assertEqual(resolve({"browserVersion": BUILD}), BUILD)
            self.assertEqual(resolve({}), "159.0.8154.112.2")
            with self.assertRaisesRegex(RuntimeError, "ENV_KERNEL_MISMATCH"):
                resolve({"browserVersion": BUILD})
            with self.assertRaisesRegex(RuntimeError, "ENV_KERNEL_MISMATCH.*Use a new profile"):
                resolve({"browserVersion": "160"})

    def test_local_override_and_explicit_executable(self):
        for url in ("https://example.test/test.zip", "http://127.0.0.1:23456/test.zip"):
            self.local(release(url=url))
            self.assertEqual(kernel.select_release()["url"], url)
        os.environ["ORBI_RELEASE_MANIFEST"] = "relative.json"
        with self.assertRaisesRegex(ValueError, "INVALID_RELEASE_MANIFEST"):
            kernel.select_release()
        del os.environ["ORBI_RELEASE_MANIFEST"]
        os.environ["ORBI_EXECUTABLE_PATH"] = sys.executable
        self.assertEqual(kernel.executable({}), sys.executable)
        with self.assertRaisesRegex(ValueError, "KERNEL_SELECTION_CONFLICT"):
            kernel.executable({"browserVersion": "159"})
        self.run.assert_not_called()

    def test_only_network_failure_uses_bundled_manifest(self):
        self.run.side_effect = subprocess.TimeoutExpired("curl", 10)
        with patch.object(kernel, "_bundled_manifest", return_value=manifest(release())):
            self.assertEqual(kernel.select_release()["version"], BUILD)
        with patch.object(kernel, "_bundled_manifest", return_value=manifest()):
            with self.assertRaisesRegex(RuntimeError, "RELEASE_MANIFEST_UNAVAILABLE"):
                kernel.select_release()
        self.run.side_effect = None
        with patch.object(kernel, "_bundled_manifest", return_value=manifest(release())):
            for status in (b"404", b"503"):
                self.run.return_value = response(b"", status)
                self.assertEqual(kernel.select_release()["version"], BUILD)
        with patch.object(kernel, "_bundled_manifest", side_effect=AssertionError("unexpected fallback")):
            self.run.return_value = response(manifest())
            with self.assertRaisesRegex(RuntimeError, "KERNEL_NOT_PUBLISHED"):
                kernel.select_release()
            for result in (response(b"invalid"), response(b"", b"302"), response(b"x" * ((2 << 20) + 1)),
                           response(b"", b"200", 63), response(manifest(release(bytes=True))),
                           response(manifest(release(url="https://example.test/bad.zip"))),
                           response(manifest(release(url=release(host="linux-arm64")["url"])))):
                self.run.return_value = result
                with self.assertRaisesRegex(ValueError, "INVALID_RELEASE_MANIFEST|INVALID_KERNEL_URL"):
                    kernel.select_release()

    def test_private_download_keeps_query_off_argv_and_sanitizes_unpack_errors(self):
        url = 'https://example.invalid/archive.zip?label=private-value&note="text"&part=%2B'
        self.local(release(url=url + "\n"))
        with self.assertRaisesRegex(ValueError, "INVALID_KERNEL_URL"):
            kernel.select_release()
        self.run.assert_not_called()

        data = b"fixture"
        self.local(release(url=url, host="darwin-arm64", bytes=len(data),
                           sha256=hashlib.sha256(data).hexdigest()))

        def download_or_fail(cmd, **kwargs):
            if cmd[0] == kernel.CURL:
                self.assertNotIn("private-value", " ".join(map(str, cmd)))
                self.assertEqual(cmd[cmd.index("--config") + 1], "-")
                self.assertEqual(cmd[cmd.index("--speed-limit") + 1], "1")
                self.assertEqual(cmd[cmd.index("--speed-time") + 1], "120")
                self.assertEqual(cmd[cmd.index("--max-time") + 1], "3600")
                self.assertEqual(kwargs["timeout"], 3605)
                self.assertEqual(kwargs["input"], ("url = " + json.dumps(url) + "\n").encode())
                Path(cmd[cmd.index("--output") + 1]).write_bytes(data)
                return response(b"")
            self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
            raise subprocess.CalledProcessError(1, cmd)

        self.run.side_effect = download_or_fail
        with patch.object(kernel, "HOST", "darwin-arm64"), patch.object(kernel, "_WIN", False):
            with self.assertRaisesRegex(RuntimeError, "^KERNEL_UNPACK_FAILED$"):
                kernel.install_kernel()
        self.assertEqual(self.run.call_count, 2)

    def test_invalid_download_and_conflicting_entries(self):
        self.local(release(), release(bytes=2))
        with self.assertRaisesRegex(ValueError, "INVALID_RELEASE_MANIFEST"):
            kernel.select_release()
        self.local(release(url="http://example.test/archive.zip"))
        with self.assertRaisesRegex(ValueError, "INVALID_KERNEL_URL"):
            kernel.select_release()
        self.local(release(bytes=4))

        def corrupt(cmd, **kwargs):
            Path(cmd[cmd.index("--output") + 1]).write_bytes(b"data")
            return response(b"")

        self.run.side_effect = corrupt
        with self.assertRaisesRegex(RuntimeError, "INVALID_KERNEL_ARCHIVE"):
            kernel.install_kernel()
        self.assertEqual(list((self.root / "kernels").iterdir()), [])

    def test_linux_cache_root(self):
        del os.environ["ORBI_CACHE_ROOT"]
        os.environ["XDG_CACHE_HOME"] = str(self.root)
        self.assertEqual(kernel._cache_root(), self.root / "OrbiBrowser")
        os.environ["XDG_CACHE_HOME"] = "relative"
        with patch.object(Path, "home", return_value=self.root):
            self.assertEqual(kernel._cache_root(), self.root / ".cache/OrbiBrowser")

    def test_launch_reuses_one_pinned_manifest(self):
        import orbibrowser

        self.run.side_effect = None
        self.run.return_value = response(manifest(release()))
        with patch.object(orbibrowser._core, "call", side_effect=["verified-kernel", {}]) as rpc, \
                patch.object(orbibrowser._core, "launch") as start:
            orbibrowser.launch()
            self.run.assert_called_once()
            kernel_call, fonts_call = rpc.call_args_list
            self.assertEqual(kernel_call.args[0], "runtime.kernel")
            self.assertEqual(kernel_call.args[1]["item"]["version"], BUILD)
            self.assertEqual(fonts_call.args[0], "runtime.fonts")
            self.assertEqual(start.call_args.args[0]["executable"], "verified-kernel")

    @unittest.skipUnless(sys.platform == "darwin", "Requires macOS ditto")
    def test_macos_ditto_extracts_the_application(self):
        exe = "OrbiBrowser.app/Contents/MacOS/OrbiBrowser"
        data = BytesIO()
        with zipfile.ZipFile(data, "w") as bundle:
            entry = zipfile.ZipInfo(exe)
            entry.external_attr = (stat.S_IFREG | 0o755) << 16
            bundle.writestr(entry, b"fixture")
        archive = data.getvalue()
        self.local(release(host="darwin-x64", executable=exe, bytes=len(archive),
                           sha256=hashlib.sha256(archive).hexdigest(),
                           executableSha256=hashlib.sha256(b"fixture").hexdigest()))

        def download_or_unpack(cmd, **kwargs):
            if cmd[0] == "/usr/bin/ditto":
                return RUN(cmd, **kwargs)
            self.assertEqual(cmd[0], kernel.CURL)
            self.assertNotIn("--location", cmd)
            Path(cmd[cmd.index("--output") + 1]).write_bytes(archive)
            return response(b"")

        with patch.object(kernel, "HOST", "darwin-x64"):
            self.run.side_effect = download_or_unpack
            installed = Path(kernel.install_kernel())
            self.assertTrue(os.access(installed, os.X_OK))
            self.assertEqual(installed.read_bytes(), b"fixture")

    def test_linux_rejects_unsafe_entries(self):
        for path, kind in (("../outside", stat.S_IFREG), ("entry", stat.S_IFLNK)):
            buf = BytesIO()
            with zipfile.ZipFile(buf, "w") as bundle:
                entry = zipfile.ZipInfo(path)
                entry.external_attr = (kind | 0o755) << 16
                bundle.writestr(entry, b"fixture")
            with self.assertRaisesRegex(RuntimeError, "INVALID_KERNEL_ARCHIVE"):
                kernel._unpack_linux(buf, self.root / "staged", "bin/chrome")
            self.assertFalse((self.root / "outside").exists())

    @unittest.skipIf(os.name == "nt", "Unix archive modes")
    def test_linux_install_and_validated_cache(self):
        data = BytesIO()
        with zipfile.ZipFile(data, "w") as bundle:
            for name, mode in (("bin/chrome", 0o755), ("bin/helper", 0o755), ("bin/data", 0o644)):
                entry = zipfile.ZipInfo(name)
                entry.external_attr = (stat.S_IFREG | mode) << 16
                bundle.writestr(entry, name.encode())
        archive = data.getvalue()
        self.local(release(url="http://127.0.0.1:23456/test.zip", bytes=len(archive),
                           sha256=hashlib.sha256(archive).hexdigest(),
                           executableSha256=hashlib.sha256(b"bin/chrome").hexdigest()))

        def download(cmd, **kwargs):
            Path(cmd[cmd.index("--output") + 1]).write_bytes(archive)
            return response(b"")

        self.run.side_effect = download
        exe = Path(kernel.install_kernel())
        self.assertTrue(os.access(exe, os.X_OK))
        self.assertTrue(os.access(exe.with_name("helper"), os.X_OK))
        self.assertFalse(os.access(exe.with_name("data"), os.X_OK))
        self.assertEqual(kernel.install_kernel(), str(exe))
        self.assertEqual(exe.read_bytes(), b"bin/chrome")
        self.run.assert_called_once()
        exe.write_bytes(b"corrupt")
        with self.assertRaisesRegex(RuntimeError, "INVALID_KERNEL_EXECUTABLE"):
            kernel.install_kernel()


if __name__ == "__main__":
    unittest.main()
