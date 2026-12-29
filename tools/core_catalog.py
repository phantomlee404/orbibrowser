"""Offline stable Core catalog preparation. Never accepts a private key."""
import argparse
import json
import re
from pathlib import Path

from core_manifest import CATALOG_EXPIRY, generate


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("output", type=Path)
    p.add_argument("--previous", type=Path, help="independently verified prior envelope")
    p.add_argument("--artifacts", type=Path, help="five native images built from this checkout")
    p.add_argument("--revoke", action="append", default=[])
    p.add_argument("--latest")
    p.add_argument("--seal", nargs=2, type=Path, metavar=("PAYLOAD", "DETACHED_SIGNATURE"))
    args = p.parse_args()
    if args.seal:
        payload, sig = (path.read_bytes() for path in args.seal)
        if len(sig) != 64:
            p.error("expected a raw Ed25519 signature")
        result = dict(payload=payload.decode("utf-8"), signature=sig.hex())
    else:
        old = json.loads(json.loads(args.previous.read_bytes())["payload"]) if args.previous else {}
        releases = old.get("releases", {})
        revoked = set(old.get("revoked", []))
        latest = old.get("latest")
        if args.artifacts:
            pin = generate(args.artifacts)
            latest = pin["version"]
            if latest in releases or latest in revoked:
                p.error("use a new version")
            releases[latest] = pin["targets"]
        for v in args.revoke:
            if v not in releases:
                p.error("unknown release")
            del releases[v]
            revoked.add(v)
        latest = args.latest or latest
        if latest not in releases or not re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+", latest):
            p.error("choose a supported latest version")
        result = dict(version=1, protocol=1, resources=1, channel="stable",
                      sequence=old.get("sequence", 0)+1, expires=CATALOG_EXPIRY, latest=latest,
                      releases=releases, revoked=sorted(revoked))
    data = json.dumps(result, separators=(",", ":"), sort_keys=True).encode()
    if len(data) > 2 << 20:
        p.error("index too large")
    with args.output.open("xb") as f:
        f.write(data)


if __name__ == "__main__":
    main()
