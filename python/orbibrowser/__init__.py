"""Launch and reconnect to local OrbiBrowser instances over CDP."""

import os

from . import _core
from ._kernel import install_kernel
from ._prepare import prepare_launch as _prepare_launch
from ._profile import persistent as _persistent
from ._runtime import prepare_runtime as _prepare_runtime

__all__ = ["launch", "connect", "install_kernel"]


def launch(*, profile=None, detached=False, core_url=None, **options):
    """Start a CDP instance. A named profile keeps data between launches."""
    if type(detached) is not bool or (detached and profile is None):
        raise ValueError("INVALID_LIFECYCLE")
    if core_url is not None:
        from ._server import address
        address(core_url)
        if any(k in options for k in ("extension_paths", "geoip", "browser_version", "release_channel")):
            raise ValueError("SERVER_MANAGED_RESOURCE")
        prepared = _prepare_launch(**options)
        if profile is not None:
            import hashlib
            import unicodedata
            profile = unicodedata.normalize("NFC", profile)
            prepared["request"]["profileId"] = hashlib.sha256(profile.encode()).hexdigest()
        if detached:
            prepared["request"]["detached"] = True
        return _core.launch(prepared, profile, core_url)
    if "ORBI_CORE_PATH" in os.environ:
        _core.executable()
    prepared = _prepare_launch(**options)
    if profile is not None:
        _persistent(prepared, profile)
    _prepare_runtime(prepared, shared=True)
    if detached:
        prepared["request"]["detached"] = True
    return _core.launch(prepared, profile)


def connect(profile, *, core_url=None):
    """Reconnect to an existing named detached instance."""
    return _core.connect(profile, core_url)
