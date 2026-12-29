import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { connect, launch } from 'orbibrowser'
import { withContext } from './context.mjs'
import { profilePath } from '../dist/typescript/profile.js'

const python = source => promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', source],
  { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })

test('profile names cannot select arbitrary paths', async () => {
  await assert.rejects(launch({ detached: true }), /INVALID_LIFECYCLE/)
  for (const name of ['', '.', '..', '../work', 'work\\x', 'work ', '\0', 'a'.repeat(129), null]) {
    await assert.rejects(profilePath(name), /INVALID_PROFILE_NAME/)
  }
})

test('detached sessions survive host termination, reject stale metadata and reconnect across SDKs',
  { skip: !process.env.ORBI_EXECUTABLE_PATH, timeout: 120000 }, async t => {
    const previous = process.env.ORBI_PROFILE_ROOT
    const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-detached-'))
    process.env.ORBI_PROFILE_ROOT = root
    const { chromium } = await import('playwright-core')
    const sessions = new Set()
    t.after(async () => {
      for (const ws of sessions) {
        try {
          const browser = await chromium.connectOverCDP(ws, { timeout: 2000 })
          await (await browser.newBrowserCDPSession()).send('Browser.close')
        } catch {}
      }
      if (previous === undefined) delete process.env.ORBI_PROFILE_ROOT
      else process.env.ORBI_PROFILE_ROOT = previous
      await rm(root, { recursive: true, force: true, maxRetries: 10 })
    })
    const py = await python(`
import os
from orbibrowser import launch
from playwright.sync_api import sync_playwright
instance = launch(profile="python", detached=True)
print(instance.ws_endpoint, flush=True)
with sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(instance.ws_endpoint)
    browser.contexts[0].pages[0].evaluate("window.orbiTest = 123")
    browser.close()
os._exit(0)
`)
    sessions.add(py.stdout.trim())
    const instance = await connect('python')
    assert.equal(instance.wsEndpoint, py.stdout.trim())
    const client = await chromium.connectOverCDP(instance.wsEndpoint)
    try { assert.equal(await client.contexts()[0].pages()[0].evaluate(() => window.orbiTest), 123) }
    finally { await client.close() }
    await assert.rejects(launch({ profile: 'python' }), /PROFILE_BUSY/)
    const file = path.join(await profilePath('python'), '.orbi-session')
    const metadata = JSON.parse(await readFile(file))
    await writeFile(file, JSON.stringify({ ...metadata, cdpUrl: 'http://127.0.0.1:1' }))
    await assert.rejects(connect('python'), /CDP_ENDPOINT_MISMATCH/)
    await python(`
from orbibrowser import connect
try:
    connect("python")
except RuntimeError as error:
    assert str(error) == "CDP_ENDPOINT_MISMATCH", error
else:
    raise AssertionError("accepted inconsistent session")
`)
    await writeFile(file, JSON.stringify({ ...metadata, pid: process.pid }))
    await assert.rejects(connect('python'), /PROCESS_MISMATCH/)
    await instance.close()
    sessions.delete(instance.wsEndpoint)
    await assert.rejects(connect('python'))

    const js = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { launch } from 'orbibrowser'
      const instance = await launch({ profile: 'node', detached: true })
      console.log(instance.wsEndpoint)
    `], { cwd: fileURLToPath(new URL('../', import.meta.url)), timeout: 45000 })
    sessions.add(js.stdout.trim())
    const result = await python(`
from orbibrowser import connect
with connect("node") as instance:
    print(instance.ws_endpoint)
instance.close()
`)
    assert.equal(result.stdout.trim(), js.stdout.trim())
    sessions.delete(js.stdout.trim())

    // Exit before returning from the SDK's first readiness check. Only the
    // browser can have published a session; no host-side cleanup runs.
    const interrupted = await python(`
import os
from orbibrowser import _core, launch
call = _core._Link.call
def after_publication(link, method, *args, **kwargs):
    result = call(link, method, *args, **kwargs)
    if method == "browser.launch":
        print(result["pid"], result["wsEndpoint"], flush=True)
        os._exit(0)
    return result
_core._Link.call = after_publication
launch(profile="interrupted", detached=True)
`)
    const [pid, endpoint] = interrupted.stdout.trim().split(' ')
    sessions.add(endpoint)
    const recovered = await connect('interrupted')
    assert.equal(recovered.pid, Number(pid))
    assert.equal(recovered.wsEndpoint, endpoint)
    await recovered.close()
    sessions.delete(endpoint)
  })

test('CDP clients share a locked durable profile across SDKs',
  { skip: !process.env.ORBI_EXECUTABLE_PATH, timeout: 180000 }, async t => {
    const previous = process.env.ORBI_PROFILE_ROOT
    const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-profiles-'))
    t.after(async () => {
      if (previous === undefined) delete process.env.ORBI_PROFILE_ROOT
      else process.env.ORBI_PROFILE_ROOT = previous
      await rm(root, { recursive: true, force: true, maxRetries: 8 })
    })
    process.env.ORBI_PROFILE_ROOT = root
    const profile = 'café'
    const url = 'https://example.org/'
    await withContext({ profile, seed: 0, platform: 'android', timezone: 'Asia/Tokyo' }, async first => {
      await first.addCookies([{ name: 'test', value: 'saved', url, expires: Date.now() / 1000 + 3600 }])
      assert.equal(await first.pages()[0].evaluate(() => screen.width), 393)
      await assert.rejects(launch({ profile }), /PROFILE_BUSY/)
      await python(`
from orbibrowser import launch
try:
    launch(profile="cafe\\u0301")
except RuntimeError as error:
    assert str(error) == "PROFILE_BUSY", error
else:
    raise AssertionError("unexpected second writer")
`)
    })
    await python(`
from orbibrowser import launch
from playwright.sync_api import sync_playwright
with launch(profile="cafe\\u0301") as instance, sync_playwright() as pw:
    ctx = pw.chromium.connect_over_cdp(instance.ws_endpoint, no_defaults=True).contexts[0]
    assert ctx.cookies("https://example.org/")[0]["value"] == "saved"
    assert ctx.pages[0].evaluate("screen.width") == 393
    assert ctx.pages[0].evaluate("Intl.DateTimeFormat().resolvedOptions().timeZone") == "Asia/Tokyo"
`)
    await assert.rejects(launch({ profile, seed: 0 }), /PROFILE_INPUT_MISMATCH/)
    await withContext({ profile }, async ctx => {
      assert.equal((await ctx.cookies()).find(c => c.name === 'test')?.value, 'saved')
      await withContext({ profile: 'other' }, async other => assert.deepEqual(await other.cookies(url), []))
    })
  })
