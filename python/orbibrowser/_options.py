"""Normalize explicit options only; the kernel owns profile and host defaults."""

import json
from pathlib import Path
import re


_schema = Path(__file__).resolve().with_name("options.json")
if not _schema.is_file():
    _schema = _schema.parents[2] / "contract/options.json"
_CONTRACT = json.loads(_schema.read_text("utf-8"))


if _CONTRACT.pop('version', None) != 1:
    raise ValueError('INVALID_OPTIONS_SCHEMA')


def _snake_case(key):
    return re.sub(r"(?=[A-Z]|3p)", "_", key).lower()


_FIELDS = {
    _snake_case(key): (section, key, kind)
    for section, fields in _CONTRACT.items()
    for key, kind in fields.items()
}
_MEDIA = _CONTRACT["stableOptions"]["mediaDevices"]
_MEDIA_FIELDS = {_snake_case(key): key for key in _MEDIA["fields"]}
_MAX_SAFE = 2**53 - 1


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and "\0" not in value


def _valid(kind, value):
    if isinstance(kind, list):
        return value in kind
    if kind == "boolean":
        return type(value) is bool
    if kind == "text":
        return _text(value)
    if kind == "strings":
        return isinstance(value, list) and all(map(_text, value))
    if kind == "proxy":
        return _text(value) or (
            isinstance(value, dict)
            and _text(value.get("server"))
            and value.keys() <= {"server", "username", "password", "bypass"}
            and all(isinstance(v, str) and "\0" not in v for v in value.values())
        )
    if kind == "object":
        return isinstance(value, dict)
    if kind == "positiveNumber":
        return type(value) in (int, float) and 0 < value <= _MAX_SAFE
    if kind in ("positiveInteger", "nonnegativeInteger"):
        return type(value) is int and (0 if kind == "nonnegativeInteger" else 1) <= value <= _MAX_SAFE
    return False


def _seed(value):
    if type(value) is int and 0 <= value <= _MAX_SAFE:
        return f"{value:032x}"
    if isinstance(value, str) and re.fullmatch("[0-9a-fA-F]{32}", value):
        return value.lower()
    raise ValueError("invalid seed")


def normalize_options(**options):
    """Separate SDK-only settings from the launch v1 payload."""
    request = {"stableOptions": {}, "runtime": {}}
    sdk = {}
    for name, value in options.items():
        if name == "seed":
            request["seed"] = _seed(value)
            continue
        if name not in _FIELDS:
            raise ValueError(f"unknown option: {name}")
        section, key, kind = _FIELDS[name]
        if key == "geolocation":
            if not isinstance(value, dict) or not value.keys() <= kind.keys():
                raise ValueError("invalid option: geolocation")
            position = {}
            for field, rule in kind.items():
                if field not in value and not rule["required"]:
                    continue
                number = value.get(field)
                if type(number) not in (int, float) or not rule["min"] <= number <= rule["max"]:
                    raise ValueError(f"invalid option: geolocation.{field}")
                position[field] = number
            request[section][key] = position
            continue
        if key == "mediaDevices":
            if not isinstance(value, dict):
                raise ValueError("invalid option: media_devices")
            counts = {}
            for field, count in value.items():
                if (
                    field not in _MEDIA_FIELDS
                    or type(count) is not int
                    or not _MEDIA["min"] <= count <= _MEDIA["max"]
                ):
                    raise ValueError(f"invalid option: media_devices.{field}")
                counts[_MEDIA_FIELDS[field]] = count
            if counts:
                request[section][key] = counts
            continue
        if not _valid(kind, value):
            raise ValueError(f"invalid option: {name}")
        if key == "args" and any(
            not re.match(r"^--[a-zA-Z0-9][\w-]*(?:=|$)", arg, re.ASCII) or arg.lower().startswith(
                ("--fingerprint", "--user-data-dir", "--remote-debugging", "--type",
                 "--fb-profile", "--orbibrowser-profile", "--orbi-", "--profile-directory")
            ) for arg in value
        ):
            raise ValueError("invalid or managed argument")
        dest = sdk if section == "sdk" else request[section]
        dest[key] = value
    mode = request["stableOptions"].get("webrtc")
    if mode not in (None, "custom") and "webrtcIp" in request["runtime"]:
        raise ValueError("webrtc_ip requires custom WebRTC mode")
    return {"request": request, "sdk": sdk}
