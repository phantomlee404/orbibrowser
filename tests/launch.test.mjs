import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launch } from 'orbibrowser'
import { withContext } from './context.mjs'

const skip = !process.env.ORBI_EXECUTABLE_PATH
const options = { seed: 0, platform: 'windows', locale: 'ja-JP', timezone: 'Asia/Tokyo' }

test('concurrent CDP starts isolate options, ports, rejection and shutdown', { skip }, async () => {
  const { chromium } = await import('playwright-core')
  const results = await Promise.allSettled([
    launch(options),
    launch({ seed: 1, locale: 'fr-FR', timezone: 'Europe/Paris' }),
    launch({ timezone: 'Invalid/Zone' })
  ])
  const [first, second] = results.map(result => result.value)
  try {
    for (const result of results.slice(0, 2)) if (result.status === 'rejected') throw result.reason
    assert.match(results[2].reason.message, /GENERATION_FAILED/)
    assert.notEqual(first.pid, second.pid)
    assert.notEqual(first.port, second.port)
    const ws = new URL(first.wsEndpoint)
    const http = new URL(first.cdpUrl)
    assert.equal(ws.hostname, '127.0.0.1')
    assert.equal(ws.host, http.host)
    assert.equal(ws.host, new URL(second.wsEndpoint).host)
    assert.equal(ws.searchParams.get('port'), String(first.port))
    assert.match(ws.searchParams.get('id'), /^[a-f0-9]{32}$/)
    assert.equal(http.pathname, '/cdp/' + first.port + '/' + ws.searchParams.get('id'))
    const read = () => [navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone]
    const one = await chromium.connectOverCDP(first.cdpUrl)
    const two = await chromium.connectOverCDP(second.wsEndpoint)
    const page = await two.newPage()
    assert.deepEqual(await (await one.contexts()[0].newPage()).evaluate(read), ['ja-JP', 'Asia/Tokyo'])
    await one.close()
    await Promise.all([first.close(), first.close()])
    assert.deepEqual(await page.evaluate(read), ['fr-FR', 'Europe/Paris'])
    await two.close()
    const reattached = await chromium.connectOverCDP(second.wsEndpoint)
    assert.deepEqual(await reattached.contexts()[0].pages()[0].evaluate(read), ['fr-FR', 'Europe/Paris'])
    await reattached.close()
  } finally {
    await Promise.all(results.map(result => result.value?.close()))
  }
})

test('concurrent Python launches preserve private configurations across threads and async tasks', { skip }, async () => {
  await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from orbibrowser import launch
from playwright.async_api import async_playwright
from playwright.sync_api import sync_playwright

cases = [("ja-JP", "Asia/Tokyo"), ("fr-FR", "Europe/Paris")]
read = "[navigator.language,Intl.DateTimeFormat().resolvedOptions().timeZone]"
def start(case):
    return launch(seed=0, locale=case[0], timezone=case[1])
with ExitStack() as stack, ThreadPoolExecutor(max_workers=3) as pool:
    futures = [pool.submit(start, case) for case in cases]
    rejected = pool.submit(launch, timezone="Invalid/Zone")
    sessions = [stack.enter_context(f.result()) for f in futures]
    assert str(rejected.exception()) == "GENERATION_FAILED"
    assert sessions[0].port != sessions[1].port and sessions[0].pid != sessions[1].pid
    with sync_playwright() as pw:
        for session, case in zip(sessions, cases):
            browser = pw.chromium.connect_over_cdp(session.ws_endpoint)
            assert browser.contexts[0].new_page().evaluate(read) == list(case)
            browser.close()
            session.close()

async def check(pw, case):
    session = await asyncio.to_thread(start, case)
    try:
        browser = await pw.chromium.connect_over_cdp(session.ws_endpoint)
        page = await browser.contexts[0].new_page()
        assert await page.evaluate(read) == list(case)
    finally:
        await asyncio.to_thread(session.close)
async def main():
    async with async_playwright() as pw:
        await asyncio.gather(*(check(pw, case) for case in cases))
asyncio.run(main())
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
})

test('CDP navigation and console events remain isolated across browsers', { skip }, async () => {
  await withContext(options, async context => {
    const page = await context.newPage()
    await page.setContent('<title>OrbiBrowser</title>', { timeout: 5000 })
    const table = page.waitForEvent('console', { predicate: event => event.type() === 'table', timeout: 5000 })
    await page.evaluate(() => console.table([{ browser: document.title }]))
    assert.deepEqual(await (await table).args()[0].jsonValue(), [{ browser: 'OrbiBrowser' }])
    assert.deepEqual(await page.evaluate(() => [navigator.language,
      Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.hardwareConcurrency]),
    ['ja-JP', 'Asia/Tokyo', 20])
    await withContext({ seed: 0, platform: 'android' }, async second => {
      const mobile = await second.newPage()
      assert.match(await mobile.evaluate(() => navigator.userAgent), /Android/)
    })
    assert.equal(await page.title(), 'OrbiBrowser')
  })
})

test('the default CDP context preserves mobile metrics', { skip }, async () => {
  await withContext({ seed: 0, platform: 'android' }, async (context, browser) => {
    for (const page of [context.pages()[0], await context.newPage()]) {
      await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1">', { timeout: 5000 })
      assert.deepEqual(await page.evaluate(() => [screen.width, screen.height, innerWidth, devicePixelRatio]),
        [393, 851, 393, 2.75])
    }
    const custom = await browser.newPage({ viewport: { width: 360, height: 640 } })
    assert.deepEqual(custom.viewportSize(), { width: 360, height: 640 })
  })
})

test('native rejection is surfaced by both SDKs without falling back to a default browser', { skip }, async () => {
  await assert.rejects(launch({ timezone: 'Invalid/Zone' }), /GENERATION_FAILED/)
  await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser import launch
try:
    launch(timezone="Invalid/Zone")
except RuntimeError as error:
    assert str(error) == "GENERATION_FAILED"
else:
    raise AssertionError("started an invalid request")
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
})

test('Python can launch, inspect and close concurrent instances without a framework', { skip }, async () => {
  await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import json, sys
from urllib.request import urlopen
from orbibrowser import launch
with launch(geolocation={"latitude": 0, "longitude": 0}) as first:
    with launch() as other:
        assert first.pid != other.pid and first.port != other.port
        with urlopen(other.cdp_url + "/json/version", timeout=5) as response:
            assert json.load(response)["webSocketDebuggerUrl"] == other.ws_endpoint
    with urlopen(first.cdp_url + "/json/list", timeout=5) as response:
        assert any(t["type"] == "page" for t in json.load(response))
    assert "playwright" not in sys.modules
first.close()
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
})
