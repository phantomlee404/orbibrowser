"""Generate offline, standalone installer scripts after release pins are verified."""
import argparse
import json
from pathlib import Path
from core_manifest import check_pins, name

ROOT = Path(__file__).resolve().parents[1]


def generate(root, output):
    check_pins(root)
    manifest = json.loads((root / "contract/core.json").read_bytes())
    output.mkdir(exist_ok=False, parents=True)
    cases = []
    for host, pin in sorted(manifest["targets"].items()):
        if host != "win32-x64":
            cases.append(f'  {host}) bytes={pin["bytes"]}; digest={pin["sha256"]} ;;')
    pin = manifest["targets"]["win32-x64"]
    for ext in ("sh", "ps1"):
        template = (ROOT / "install" / ("install." + ext + ".in")).read_text()
        script = (template.replace("@VERSION@", manifest["version"])
                  .replace("@CASES@", "\n".join(cases))
                  .replace("@SIZE@", str(pin["bytes"]))
                  .replace("@SHA256@", pin["sha256"])
                  .replace("@EXE@", name("win32-x64")))
        target = output / ("install." + ext)
        target.write_text(script, encoding="utf-8", newline="\n")
        if ext == "sh":
            target.chmod(0o755)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    generate(ROOT, parser.parse_args().output)
