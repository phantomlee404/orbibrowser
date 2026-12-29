"""Launch and reconnect to local OrbiBrowser instances over CDP."""

import os

from . import _core
from ._kernel import install_kernel
from ._prepare import prepare_launch as _prepare_launch
from ._profile import persistent as _persistent
from ._runtime import prepare_runtime as _prepare_runtime

__all__ = ["launch", "connect", "install_kernel"]


def launch(*, profile=None, detached=False, **options):
    """Start a CDP instance. A named profile keeps data between launches."""
    if type(detached) is not bool or (detached and profile is None):
        raise ValueError("INVALID_LIFECYCLE")
    if "ORBI_CORE_PATH" in os.environ:
        _core.executable()
    prepared = _prepare_launch(**options)
    if profile is not None:
        _persistent(prepared, profile)
    _prepare_runtime(prepared, shared=True)
    if detached:
        prepared["request"]["detached"] = True
    return _core.launch(prepared, profile)


def connect(profile):
    """Reconnect to an existing named detached instance."""
    return _core.connect(profile)
