import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withContext } from './context.mjs'
import { prepareLaunch } from '../dist/typescript/prepare.js'

const username = 'fixture'
const password = 'a: <"\\#'
const expected = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
const python = (source, port) => promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import sys
proxy = dict(server="http://127.0.0.1:" + sys.argv[1], username="fixture", password='a: <"\\\\#')
${source}
`, String(port)], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return { server: `http://127.0.0.1:${server.address().port}`, username, password }
}

test('both SDKs use proxy credentials for exit and grant CONNECT without disclosing the license', async t => {
  const old = { ...process.env }
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-auth-'))
  process.env.ORBI_PROFILE_ROOT = root
  process.env.ORBI_LICENSE_KEY = 'orbi_' + randomBytes(32).toString('hex')
  process.env.ORBI_LICENSE_ORIGIN = 'https://license.example'
  t.after(async () => {
    for (const k of ['ORBI_PROFILE_ROOT', 'ORBI_LICENSE_KEY', 'ORBI_LICENSE_ORIGIN']) {
      if (old[k] === undefined) delete process.env[k]
      else process.env[k] = old[k]
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const requests = []
  const server = createServer()
  server.on('connect', (req, socket) => {
    requests.push([req.url, req.headers['proxy-authorization'] === expected,
      !req.headers.authorization && !JSON.stringify(req.headers).includes(process.env.ORBI_LICENSE_KEY)])
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
  })
  const proxy = await listen(t, server)
  await assert.rejects(prepareLaunch({ proxy, webrtc: 'custom', webrtcIp: '192.0.2.9' }), /PROXY_EXIT_UNAVAILABLE/)
  const p = await prepareLaunch({ proxy, webrtc: 'disabled', licenseRoute: 'proxy' })
  await assert.rejects(p.authorize('a'.repeat(64), '152.0.7977.82.1', p.request), /LICENSE_UNAVAILABLE/)
  await python(`
from orbibrowser._prepare import prepare_launch
try:
    prepare_launch(proxy=proxy, webrtc="custom", webrtc_ip="192.0.2.9")
except RuntimeError as error:
    assert str(error) == "PROXY_EXIT_UNAVAILABLE"
else:
    raise AssertionError("unexpected probe success")
p = prepare_launch(proxy=proxy, webrtc="disabled")
try:
    p["authorize"]("a"*64, "152.0.7977.82.1", p["request"])
except ValueError as error:
    assert str(error) == "LICENSE_UNAVAILABLE"
else:
    raise AssertionError("unexpected grant")
`, server.address().port)
  const endpoints = ['cloudflare.com:443', 'ifconfig.me:443', 'api.ipify.org:443']
  const pair = [...endpoints.map(host => [host, true, true]), ['license.example:443', true, true]]
  assert.deepEqual(requests, [...pair, ...pair])
})

test('Chromium answers a proxy Basic challenge without sending origin credentials',
  { skip: !process.env.ORBI_EXECUTABLE_PATH }, async t => {
    const attempts = []
    const server = createServer((req, res) => {
      const token = req.headers['proxy-authorization']
      if (req.url === 'http://orbi-proxy.test/start') attempts.push([!!token, token === expected, !!req.headers.authorization])
      if (token !== expected) return res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="fixture"' }).end()
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>proxy accepted</title>')
    })
    server.on('connect', (_, socket) => socket.destroy())
    const proxy = await listen(t, server)
    await withContext({ proxy, webrtc: 'disabled' }, async context => {
      const page = await context.newPage()
      await page.goto('http://orbi-proxy.test/start', { timeout: 10000 })
      assert.equal(await page.title(), 'proxy accepted')
    })
    await python(`
from orbibrowser import launch
from playwright.sync_api import sync_playwright
with launch(proxy=proxy, webrtc="disabled") as instance, sync_playwright() as pw:
    page = pw.chromium.connect_over_cdp(instance.ws_endpoint).contexts[0].new_page()
    page.goto("http://orbi-proxy.test/start", timeout=10000)
    assert page.title() == "proxy accepted"
`, server.address().port)
    const pair = [[false, false, false], [true, true, false]]
    assert.deepEqual(attempts, [...pair, ...pair])
  })
