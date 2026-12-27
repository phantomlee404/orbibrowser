"""SDK-owned environment metadata stored inside each persistent user-data-dir."""

import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys

ENVIRONMENT_FILE = ".orbi-environment.json"
TARGET_PLATFORMS = ("windows", "macos", "android")
_KERNEL_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+")
_KERNEL_MAJOR = re.compile(r"[0-9]+")


def is_kernel_version(value):
    return isinstance(value, str) and _KERNEL_VERSION.fullmatch(value) is not None


def is_kernel_major(value):
    return isinstance(value, str) and _KERNEL_MAJOR.fullmatch(value) is not None


def parse_kernel_version(value):
    if not is_kernel_version(value):
        raise ValueError("INVALID_KERNEL_VERSION")
    parts = tuple(int(part) for part in value.split("."))
    return value, str(parts[0]), parts


def kernel_major(value):
    return parse_kernel_version(value)[1]


def default_target_platform():
    return "macos" if sys.platform == "darwin" else "windows"


def font_platform(value):
    if value == "windows":
        return "windows"
    if value == "macos":
        return "mac"
    if value == "android":
        return "android"
    raise ValueError("INVALID_TARGET_PLATFORM")


def _validate(record):
    if (not isinstance(record, dict) or set(record) != {"version", "targetPlatform", "kernelVersion"}
            or type(record["version"]) is not int or record["version"] != 1
            or record["targetPlatform"] not in TARGET_PLATFORMS
            or not is_kernel_version(record["kernelVersion"])):
        raise RuntimeError("INVALID_ENVIRONMENT_METADATA")
    return {"version": 1, "targetPlatform": record["targetPlatform"],
            "kernelVersion": record["kernelVersion"]}


def environment_path(directory):
    return Path(directory) / ENVIRONMENT_FILE


def read_environment(directory):
    file = environment_path(directory)
    try:
        info = file.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
            or not 0 < info.st_size <= 4096):
        raise RuntimeError("INVALID_ENVIRONMENT_METADATA")
    try:
        record = json.loads(file.read_text("utf-8"))
    except (OSError, ValueError):
        raise RuntimeError("INVALID_ENVIRONMENT_METADATA") from None
    return _validate(record)


def write_environment(directory, record):
    value = _validate({"version": 1, **record})
    directory = Path(directory)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        info = directory.lstat()
    except OSError:
        raise RuntimeError("INVALID_PROFILE_DIRECTORY") from None
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise RuntimeError("INVALID_PROFILE_DIRECTORY")
    for child in directory.iterdir():
        if child.name.startswith(ENVIRONMENT_FILE + ".") and child.name.endswith(".tmp"):
            try:
                child.unlink()
            except OSError:
                pass
    target = environment_path(directory)
    try:
        existing = target.lstat()
    except FileNotFoundError:
        existing = None
    if existing is not None and (not stat.S_ISREG(existing.st_mode) or stat.S_ISLNK(existing.st_mode)):
        raise RuntimeError("INVALID_ENVIRONMENT_METADATA")
    temp = target.with_name(f"{ENVIRONMENT_FILE}.{secrets.token_hex(8)}.tmp")
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, json.dumps(value, separators=(",", ":")).encode())
        finally:
            os.close(fd)
        os.replace(temp, target)
    except BaseException:
        try:
            temp.unlink()
        except OSError:
            pass
        raise
    return value


def identity_target_platform(directory):
    file = Path(directory) / ".orbi-identity"
    try:
        info = file.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
            or not 64 < info.st_size <= 65536):
        raise RuntimeError("PROFILE_IDENTITY_INVALID")
    data = file.read_bytes()
    digest, body = data[:64], data[64:]
    if (re.fullmatch(rb"[0-9a-f]{64}", digest) is None
            or hashlib.sha256(body).hexdigest().encode() != digest):
        raise RuntimeError("PROFILE_IDENTITY_INVALID")
    try:
        record = json.loads(body)
    except ValueError:
        raise RuntimeError("PROFILE_IDENTITY_INVALID") from None
    platform = (record.get("stableOptions") or {}).get("platform")
    return platform if platform in TARGET_PLATFORMS else None


def legacy_kernel_version(directory):
    identity = Path(directory) / ".orbi-identity"
    try:
        identity.lstat()
    except FileNotFoundError:
        return None
    file = Path(directory) / "Last Version"
    try:
        info = file.lstat()
    except FileNotFoundError:
        return {}
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_size > 64:
        return {}
    match = re.fullmatch(r"([0-9]+)\.[0-9]+\.[0-9]+\.[0-9]+", file.read_text("utf-8").strip())
    return {"major": match.group(1), "version": match.group(0)} if match else {}

def kernel_mismatch(environment_version, requested_version, profile=None):
    if int(requested_version.split(".")[0]) <= int(environment_version.split(".")[0]):
        return RuntimeError(
            f"ENV_KERNEL_MISMATCH: environment kernel {environment_version}, "
            f"requested kernel {requested_version}. Persistent profiles cannot be downgraded."
        )
    name = profile if profile is not None else "<profile>"
    return RuntimeError(
        f"ENV_KERNEL_MISMATCH: environment kernel {environment_version}, "
        f"requested kernel {requested_version}. Run \"orbi upgrade {name} --kernel "
        f"{requested_version}\" before launching."
    )
