"""Prepare runtime resources after selecting a trusted local kernel."""

from ipaddress import ip_address
import json
import math
import os
import re
import subprocess

from . import _core
from ._city import geo_root, CURL, FLAGS
from ._options import normalize_options
from ._license import license_options


def _fixed_proxy(proxy):
    if not isinstance(proxy, str) or len(proxy) > 512:
        return False
    match = re.fullmatch(
        r"(?:https?|socks5)://(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?/?", proxy, re.I | re.ASCII
    )
    if not match or not 1 <= int(match[2] or "80") <= 65535:
        return False
    host = match[1]
    if host.startswith("[") or re.fullmatch(r"[0-9.]+", host):
        try:
            if host.startswith("["):
                return ip_address(host[1:-1]).version == 6
            return ip_address(host).version == 4
        except ValueError:
            return False
    name = host[:-1] if host.endswith(".") else host
    return len(name) <= 253 and all(
        0 < len(label) <= 63 and not label.startswith("-") and not label.endswith("-")
        for label in name.split(".")
    )


def _probe_address(proxy):
    scheme, authority = proxy.rstrip("/").split("://")
    scheme = scheme.lower()
    if not re.search(r":[0-9]+$", authority):
        default = {"http": 80, "https": 443, "socks5": 1080}[scheme]
        authority += f":{default}"
    return f"{'socks5h' if scheme == 'socks5' else scheme}://{authority}"


def _proxy_config(runtime):
    proxy = runtime.get("proxy")
    server = proxy.get("server") if isinstance(proxy, dict) else proxy
    if not _fixed_proxy(server):
        raise ValueError("expected a fixed HTTP, HTTPS or SOCKS5 proxy")
    config = f'proxy = "{_probe_address(server)}"'
    if isinstance(proxy, str) or proxy.keys() == {"server"}:
        runtime["proxy"] = server
        return config
    if (proxy.keys() != {"server", "username", "password"} or server.lower().startswith("socks5:") or
            not all(re.fullmatch(r"[ -~]{1,256}", proxy[k]) for k in ("username", "password")) or
            ":" in proxy["username"]):
        raise ValueError("INVALID_PROXY")
    runtime["proxy"] = dict(proxy)
    login = json.dumps(proxy["username"] + ":" + proxy["password"])
    return f"{config}\nproxy-basic\nproxy-user = {login}"


_PROBE_ENDPOINTS = (
    ("https://cloudflare.com/cdn-cgi/trace", "trace"),
    ("https://ifconfig.me/ip", "plain"),
    ("https://api.ipify.org/", "plain"),
)


def _parse_probe_response(kind, body):
    value = body.strip()
    if kind == "trace":
        match = re.search(r"^ip=(.+)$", value, re.M)
        if not match:
            return None
        value = match.group(1).strip()
    elif kind == "ipip":
        match = re.search(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", value)
        if not match:
            return None
        value = match.group(0)
    try:
        return str(ip_address(value))
    except ValueError:
        return None


def _probe(config):
    for url, kind in _PROBE_ENDPOINTS:
        try:
            output = subprocess.check_output([
                CURL, "-q", "--silent", "--fail", "--proto", "=https", "--max-time", "5",
                "--max-filesize", "4096", "--noproxy", "", "--config", "-",
                "--write-out", "%{http_code}", url,
            ], input=(config + "\n").encode(), timeout=6, creationflags=FLAGS,
                stderr=subprocess.DEVNULL)
            if len(output) > 4099 or not output.endswith(b"200") or b"%" in output:
                continue
            ip = _parse_probe_response(kind, output[:-3].decode("utf-8", errors="replace"))
            if ip:
                return ip
        except (OSError, ValueError, UnicodeDecodeError, subprocess.SubprocessError):
            continue
    raise RuntimeError("PROXY_EXIT_UNAVAILABLE") from None


def city_fields(record):
    code = record["country"]["iso_code"]
    if not re.fullmatch("[A-Z]{2}", code):
        raise ValueError
    data = {"countryCode": code}
    location = record.get("location", {})
    if "time_zone" in location:
        zone = location["time_zone"]
        if not isinstance(zone, str) or not zone:
            raise ValueError
        data["timezone"] = zone
    if {"latitude", "longitude", "accuracy_radius"} & location.keys():
        lat, lon, radius = (location[k] for k in ("latitude", "longitude", "accuracy_radius"))
        if (not all(type(n) in (int, float) and math.isfinite(n) for n in (lat, lon, radius))
                or abs(lat) > 90 or abs(lon) > 180 or not 0 <= radius <= 40075):
            raise ValueError
        data["position"] = {"latitude": lat, "longitude": lon, "accuracy": radius * 1000}
    return data


def _extensions(paths):
    from pathlib import Path

    result = []
    for value in paths:
        path = Path(value)
        if (not path.is_absolute() or "," in value or not (path / "manifest.json").is_file()):
            raise ValueError("INVALID_EXTENSION_PATH")
        canonical = str(path.resolve())
        if "," in canonical or canonical in result:
            raise ValueError("INVALID_EXTENSION_PATH")
        result.append(canonical)
    return ["--load-extension=" + ",".join(result)] if result else []


def _validate_tabs(urls):
    from urllib.parse import urlsplit

    if len(urls) > 16:
        raise ValueError("INVALID_STARTUP_URLS")
    for url in urls:
        if url == "about:blank":
            continue
        try:
            parts = urlsplit(url)
            valid = (parts.scheme in {"http", "https"} and parts.hostname and
                     "@" not in parts.netloc and (parts.port is None or parts.port >= 0))
        except ValueError:
            valid = False
        if not valid or any(ord(c) <= 32 or ord(c) == 127 or c == "\\" for c in url):
            raise ValueError("INVALID_STARTUP_URLS")


def _window_args(args):
    seen = set()
    for arg in args:
        name = arg.split("=", 1)[0]
        pair = re.fullmatch(r"--window-(size|position)=(-?[0-9]{1,5}),(-?[0-9]{1,5})", arg)
        if pair:
            valid = all(abs(int(n)) <= 32767 and (pair[1] == "position" or int(n) > 0)
                        for n in (pair[2], pair[3]))
        else:
            valid = arg in {"--start-maximized", "--start-fullscreen", "--mute-audio", "--hide-scrollbars"}
        if not valid or name in seen:
            raise ValueError("UNSUPPORTED_ARGUMENT")
        seen.add(name)
    return args


def _validate_user_agent(value):
    # Only the kernel knows the complete UA for a saved profile.
    if value is None:
        return
    if len(value) > 256 or not re.fullmatch(r"[ -~]+", value):
        raise ValueError("INVALID_USER_AGENT")
    if value.startswith("Mozilla/5.0 ("):
        index = value.find(" App-")
        if index < 0:
            return
        value = value[index + 1:]
    if len(value) > 80 or not re.fullmatch(r"App-[A-Za-z0-9_-]+/[0-9]+(?:\.[0-9]+)*", value):
        raise ValueError("INVALID_USER_AGENT")


def prepare_launch(**options):
    prepared = normalize_options(**options)
    request = prepared["request"]
    runtime = request["runtime"]
    _validate_user_agent(runtime.get("userAgent"))
    headless = runtime.pop("headless", True)
    urls = runtime.pop("startupUrls", [])
    _validate_tabs(urls)
    args = _window_args(runtime.pop("args", [])) + _extensions(runtime.pop("extensionPaths", []))
    key = prepared["sdk"].pop("licenseKey", os.environ.get("ORBI_LICENSE_KEY"))
    route = prepared["sdk"].pop("licenseRoute", None)
    if (prepared["sdk"].keys() - {"browserVersion", "releaseChannel"} or
            runtime.keys() - {"proxy", "geoip", "geolocation", "webrtcIp", "colorScheme",
                              "allow3pCookies", "searchEngine", "userAgent"}):
        raise ValueError("UNSUPPORTED_OPTION")
    geoip = runtime.get("geoip")
    proxy = _proxy_config(runtime) if runtime.get("proxy") or geoip else None
    authorize = license_options(key, route, proxy)
    observation = request["observation"] = {}
    if proxy and (geoip or (request["stableOptions"].get("webrtc") == "custom" and "webrtcIp" in runtime)):
        if geoip:
            from ._progress import stage
            stage("GeoIP: checking proxy exit")
        observation["exitIp"] = _probe(proxy)
        if geoip:
            observation.update(_core.call("runtime.geoip", {
                "root": str(geo_root()), "ip": observation["exitIp"],
            }))
    return {"headless": headless, "request": request, "args": args,
            "startupUrls": urls, "kernel": prepared["sdk"], "authorize": authorize}
