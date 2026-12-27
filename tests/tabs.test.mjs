import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withContext } from './context.mjs'
import { prepareLaunch } from '../dist/typescript/prepare.js'

test('validate the complete startup tab list before launch', async () => {
  for (const url of ['file:///a', 'javascript:alert(1)', 'http://@example.org', 'https://a\\b', 'http://x:65536']) {
    await assert.rejects(prepareLaunch({ startupUrls: ['about:blank', url] }), /INVALID_STARTUP_URLS/)
  }
  await assert.rejects(prepareLaunch({ startupUrls: Array(17).fill('about:blank') }), /INVALID_STARTUP_URLS/)
})

test('SDK startup pages are reachable without exposing the URLs in argv',
  { skip: !process.env.ORBI_EXECUTABLE_PATH }, async t => {
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html')
      res.end(`<title>${req.url}</title>`)
    })
    server.listen(9090, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const startupUrls = ['one', 'two'].map(name => `http://127.0.0.1:9090/${name}`)
    await withContext({ startupUrls, args: ['--window-size=1111,777'] }, async context => {
      const pages = context.pages()
      await Promise.all(pages.map(p => p.waitForURL(/:9090\/(one|two)$/)))
      assert.deepEqual(pages.map(p => p.url()).sort(), startupUrls)
      const version = await context.newPage()
      await version.goto('chrome://version/')
      const args = await version.locator('#command_line').innerText({ timeout: 5000 })
      assert(!args.includes('127.0.0.1:9090'))
      // The kernel requests an OS-assigned port after the launch handshake.
      assert.deepEqual(args.match(/--remote-debugging-port=\d+/g), ['--remote-debugging-port=0'])
      assert(args.includes('--window-size=1111,777'))
    })
    await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import sys
from orbibrowser import launch
from playwright.sync_api import sync_playwright
urls = sys.argv[1:]
with launch(startup_urls=urls) as c, sync_playwright() as pw:
    b = pw.chromium.connect_over_cdp(c.ws_endpoint)
    for p in b.contexts[0].pages:
        p.wait_for_url(lambda url: url in urls)
    assert sorted(p.url for p in b.contexts[0].pages) == urls
    b.close()
`, ...startupUrls], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
  })
