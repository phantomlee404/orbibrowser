"""Exercise the offline signer with disposable keys and synthetic image headers."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

if sys.version_info < (3, 11):
    raise unittest.SkipTest("Core signing tools require Python 3.11+")

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import sign_core as signer
from core_manifest import HOSTS, name


@unittest.skipUnless(os.name == "posix" and shutil.which("openssl"), "Unix and OpenSSL required")
class SignTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.openssl = Path(shutil.which("openssl"))
        if not signer.run(self.openssl, "version").startswith((b"OpenSSL 3.", b"OpenSSL 4.")):
            self.skipTest("OpenSSL 3+ required")
        self.keys = self.root / "keys"
        self.images = self.root / "images"
        self.receipts = self.root / "receipts"
        self.out = self.root / "batch/core"
        for folder in (self.keys / "bin", self.images, self.receipts):
            folder.mkdir(parents=True)
        key = self.keys / "private.p8"
        password = self.keys / "bin" / "test-only"
        password.write_text(secrets.token_hex(32) + "\n")
        helper = password.with_name("core-keychain")
        helper.write_text('#!/bin/sh\n[ "$1" = passphrase ] && cat "$(dirname "$0")/test-only"\n')
        helper.chmod(0o700)
        password.chmod(0o600)
        signer.run(self.openssl, "genpkey", "-algorithm", "Ed25519", "-aes-256-cbc",
                   "-pass", "stdin", "-out", key, input=password.read_bytes())
        pem = self.keys / "public.pem"
        signer.run(self.openssl, "pkey", "-in", key, "-passin", "stdin", "-pubout",
                   "-out", pem, input=password.read_bytes())
        public = signer.run(self.openssl, "pkey", "-pubin", "-in", pem, "-outform", "DER")[-32:].hex()
        hexfile = self.keys / "public.hex"
        hexfile.write_text(public)
        for file in (pem, key, hexfile):
            file.chmod(0o600)
        for host in HOSTS:
            data = bytearray(256)
            arm = host.endswith("arm64")
            if host.startswith("darwin"):
                struct.pack_into("<II", data, 0, 0xfeedfacf, 0x100000c if arm else 0x1000007)
            elif host.startswith("linux"):
                data[:6] = b"\x7fELF\x02\x01"
                struct.pack_into("<H", data, 18, 183 if arm else 62)
            else:
                data[:2] = b"MZ"
                struct.pack_into("<I", data, 60, 80)
                data[80:86] = b"PE\x00\x00\x64\x86"
            data[160:224] = public.encode()
            (self.images / name(host)).write_bytes(data)
            digest = hashlib.sha256(data).hexdigest()
            (self.receipts / (host + ".log")).write_text(
                "PASS 20 launches + rejection + cleanup + public key " + digest + "\nPASS idle shutdown\n")

    def publish(self, previous=None, dry=False):
        real_run = signer.run

        def synthetic_macs(cmd, *args, **kw):
            if cmd != "/usr/bin/codesign":
                return real_run(cmd, *args, **kw)
            self.assertEqual(args[:3], ("--verify", "--deep", "--strict"))

        with patch.object(signer, "run", synthetic_macs):
            signer.publish(self.images, self.out, self.keys, self.openssl, previous,
                           previous is None, self.receipts, dry)

    def test_first_and_immutable_catalog(self):
        self.publish()
        previous = self.out / "releases.json"
        first = signer.verify(self.openssl, self.keys / "public.pem",
                              json.loads(previous.read_bytes()), self.root)
        self.assertEqual(first["sequence"], 1)
        self.assertEqual(first["releases"][first["latest"]], signer.generate(self.images)["targets"])
        with self.assertRaisesRegex(ValueError, "already exists"):
            self.publish()
        self.assertEqual(first["expires"], 253402300799)
        self.out = self.root / "second/core"
        with self.assertRaisesRegex(ValueError, "reuse"):
            self.publish(previous)

    def test_migrate_only_unchanged_finite_catalog(self):
        with patch.object(signer, "CATALOG_EXPIRY", 1801123030):
            self.publish()
        previous = self.out / "releases.json"
        old = signer.verify(self.openssl, self.keys / "public.pem",
                            json.loads(previous.read_bytes()), self.root)
        self.out = self.root / "transition/core"
        image = self.images / name("linux-arm64")
        original = image.read_bytes()
        image.write_bytes(original + b"x")
        with self.assertRaisesRegex(ValueError, "unchanged images"):
            self.publish(previous)
        image.write_bytes(original)
        self.publish(previous)
        self.assertEqual([p.name for p in self.out.iterdir()], ["releases.json"])
        new = signer.verify(self.openssl, self.keys / "public.pem",
                            json.loads((self.out / "releases.json").read_bytes()), self.root)
        self.assertEqual(new, dict(old, sequence=old["sequence"] + 1, expires=253402300799))

    def test_reject_modified_history(self):
        self.publish()
        previous = self.out / "releases.json"
        env = json.loads(previous.read_bytes())
        env["payload"] += " "
        previous.write_text(json.dumps(env))
        self.out = self.root / "second"
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish(previous)
        self.assertFalse(self.out.exists())

    def test_reject_missing_receipt(self):
        (self.receipts / "linux-arm64.log").unlink()
        self.publish(dry=True)
        with self.assertRaisesRegex(ValueError, "acceptance: linux-arm64"):
            self.publish()
        self.assertFalse(self.out.exists())

    def test_reject_changed_binary(self):
        image = self.images / name("win32-x64")
        image.write_bytes(image.read_bytes() + b"x")
        with self.assertRaisesRegex(ValueError, "acceptance: win32-x64"):
            self.publish()
        self.assertFalse(self.out.exists())

    def test_reject_wrong_root(self):
        image = self.images / name("linux-x64")
        image.write_bytes(image.read_bytes()[:160])
        with self.assertRaisesRegex(ValueError, "trust root"):
            self.publish()

    def test_reject_unsafe_permissions(self):
        (self.keys / "private.p8").chmod(0o644)
        with self.assertRaisesRegex(ValueError, "unsafe"):
            self.publish()


if __name__ == "__main__":
    unittest.main()
