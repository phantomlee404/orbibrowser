"""Native SDK/kernel pairs, independent of managed archive availability."""

import platform
import sys


HOST_LABELS = {
    "darwin-arm64": "mac-arm64", "darwin-x64": "mac-x64", "win32-x64": "win-x64",
    "linux-x64": "linux-x64", "linux-arm64": "linux-arm64",
}


def host_tag(system, machine):
    machine = machine.lower()
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}.get(machine, machine)
    tag = f"{system}-{arch}"
    return tag if tag in HOST_LABELS else None


HOST = host_tag(sys.platform, platform.machine())
