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
            for name in ("contract", "go"):
                (root / name).mkdir()
                (root / name / "releases-v1.json").write_text('{"version":1,"releases":[]}')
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
