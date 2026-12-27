"""Shared on-disk naming with JS. Chromium owns the lock and identity."""

import hashlib
import os
from pathlib import Path
import stat
import sys
import unicodedata


def profile_root():
    if "ORBI_PROFILE_ROOT" in os.environ:
        root = Path(os.environ["ORBI_PROFILE_ROOT"])
    elif os.name == "nt":
        root = Path(os.environ["LOCALAPPDATA"]) / "OrbiBrowser" / "Profiles"
    elif sys.platform == "darwin":
        root = Path.home() / "Library/Application Support/OrbiBrowser/Profiles"
    else:
        root = Path.home() / ".local/share/OrbiBrowser/Profiles"
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("INVALID_PROFILE_ROOT")
    return root


def profile_path(name, *, create=True):
    if not isinstance(name, str):
        raise ValueError("INVALID_PROFILE_NAME")
    name = unicodedata.normalize("NFC", name)
    if (not name or name != name.strip() or name in {".", ".."} or
            any(c in "/\\" or ord(c) < 32 or ord(c) == 127 for c in name)
            or len(name.encode()) > 128):
        raise ValueError("INVALID_PROFILE_NAME")
    root = profile_root()
    directory = root / hashlib.sha256(name.encode()).hexdigest()
    for path in (root, directory):
        if create:
            path.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.lstat()
        if (not stat.S_ISDIR(info.st_mode) or getattr(info, "st_reparse_tag", 0)
                or (os.name != "nt" and (info.st_uid != os.geteuid() or info.st_mode & 0o077))):
            raise ValueError("INVALID_PROFILE_DIRECTORY")
    return directory


def persistent(prepared, name):
    directory = profile_path(name)
    prepared["directory"] = directory
    prepared["profile"] = name if isinstance(name, str) else name
    prepared["request"]["profileId"] = directory.name
    return prepared
