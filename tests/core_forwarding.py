"""Check local and Server forwarding together, using a dev browser or a CDP fixture."""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

from core_lifecycle import CHILD, ROOT, EXE, IPC_FILE, TEMP_ROOT, gone, wait_for
from orbibrowser import launch

CLIENT = r"""
import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {launch} from 'orbibrowser'

// Do not log an exception, a capability URL or a protocol payload.
const started = Date.now()
let stage
function step(name) {
  stage = name
  console.log('STEP', name, Date.now() - started)
}
async function check(instance, port, field) {
  step(port + ':route')
  const url = new URL(instance[field])
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, port)
  step(port + ':connect')
  const browser = await chromium.connectOverCDP(instance[field], {timeout:15000})
  try {
    step(port + ':identity')
    if (process.env.ORBI_FORWARD_FIXTURE === '1') {
      assert.equal(browser.version(), '159.0.0.' + instance.pid)
    } else {
      const session = await browser.newBrowserCDPSession()
      const {processInfo} = await session.send('SystemInfo.getProcessInfo')
      assert.equal(processInfo.find(p => p.type === 'browser').id, instance.pid)
      await session.detach()
      step(port + ':page')
      const page = await browser.contexts()[0].newPage()
      step(port + ':content')
      await page.setContent('<title>local fixture '+port+'</title>', {timeout:15000})
      assert.equal(await page.title(), 'local fixture '+port)
    }
    step(port + ':disconnect')
  } finally { await browser.close() }
}

try {
  step('local-launch')
  const local = await launch()
  try {
    step('remote-launch')
    const remote = await launch({profile:'server-work',coreUrl:'tcp://127.0.0.1:9223'})
    try {
      assert.notEqual(local.pid, remote.pid)
      await check(local, '9222', 'wsEndpoint')
      await check(remote, '9223', 'cdpUrl')
      step('remote-close')
    } finally { await remote.close() }
    step('local-close')
  } finally { await local.close() }
  step('done')
} catch (error) {
  const text = String(error.message)
  const code = ['ECONNREFUSED','ECONNRESET','EACCES','EPERM','ENOENT','EPIPE','ETIMEDOUT',
    'INVALID_FRAME','INVALID_ROUTE','CORE_DISCONNECTED','CORE_UNAVAILABLE','CDP_TIMEOUT',
    'GENERATION_FAILED','INVALID_PROFILE_DIRECTORY','BROWSER_DISCONNECTED','LAUNCH_CHANNEL_FAILED',
    'FONT_CATALOG_UNAVAILABLE','SERVER_AUTH_FAILED','ERR_ASSERTION']
    .find(c => error.code === c || text === c)
  const reason = code ?? (/timeout/i.test(text) ? 'TIMEOUT' : /protocol error/i.test(text) ?
    'PROTOCOL' : /closed/i.test(text) ? 'CLOSED' : 'UNCLASSIFIED')
  const state = text.includes('<ws connected>') ? 'WS_OPEN' :
    text.includes('<ws connecting>') ? 'WS_CONNECTING' :
    text.includes('<ws preparing>') ? 'DISCOVERY' : 'UNKNOWN'
  console.log('FAIL',stage,reason,state,Date.now() - started)
  process.exitCode = 1
}
"""


def client(env):
    try:
        result = subprocess.run(["node", "--input-type=module", "-e", CLIENT], cwd=ROOT,
                                env=env, capture_output=True, timeout=120)
    except subprocess.TimeoutExpired as error:
        result = error
    # Capture only the fixed stage and error labels, never Node's raw stderr.
    lines = (result.stdout or b"").decode("utf8", "replace").splitlines()
    labels = [s for s in lines if re.fullmatch(
        r"(?:STEP|FAIL) [a-z0-9:-]+(?: [A-Z_]+ [A-Z_]+)? [0-9]+", s)]
    for label in labels:
        print(label, flush=True)
    rc = result.returncode if isinstance(result, subprocess.CompletedProcess) else "timeout"
    if rc != 0 or not labels or not labels[-1].startswith("STEP done "):
        stage = labels[-1] if labels else "no stage"
        raise AssertionError(f"Playwright forwarding failed ({rc}): {stage}")


def shutdown(env):
    home = Path(env["ORBI_CORE_HOME"])
    if not (home / IPC_FILE).exists():
        return None

    def cli(command):
        reply = subprocess.run([EXE, command], env=env, capture_output=True, timeout=6)
        if reply.returncode:
            raise AssertionError("Core " + command + " failed")
        return json.loads(reply.stdout)

    pid = cli("status").get("pid")
    if pid is not None:
        wait_for(lambda: cli("list") == [])
        if cli("shutdown") is not True:
            raise AssertionError("Core rejected shutdown")
    return pid


def check(tmp, fixture):
    for name in ("ORBI_LICENSE_KEY", "ORBI_LICENSE_ORIGIN", "ORBI_TEST_RANDOM_PORT", "ORBI_SERVER_CA"):
        os.environ.pop(name, None)
    if fixture:
        from core_resources import catalog, font
        pack = tmp / "fonts" / ("mac" if sys.platform == "darwin" else "windows")
        pack.mkdir(mode=0o700, parents=True)
        (pack / "catalog").write_bytes(catalog)
        (pack / "Demo.ttf").write_bytes(font)
        os.environ.update(ORBI_EXECUTABLE_PATH=str(CHILD), ORBI_FONT_ROOT=str(pack.parent))
    browser = Path(os.environ["ORBI_EXECUTABLE_PATH"])
    assert browser.is_absolute() and browser.is_file()
    os.environ.update(ORBI_CORE_HOME=str(tmp/"managed"), ORBI_PROFILE_ROOT=str(tmp/"profiles"),
                      ORBI_CORE_PATH=str(EXE), ORBI_SERVER_TOKEN=secrets.token_hex(24),
                      ORBI_PREFETCH_FONTS="0", ORBI_FONT_BASE_URL="http://127.0.0.1:1")
    server = dict(os.environ, ORBI_CORE_HOME=str(tmp/"server"))
    process = subprocess.Popen([EXE, "serve", "--listen", "127.0.0.1:9223"], env=server)
    try:
        wait_for(lambda: (tmp/"server"/IPC_FILE).exists() or process.poll() is not None)
        if process.poll() is not None:
            raise AssertionError("Server failed to bind 9223")
        with launch(core_url="tcp://127.0.0.1:9223") as instance:
            client(dict(os.environ, ORBI_FORWARD_FIXTURE=str(int(fixture))))
        wait_for(lambda: gone(instance.pid))
    finally:
        # The managed process holds its cwd open on Windows. Even on failure,
        # stop both isolated runtimes and wait for exit before removing it.
        errors = []
        for env in (os.environ, server):
            try:
                pid = shutdown(env)
                if env is server:
                    if process.wait(15) != 0:
                        raise AssertionError("Server exit failed")
                elif pid:
                    wait_for(lambda: gone(pid))
            except Exception as exc:
                errors.append(type(exc).__name__)
        if process.poll() is None:
            process.terminate()
            process.wait(15)
        if errors:
            print("Core cleanup errors:", errors, flush=True)
            if sys.exc_info()[0] is None:
                raise AssertionError("Core shutdown failed")


def main(fixture):
    tmp = Path(tempfile.mkdtemp(dir=TEMP_ROOT))
    try:
        check(tmp, fixture)
    finally:
        # Python 3.10's TemporaryDirectory can recurse indefinitely on a
        # Windows sharing violation. Bound retries and preserve the first error.
        failed = sys.exc_info()[0] is not None
        for retry in range(51):
            try:
                shutil.rmtree(tmp)
                break
            except OSError as error:
                if retry == 50 or getattr(error, "winerror", None) not in (5, 32, 145):
                    print("Temporary directory cleanup failed:", type(error).__name__, flush=True)
                    if not failed:
                        raise
                    break
                time.sleep(.1)
    print("PASS: simultaneous Managed 9222 + Server 9223, Playwright WS/HTTP, cleanup;",
          "fixture" if fixture else "real browser")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--fixture", action="store_true", help="test protocol only, without a real page")
    main(parser.parse_args().fixture)
