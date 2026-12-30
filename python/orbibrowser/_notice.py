"""Terminal-only styling; never mix runtime diagnostics into stdout."""
import os
from pathlib import Path
import re
import shutil
import sys


def binary():
    if os.name == "nt":
        root = Path(os.environ["LOCALAPPDATA"])
        if not root.is_absolute():
            raise RuntimeError("INVALID_CORE_CACHE")
        return root / "OrbiBrowser/bin/orbi.exe"
    return Path.home() / ".orbibrowser/bin/orbi"


def notice(version, latest=None):
    if not sys.stderr or not all(re.fullmatch(r"[0-9]+(?:\.[0-9]+){2}", s) for s in (version, latest or version)):
        return
    path = shutil.which("orbi")
    try:
        enabled = bool(path and binary().samefile(path))
    except OSError:
        enabled = False
    cmd = "orbi" if enabled else ("~/.orbibrowser/bin/orbi" if os.name != "nt"
                                  else r'& "$env:LOCALAPPDATA\OrbiBrowser\bin\orbi.exe"')
    lines = []
    if latest:
        lines.extend([(93, f"Orbi update available: {version} → {latest}"), (96, f"Run: {cmd} update")])
    else:
        lines.append((92, f"✓ Orbi {version} installed successfully."))
    if not enabled:
        lines.extend([(93, "💡 Enable the global 'orbi' command"), (96, cmd + " setup")])
    tty = sys.stderr.isatty() and os.environ.get("TERM") != "dumb"
    def paint(c, s):
        return f"\033[1;{c}m{s}\033[0m" if tty else s

    output = []
    if not latest:
        output.append(paint(*lines.pop(0)))
    if tty and lines:
        width = max(50, max(len(s) + s.count("💡") + 4 for _, s in lines))
        if output:
            output.append("")
        output.append(paint(96, "╭" + "─" * width + "╮"))
        for color, s in lines:
            if s.endswith(" setup"):
                output.append(paint(96, "│" + " " * width + "│"))
            padding = width - 2 - len(s) - s.count("💡")
            output.append(paint(96, "│  ") + paint(color, s) + paint(96, " " * padding + "│"))
        output.append(paint(96, "╰" + "─" * width + "╯"))
    else:
        output.extend(s for _, s in lines)
    text = "\n".join(output) + "\n"
    try:
        sys.stderr.write(text)
    except UnicodeEncodeError:
        sys.stderr.write(text.encode("ascii", "replace").decode())
