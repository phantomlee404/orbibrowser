"""Exercise generated bootstrap assets without network access or PATH changes."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(ROOT / "tools"))
from orbibrowser import _notice
import installers
from core_manifest import HOSTS


class TestInstall(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "Unix installer")
    def test_scripts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = b'#!/bin/sh\n[ "$1" = setup ] || exit 1\necho ok\n#' + b'x' * 96
            pin = dict(bytes=len(script), sha256=hashlib.sha256(script).hexdigest())
            for name in ("contract", "go"):
                (root/name).mkdir()
                (root/name/"core.json").write_text(json.dumps(dict(
                    version="0.3.0", protocol=1, targets=dict.fromkeys(HOSTS, pin))))
            out = root / "generated"
            installers.generate(root, out)
            ps = (out/"install.ps1").read_text()
            self.assertIn(pin["sha256"], ps)
            self.assertIn("orbi-core-win32-x64.exe", ps)
            self.assertNotIn("@VERSION@", ps)
            curl = root/"curl"
            curl.write_text('#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n'
                            'if [ "$1" = -o ]; then cp "$HOME/payload" "$2"; exit $?; fi\n'
                            'shift\ndone\nexit 1\n')
            curl.chmod(0o700)
            def invoke():
                return subprocess.run(["sh", out/"install.sh"], capture_output=True,
                                      env=dict(HOME=tmp, PATH=tmp+":/usr/bin:/bin"))
            dest = root/".orbibrowser/bin/orbi"
            (root/"payload").write_bytes(b'a' * len(script))
            self.assertNotEqual(invoke().returncode, 0)
            self.assertFalse(dest.exists())
            (root/"payload").write_bytes(script)
            self.assertEqual(invoke().stdout, b"ok\n")
            (root/"payload").unlink()
            self.assertEqual(invoke().stdout, b"ok\n")
            dest.write_bytes(b"other")
            self.assertNotEqual(invoke().returncode, 0)
            self.assertEqual(dest.read_bytes(), b"other")
            (root/"go/core.json").write_text("{}")
            with self.assertRaises(ValueError):
                installers.generate(root, root / "bad")

    def test_notice(self):
        def capture(latest=None, tty=True, enabled=False):
            stderr = io.StringIO()
            stderr.isatty = lambda: tty
            with patch("sys.stderr", stderr), patch.dict(os.environ, TERM="xterm"), \
                    patch.object(_notice, "binary", return_value=Path(sys.executable)), \
                    patch("shutil.which", return_value=sys.executable if enabled else None):
                _notice.notice("0.3.0", latest)
            return stderr.getvalue()
        first = capture()
        self.assertIn("✓ Orbi 0.3.0 installed successfully.", first)
        self.assertNotIn("Restart", first)
        box = re.sub(r"\033\[[0-9;]*m", "", first).splitlines()[2:]
        self.assertTrue(box[0].startswith("╭") and box[-1].endswith("╯"))
        self.assertEqual(len({len(line)+line.count("💡") for line in box}), 1)
        self.assertIn(" setup", first)
        self.assertIn("Run: orbi update", capture("0.3.2", enabled=True))
        self.assertNotIn(" setup", capture("0.3.2", enabled=True))
        self.assertNotIn("\033", capture("0.3.2", tty=False))
        self.assertFalse(capture("bad\nversion"))
