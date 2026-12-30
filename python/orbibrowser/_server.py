"""Explicit server clients never start a local Core."""
import os
import re
import socket
import ssl
from urllib.parse import urlsplit


def address(url):
    if not isinstance(url, str) or not re.fullmatch(r"(tcp|tls)://[A-Za-z0-9.-]+:[1-9][0-9]{0,4}", url):
        raise ValueError("INVALID_CORE_URL")
    addr = urlsplit(url)
    if not addr.port or addr.scheme == "tcp" and addr.hostname != "127.0.0.1":
        raise ValueError("TLS_REQUIRED")
    return addr


def open_server(url):
    addr = address(url)
    sock = socket.create_connection((addr.hostname, addr.port), timeout=8)
    try:
        if addr.scheme == "tls":
            ctx = ssl.create_default_context()
            if os.environ.get("ORBI_SERVER_CA"):
                ctx.load_verify_locations(os.environ["ORBI_SERVER_CA"])
            sock = ctx.wrap_socket(sock, server_hostname=addr.hostname)
        sock.sendall(b"ORBI")
        return sock
    except BaseException:
        sock.close()
        raise


def endpoint(url, result):
    addr = address(url)
    query = urlsplit(result["wsEndpoint"]).query
    if not re.fullmatch(r"port=[1-9][0-9]{0,4}&id=[a-f0-9]{32}", query):
        raise RuntimeError("INVALID_ROUTE")
    suffix = ("s" if addr.scheme == "tls" else "") + "://" + addr.netloc + "/?" + query
    return dict(result, wsEndpoint="ws" + suffix, cdpUrl="http" + suffix.split("/?", 1)[0] + urlsplit(result["cdpUrl"]).path)
