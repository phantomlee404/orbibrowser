"""Check version staging against a tiny independent Git repository, without a registry."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "tools/stage_sdk_release.py"


@unittest.skipIf(sys.version_info < (3, 12), "SDK release tooling runs on Python 3.12+")
class SDKReleaseTest(unittest.TestCase):
    def test_stage_only_tracked_sources_and_keep_development_guard(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pin = {"bytes": 128, "sha256": "a" * 64}
            hosts = ("darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64")
            core = dict(protocol=1, version="0.3.0", targets=dict.fromkeys(hosts, pin))
            for name in ("contract", "go"):
                (root / name).mkdir()
                (root / name / "core.json").write_text(json.dumps(core))
                (root / name / "releases.json").write_text('{"version":1,"releases":[]}')
            (root / "go/go.mod").write_text("module github.com/phantomlee404/orbibrowser/go\n")
            (root / "pyproject.toml").write_text('[project]\nname = "orbibrowser"\nversion = "0.1.0.dev0"\n')
            pkg = {"name": "orbibrowser", "version": "0.1.0-dev.0"}
            (root / "package.json").write_text(json.dumps(dict(pkg, private=True)))
            (root / "package-lock.json").write_text(json.dumps(dict(pkg, packages={"": pkg})))
            for cmd in (["init", "-q"], ["add", "."], ["-c", "user.name=Example",
                        "-c", "user.email=example@example.org", "commit", "--no-gpg-sign", "-qm", "Fixture"]):
                subprocess.run(["git", *cmd], cwd=root, check=True)
            (root / "untracked").write_text("local")
            dest = root / "out"

            def run(tag):
                return subprocess.run([sys.executable, SCRIPT, tag, dest], cwd=root, capture_output=True)

            for tag in ("v01.2.3", "1.2.3", "v1.2.3-preview", "go/v1.2.3", "v1.2.3/other"):
                self.assertNotEqual(run(tag).returncode, 0)
                self.assertFalse(dest.exists())
            result = run("v1.2.3")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse((dest / "untracked").exists())
            self.assertTrue(json.loads((root / "package.json").read_text())["private"])
            self.assertNotIn("private", json.loads((dest / "package.json").read_text()))
            for name in ("package.json", "package-lock.json"):
                self.assertEqual(json.loads((dest / name).read_text())["version"], "1.2.3")
            self.assertIn('version = "1.2.3"', (dest / "pyproject.toml").read_text())
            self.assertNotEqual(run("v2.0.0").returncode, 0)

            # Staging must fail even for manual rehearsals with divergent or missing pins.
            core["targets"].pop("linux-arm64")
            for name, error in (("go", b"Core manifests differ"), ("contract", b"all five Core pins")):
                (root / name / "core.json").write_text(json.dumps(core))
                subprocess.run(["git", "-c", "user.name=Example", "-c", "user.email=example@example.org",
                                "commit", "--no-gpg-sign", "-qam", "Incomplete pins"], cwd=root, check=True)
                dest = root / ("invalid-" + name)
                failure = run("v1.2.3")
                self.assertNotEqual(failure.returncode, 0)
                self.assertIn(error, failure.stderr)


@unittest.skipIf(sys.version_info < (3, 12), "SDK release tooling runs on Python 3.12+")
class SDKArchiveTest(unittest.TestCase):
    def test_reject_changed_contract_and_extra_file(self):
        sys.path.insert(0, str(SCRIPT.parent))
        self.addCleanup(sys.path.pop, 0)
        from check_sdk_archives import compare

        with tempfile.TemporaryDirectory() as temp:
            pin = Path(temp) / "core.json"
            pin.write_bytes(b"original")
            expected = {"contract/core.json": pin}
            files = {"contract/core.json": b"original"}
            compare(files, expected)
            with self.assertRaisesRegex(ValueError, "file list"):
                compare({**files, "unexpected.txt": b""}, expected)
            with self.assertRaisesRegex(ValueError, "packaged file differs"):
                compare({"contract/core.json": b"changed"}, expected)

    def test_reject_member_outside_package_and_symlink(self):
        import tarfile
        sys.path.insert(0, str(SCRIPT.parent))
        self.addCleanup(sys.path.pop, 0)
        from check_sdk_archives import archive_files

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "example.tgz"
            for name, kind in (("other/README.md", tarfile.REGTYPE), ("package/link", tarfile.SYMTYPE)):
                with tarfile.open(path, "w:gz") as tar:
                    item = tarfile.TarInfo(name)
                    item.type = kind
                    tar.addfile(item)
                with self.assertRaisesRegex(ValueError, "unexpected"):
                    archive_files(path, "package/")
