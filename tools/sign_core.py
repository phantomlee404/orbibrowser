"""Build the Core publishing folder. Never upload keys, contact R2, or sign arbitrary inputs."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile

from core_manifest import CATALOG_EXPIRY, HOSTS, generate, name


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*cmd, **kwargs):
    return subprocess.run(cmd, check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, **kwargs).stdout


def trusted(p, executable=False):
    st = p.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid()
            and st.st_nlink == 1 and not st.st_mode & 0o077
            and (not executable or st.st_mode & 0o100), "unsafe local signing file")


def verify(openssl, public, obj, scratch):
    raw = obj["payload"].encode()
    sig = bytes.fromhex(obj["signature"])
    require(len(sig) == 64 and len(raw) <= 2 << 20, "invalid envelope")
    payload = scratch / "verify-payload"
    signature = scratch / "verify-signature"
    payload.write_bytes(raw)
    signature.write_bytes(sig)
    run(openssl, "pkeyutl", "-verify", "-pubin", "-inkey", public,
        "-rawin", "-in", payload, "-sigfile", signature)
    data = json.loads(raw)
    require(data["version"] == data["protocol"] == data["resources"] == 1
            and data["channel"] == "stable" and data["sequence"] > 0
            and data["latest"] in data["releases"]
            and not set(data["revoked"]).intersection(data["releases"]), "invalid catalog")
    return data


def publish(artifacts, output, keys, openssl, previous, first, receipts, dry):
    require(bool(previous) != first, "specify either --first or --previous")
    require(not output.exists() and not output.is_symlink(), "output already exists")
    private, public = keys / "private.p8", keys / "public.pem"
    helper = keys / "bin" / "core-keychain"
    trusted(keys / "public.hex")
    trusted(public)
    trusted(private)
    trusted(helper, True)
    require(private.read_bytes().startswith(b"-----BEGIN ENCRYPTED PRIVATE KEY-----"),
            "expected encrypted PKCS#8")
    der = run(openssl, "pkey", "-pubin", "-in", public, "-outform", "DER")
    require(der[:12].hex() == "302a300506032b6570032100" and len(der) == 44, "expected Ed25519")
    pub = der[-32:].hex()
    require(pub == (keys / "public.hex").read_text().strip(), "public key mismatch")
    pins = generate(artifacts)
    v = pins["version"]
    require(re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+", v), "expected stable version")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratchdir:
        scratch = Path(scratchdir)
        old = {}
        if previous:
            require(previous.stat().st_size <= 2 << 20, "catalog too large")
            old = verify(openssl, public, json.loads(previous.read_bytes()), scratch)
        items = old.get("releases", {})
        revoked = old.get("revoked", [])
        # Migrate a finite catalog once, only with the exact accepted images.
        migrate = old.get("latest") == v and 0 < old["expires"] < CATALOG_EXPIRY
        if migrate:
            require(items.get(v) == pins["targets"], "catalog transition requires unchanged images")
        else:
            require(v not in items and v not in revoked, "never overwrite or reuse versions")
            if old:
                require(tuple(map(int, v.split("."))) > tuple(map(int, old["latest"].split("."))),
                        "new version must advance stable")
        staged = scratch / "core" / v
        staged.mkdir(parents=True)
        for h in HOSTS:
            dest = staged / name(h)
            shutil.copyfile(artifacts / name(h), dest)
            dest.chmod(0o700)
            require(pub.encode() in dest.read_bytes(), "missing embedded trust root: " + h)
            if h.startswith("darwin-") and os.uname().sysname == "Darwin":
                run("/usr/bin/codesign", "--verify", "--deep", "--strict", dest)
            if not dry:
                receipt = receipts / (h + ".log")
                require(receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_size <= 4096,
                        "missing native acceptance: " + h)
                check = receipt.read_text().splitlines()
                require("PASS 20 launches + rejection + cleanup + public key " +
                        pins["targets"][h]["sha256"] in check and "PASS idle shutdown" in check,
                        "missing native acceptance: " + h)
        require(generate(staged) == pins, "staging changed")
        items[v] = pins["targets"]
        data = dict(version=1, sequence=old.get("sequence", 0)+1, channel="stable", protocol=1,
                    resources=1, expires=CATALOG_EXPIRY, latest=v,
                    releases=items, revoked=revoked)
        if migrate:
            require(data == dict(old, sequence=old["sequence"]+1, expires=CATALOG_EXPIRY),
                    "catalog transition changed release data")
        raw = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
        if dry:
            print("Dry run only: image checks passed; acceptance receipts and signing skipped.")
            return
        payload = scratch / "payload"
        payload.write_bytes(raw)
        with subprocess.Popen([helper, "passphrase"], stdout=subprocess.PIPE) as keychain:
            sig = run(openssl, "pkeyutl", "-sign", "-rawin", "-in", payload,
                      "-inkey", private, "-passin", "stdin", stdin=keychain.stdout)
            require(keychain.wait() == 0, "Keychain access failed")
        env = dict(payload=raw.decode(), signature=sig.hex())
        require(verify(openssl, public, env, scratch) == data, "verification failed")
        index = staged.parent / "releases.json"
        index.write_text(json.dumps(env, separators=(",", ":")))
        require(index.stat().st_size <= 2 << 20, "catalog too large")
        require(generate(staged) == pins, "images changed after signing")
        require(not output.exists(), "output already exists")
        if migrate:
            shutil.rmtree(staged)
        staged.parent.rename(output)
        print("Verified publishing folder:", output)
        print("Catalog SHA-256:", hashlib.sha256((output / "releases.json").read_bytes()).hexdigest())


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("artifacts", "output", "keys", "openssl", "receipts"):
        parser.add_argument(key, type=Path)
    parser.add_argument("--first", action="store_true")
    parser.add_argument("--previous", type=Path)
    parser.add_argument("--dry", action="store_true")
    try:
        publish(**vars(parser.parse_args()))
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        parser.error(str(error) if isinstance(error, ValueError) else "check inputs, signing key or verification")
