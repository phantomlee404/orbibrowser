"""Platform paths shared by SDK preflight and the Core GeoIP client."""
import os
from pathlib import Path
import subprocess

_WIN = os.name == "nt"
CURL = Path(os.environ["SystemRoot"]) / "System32/curl.exe" if _WIN else "/usr/bin/curl"
FLAGS = subprocess.CREATE_NO_WINDOW if _WIN else 0


def geo_root():
    default = (Path(os.environ["LOCALAPPDATA"]) / "OrbiBrowser/Cache" if _WIN
               else Path.home() / "Library/Caches/OrbiBrowser")
    root = Path(os.environ.get("ORBI_CACHE_ROOT", default))
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("INVALID_CACHE_DIRECTORY")
    return root
