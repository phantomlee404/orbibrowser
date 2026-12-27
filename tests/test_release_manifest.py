"""Offline CLI checks with synthetic ZIPs. No built browser or network required."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "tools/release_manifest.py"
BASE = "https://download.orbibrowser.com/kernels"
VERSION = "159.0.8154.112.10"
APP = "OrbiBrowser.app/Contents/MacOS/OrbiBrowser"
HOSTS = {
    "mac-arm64": ("darwin-arm64", APP),
    "mac-x64": ("darwin-x64", APP),
    "win-x64": ("win32-x64", "orbibrowser.exe"),
    "linux-x64": ("linux-x64", "orbibrowser"),
    "linux-arm64": ("linux-arm64", "orbibrowser"),
}


class ReleaseManifestTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "source.json"
        self.source.write_text('{"version":1,"releases":[]}', encoding="utf-8")
        self.output = self.root / "upload"

    def archive(self, label, version=VERSION, *, entry=None, mode=None, extra=None, extra_mode=0o100644, data=None):
        suffix = f"-{version}-202601021530" if version else ""
        path = self.root / f"OrbiBrowser-{label}{suffix}.zip"
        with zipfile.ZipFile(path, "w") as bundle:
            def add(name, content, bits):
                member = zipfile.ZipInfo(name)
                # Preserve deliberate backslashes even on Windows, where ZipInfo normalizes them.
                member.filename = name
                member.create_system = 3
                member.external_attr = bits << 16
                bundle.writestr(member, content)
            add(entry or HOSTS[label][1], label.encode() if data is None else data,
                mode if mode is not None else (0o100644 if label == "win-x64" else 0o100755))
            if extra:
                add(extra, b"other", extra_mode)
        return path

    def cli(self, *options, error=None, channel="stable", source=None):
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--channel", channel, "--manifest",
             str(source or self.source), *map(str, options)],
            cwd=self.root, capture_output=True, text=True, timeout=15,
        )
        if error:
            self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
            self.assertIn(error, result.stderr)
            self.assertFalse(result.stdout)
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_all_hosts_and_upload_tree(self):
        self.output.mkdir()
        archives = {label: self.archive(label) for label in HOSTS}
        flags = [arg for label, path in archives.items() for arg in ("--" + label, path)]
        original = self.source.read_bytes()
        go = self.root / "go.json"
        result = self.cli(*flags, "--output-dir", self.output, "--go-manifest", go)
        self.assertEqual(self.source.read_bytes(), original)
        kernels = self.output / "kernels"
        self.assertEqual(json.loads((kernels / "releases-v1.json").read_bytes()), result)
        self.assertEqual(json.loads(go.read_bytes()), result)
        self.assertEqual(result["version"], 1)
        self.assertEqual(len(result["releases"]), 5)
        by_host = {row["host"]: row for row in result["releases"]}
        for label, (host, executable) in HOSTS.items():
            file = f"OrbiBrowser-{label}.zip"
            content = archives[label].read_bytes()
            self.assertEqual((kernels / VERSION / file).read_bytes(), content)
            self.assertEqual(by_host[host], dict(
                host=host, version=VERSION, channel="stable", url=f"{BASE}/{VERSION}/{file}",
                bytes=len(content), sha256=hashlib.sha256(content).hexdigest(),
                executable=executable, executableSha256=hashlib.sha256(label.encode()).hexdigest(),
            ))
        self.cli(*flags, "--output-dir", self.output, error="empty or absent")
        self.assertEqual(json.loads((kernels / "releases-v1.json").read_bytes()), result)

    def test_partial_merge_legacy_aliases_and_numeric_order(self):
        older = "159.0.8154.112.9"
        initial = self.cli("--mac", self.archive("mac-arm64", older), "--mac-executable", APP,
                           "--win", self.archive("win-x64", older), "--win-executable", "orbibrowser.exe")
        self.source.write_text(json.dumps(initial), encoding="utf-8")
        args = ("--linux-arm64", self.archive("linux-arm64", entry="chrome"), "--linux-arm64-executable", "chrome")
        result = self.cli(*args, "--output-dir", self.output)
        self.assertEqual(result["releases"][0]["executable"], "chrome")
        self.assertEqual(result["releases"][1:], initial["releases"])
        self.assertEqual(len(list(self.output.rglob("*.zip"))), 1)
        merged = self.output / "kernels/releases-v1.json"
        self.assertEqual(self.cli(*args, source=merged), result)
        update = self.cli("--mac-x64", self.archive("mac-x64"), source=merged)
        self.assertEqual([r["version"] for r in update["releases"]], [VERSION, VERSION, older, older])
        self.assertEqual(json.loads(merged.read_bytes()), result)

    def test_immutable_entries_and_shared_channel_asset(self):
        path = self.archive("win-x64")
        first = self.cli("--win", path, channel="preview")
        self.source.write_text(json.dumps(first), encoding="utf-8")
        promoted = self.cli("--win-x64", path)
        self.assertEqual({row["channel"] for row in promoted["releases"]}, {"preview", "stable"})
        self.assertEqual(len({row["url"] for row in promoted["releases"]}), 1)
        self.cli("--win", path, "--base-url", "https://example.org", channel="preview",
                 error="conflicting release")
        changed = self.archive("win-x64", data=b"new build")
        self.cli("--win", changed, "--output-dir", self.output, error="same URL")
        self.assertFalse(self.output.exists())
        self.assertEqual(json.loads(self.source.read_bytes()), first)

    def test_renamed_zip_requires_explicit_version(self):
        path = self.archive("linux-x64", version=None)
        self.cli("--linux-x64", path, error="--version")
        result = self.cli("--linux-x64", path, "--version", VERSION)
        self.assertEqual(result["releases"][0]["url"], f"{BASE}/{VERSION}/{path.name}")
        self.cli("--linux-x64", path, "--version", "159.0", error="five-part")
        self.cli("--linux-arm64", path, "--version", VERSION, error="invalid kernel package name")

    def test_reject_invalid_input_and_no_partial_publication(self):
        mac = self.archive("mac-arm64")
        self.cli(error="at least one")
        self.cli("--win-executable", "absent", error="requires")
        self.cli("--mac", mac, "--base-url", "http://example.org", error="HTTPS")
        self.cli("--mac", mac, "--go-manifest", self.source, error="separate JSON")
        self.cli("--mac", mac, "--mac-executable", "../wrong", error="invalid executable path")
        self.cli("--mac", mac, "--win", self.archive("win-x64", "159.0.8154.112.11"),
                 "--output-dir", self.output, error="versions differ")
        self.assertFalse(self.output.exists())
        self.output.mkdir()
        self.cli("--mac", mac, "--linux-x64", self.archive("linux-x64", entry="other"),
                 "--output-dir", self.output, error="missing executable")
        self.assertEqual(list(self.output.iterdir()), [])
        self.source.write_text('{"version":1,"releases":[{}]}', encoding="utf-8")
        self.cli("--mac", mac, error="invalid source release")

    def test_zip_structure_and_executable_modes(self):
        for label in ("mac-arm64", "mac-x64", "linux-x64", "linux-arm64"):
            with self.subTest(label=label):
                self.cli("--" + label, self.archive(label, mode=0o100644), error="invalid executable mode")
        self.cli("--win", self.archive("win-x64", mode=0o120777), error="invalid executable mode")
        self.cli("--win", self.archive("win-x64", data=b""), error="missing executable")
        self.cli("--linux-arm64", self.archive("linux-arm64", extra="link", extra_mode=0o120777),
                 error="only regular files")
        self.cli("--mac", self.archive("mac-arm64", extra="OrbiBrowser.app"), error="invalid executable parent")
        for path in ("../outside", "/absolute", "ORBIBROWSER.EXE", "bad\\name", "dir//unsafe"):
            with self.subTest(path=path):
                self.cli("--win", self.archive("win-x64", extra=path), error="unsafe ZIP path")


if __name__ == "__main__":
    unittest.main()
