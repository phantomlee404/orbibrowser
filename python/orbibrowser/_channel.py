"""One local handshake, independent of the automation driver's CDP pipe."""

import asyncio
from contextlib import asynccontextmanager, contextmanager
from decimal import Decimal
import json
import os
import re
import secrets
import struct
from threading import Event, Thread


def _encode(value):
    # Chromium's JSON writer uses decimal notation down to 1e-6 and does
    # not pad exponents. Handle small coordinates without rounding them.
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k) + ":" + _encode(value[k]) for k in sorted(value)) + "}"
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        if abs(value) >= 1e-6:
            return format(Decimal(repr(value)), "f")
        return repr(value).replace("e-0", "e-")
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).replace("<", "\\u003C")


def launch_handle(prepared):
    return "--orbi-launch-handle=sdk-auth" if prepared["authorize"] else "--orbi-launch-handle=sdk"


async def _exchange(reader, writer, secret, request, published, authorize):
    hello = await reader.readexactly(36)
    pid = int.from_bytes(hello[32:], "little")
    if not pid or not secrets.compare_digest(hello[:32], secret.encode()):
        raise ValueError
    if authorize:
        challenge = (await reader.readexactly(64)).decode("ascii")
        size = (await reader.readexactly(1))[0]
        if not 0 < size <= 64:
            raise ValueError
        build = (await reader.readexactly(size)).decode("ascii")
        try:
            grant = await asyncio.to_thread(authorize, challenge, build, request)
        except ValueError as exc:
            return str(exc)
        request = dict(request, grant=grant)
    request_id = secrets.token_hex(16)
    mode = "persistent" if "profileId" in request else "ephemeral"
    body = _encode(dict(request, version=2, op="launch", mode=mode,
                        requestId=request_id, browserPid=pid)).encode()
    if len(body) > 65536:
        raise ValueError
    writer.write(struct.pack("<I", len(body)) + body)
    await writer.drain()
    size = int.from_bytes(await reader.readexactly(4), "little")
    if not 0 < size <= 65536:
        raise ValueError
    reply = json.loads(await reader.readexactly(size))
    if reply.get("version") != 2 or reply.get("browserPid") != pid:
        raise ValueError
    if reply.get("status") == "error" and re.fullmatch("[A-Z_]{1,64}", reply.get("code", "")):
        return reply["code"]
    if reply.get("status") != "published" or reply.get("requestId") != request_id:
        raise ValueError
    if published:
        published(pid)
    return None


@asynccontextmanager
async def channel(request, published=None, authorize=None):
    loop = asyncio.get_running_loop()
    name, secret = secrets.token_hex(16), secrets.token_hex(16)
    win = os.name == "nt"
    path = ("\\\\.\\pipe\\" if win else "/tmp/") + "orbi-" + name
    outcome = loop.create_future()
    peer = None

    async def accept(reader, writer):
        nonlocal peer
        if peer is not None:
            writer.close()
            return
        peer = writer
        error = "LAUNCH_CHANNEL_FAILED"
        try:
            error = await asyncio.wait_for(_exchange(reader, writer, secret, request, published, authorize), 10)
        except (OSError, ValueError, TypeError, asyncio.IncompleteReadError, asyncio.TimeoutError):
            pass
        finally:
            writer.close()
            if not outcome.done():
                outcome.set_result(error)

    if win:
        servers = await loop.start_serving_pipe(
            lambda: asyncio.StreamReaderProtocol(asyncio.StreamReader(), accept), path
        )
    else:
        servers = [await asyncio.start_unix_server(accept, path)]
    try:
        if not win:
            os.chmod(path, 0o600)
        try:
            env = dict(os.environ, IS_ORBIBROWSER_PARENT_PROCESS_TO_START="true",
                       ORBI_SDK_CHANNEL=name + secret + str(os.getpid()))
            env.pop("ORBI_LICENSE_KEY", None)
            yield env
        except Exception as exc:
            if outcome.done() and outcome.result():
                raise RuntimeError(outcome.result()) from exc
            raise
        # The browser process can start before it connects to the listener.
        try:
            error = await asyncio.wait_for(outcome, 10)
        except asyncio.TimeoutError:
            raise RuntimeError("LAUNCH_CHANNEL_FAILED") from None
        if error:
            raise RuntimeError(error)
    finally:
        for server in servers:
            server.close()
        if peer is not None:
            peer.close()
        if not win:
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass


@contextmanager
def sync_channel(request, published=None, authorize=None):
    # Serve the handshake independently of the caller's event loop.
    ready = Event()
    errors = []
    state = {}

    async def serve():
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        async with channel(request, published, authorize) as env:
            state.update(env=env, stop=lambda: loop.call_soon_threadsafe(stop.set))
            ready.set()
            await stop.wait()

    def run():
        try:
            asyncio.run(serve())
        except Exception as exc:
            errors.append(exc)
        finally:
            ready.set()

    worker = Thread(target=run, daemon=True)
    worker.start()
    ready.wait()
    if errors:
        raise errors[0]
    try:
        yield state["env"]
    except BaseException as exc:
        state["stop"]()
        worker.join()
        if errors and str(errors[0]) != "LAUNCH_CHANNEL_FAILED":
            raise errors[0] from exc
        raise
    else:
        state["stop"]()
        worker.join()
        if errors:
            raise errors[0]
