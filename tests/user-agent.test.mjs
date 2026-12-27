import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launch } from 'orbibrowser'
import { withContext } from './context.mjs'

test('application identity reaches the first request, page and worker without replacing the target',
  { skip: !process.env.ORBI_EXECUTABLE_PATH }, async t => {
    const headers = new Map()
    const server = createServer((req, res) => {
      headers.set(req.url, req.headers)
      if (req.url === '/worker.js') {
        res.setHeader('Content-Type', 'text/javascript')
        return res.end('postMessage(navigator.userAgent)')
      }
      res.setHeader('Content-Type', 'text/html')
      res.end(`<script>
        window.first = navigator.userAgent
        window.workerUA = new Promise(resolve => new Worker('/worker.js').onmessage = e => resolve(e.data))
      </script>`)
    })
    server.listen(8080, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const url = 'http://127.0.0.1:8080/'
    const full = await withContext({ platform: 'android', userAgent: 'App-Example/1.0' }, async context => {
      const page = await context.newPage()
      await page.goto(url)
      const full = await page.evaluate(() => window.first)
      assert.match(full, /Android .* Mobile Safari\/537\.36 App-Example\/1\.0$/)
      assert.equal(await page.evaluate(() => window.workerUA), full)
      assert.equal(headers.get('/')['user-agent'], full)
      assert.equal(headers.get('/worker.js')['user-agent'], full)
      assert.equal(headers.get('/')['sec-ch-ua-mobile'], '?1')
      assert.equal(headers.get('/')['sec-ch-ua-platform'], '"Android"')
      return full
    })
    await assert.rejects(launch({ platform: 'windows', userAgent: full }), /INVALID_USER_AGENT/)
    headers.clear()
    await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import sys
from orbibrowser import launch
from playwright.sync_api import sync_playwright
with launch(platform="android", user_agent=sys.argv[1]) as instance, sync_playwright() as pw:
    page = pw.chromium.connect_over_cdp(instance.ws_endpoint).contexts[0].new_page()
    page.goto(sys.argv[2])
    assert page.evaluate("window.first") == page.evaluate("window.workerUA") == sys.argv[1]
`, full, url], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
    assert.equal(headers.get('/')['user-agent'], full)
    assert.equal(headers.get('/worker.js')['user-agent'], full)
  })
