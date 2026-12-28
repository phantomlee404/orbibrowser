"""Resolve environment metadata, kernel patch level and managed fonts before launch."""

import os

from ._environment import (
    default_target_platform, identity_target_platform, is_kernel_major, is_kernel_version,
    kernel_major, kernel_mismatch, legacy_kernel_version, parse_kernel_version, read_environment,
    TARGET_PLATFORMS, write_environment,
)
from ._fonts import sync_fonts
from ._kernel import executable, select_release


def _requested_version(selection, channel):
    try:
        return select_release(browser_version=selection, release_channel=channel)["version"]
    except Exception:
        return selection


def prepare_runtime(prepared):
    directory = prepared.get("directory")
    metadata = read_environment(directory) if directory is not None else None
    requested_platform = prepared["request"]["stableOptions"].get("platform")
    if metadata and requested_platform is not None and requested_platform != metadata["targetPlatform"]:
        raise RuntimeError("PROFILE_INPUT_MISMATCH")
    target_platform = (metadata or {}).get("targetPlatform") or requested_platform
    if target_platform is None and directory is not None:
        target_platform = identity_target_platform(directory)
    target_platform = target_platform or default_target_platform()
    if target_platform not in TARGET_PLATFORMS:
        raise ValueError("INVALID_TARGET_PLATFORM")
    legacy = legacy_kernel_version(directory) if not metadata and directory is not None else None
    if legacy == {}:
        raise RuntimeError("ENVIRONMENT_METADATA_MISSING")
    environment_present = bool(metadata) or bool(legacy)
    environment_major = kernel_major(metadata["kernelVersion"]) if metadata else (
        legacy.get("major") if legacy else None)
    environment_display = metadata["kernelVersion"] if metadata else (
        legacy.get("version") if legacy else None)

    prepared["target_platform"] = target_platform
    selection = prepared["kernel"]
    requested = selection.get("browserVersion")
    channel = selection.get("releaseChannel", "stable")
    profile = prepared.get("profile")

    local = "ORBI_EXECUTABLE_PATH" in os.environ
    if requested is not None:
        if not (is_kernel_version(requested) or is_kernel_major(requested)):
            raise ValueError("INVALID_KERNEL_VERSION")
        requested_major = requested if is_kernel_major(requested) else kernel_major(requested)
        if environment_present and requested_major != environment_major:
            display = requested if local else _requested_version(requested, channel)
            raise kernel_mismatch(environment_display, display, profile)
    if local:
        prepared["executable"] = executable(selection)
        sync_fonts(platform=target_platform)
        return prepared

    if requested is None:
        requested = environment_major
    item = select_release(browser_version=requested, release_channel=channel)
    if metadata and parse_kernel_version(item["version"])[2] < parse_kernel_version(environment_display)[2]:
        raise kernel_mismatch(environment_display, item["version"], profile)
    # The installer must use the exact entry resolved during this launch.
    prepared["executable"] = executable(selection, release=item)
    prepared["kernel"] = {"browserVersion": item["version"], "releaseChannel": channel}
    if directory is not None:
        next_metadata = {"targetPlatform": target_platform, "kernelVersion": item["version"]}
        if (not metadata or metadata["targetPlatform"] != target_platform
                or metadata["kernelVersion"] != item["version"]):
            write_environment(directory, next_metadata)
    sync_fonts(platform=target_platform)
    return prepared
