import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withContext } from './context.mjs'
import { prepareLaunch } from '../dist/typescript/prepare.js'

test('unpacked MV3 content scripts run in persistent and CDP default contexts',
  { skip: !process.env.ORBI_EXECUTABLE_PATH }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-extension-'))
    const old = process.env.ORBI_PROFILE_ROOT
    process.env.ORBI_PROFILE_ROOT = path.join(root, 'profiles')
    t.after(async () => {
      if (old === undefined) delete process.env.ORBI_PROFILE_ROOT
      else process.env.ORBI_PROFILE_ROOT = old
      await rm(root, { recursive: true, force: true, maxRetries: 8 })
    })
    const options = { extensionPaths: [root] }
    await assert.rejects(prepareLaunch(options), /INVALID_EXTENSION_PATH/)
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'OrbiBrowser local smoke', version: '1',
      content_scripts: [{ matches: ['https://example.org/*'], js: ['inject.js'], run_at: 'document_end' }]
    }))
    await writeFile(path.join(root, 'inject.js'), "document.documentElement.id = 'orbi-mv3'")
    await assert.rejects(prepareLaunch({ extensionPaths: [root, root] }), /INVALID_EXTENSION_PATH/)
    const check = async page => {
      await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>local</title>' }))
      await page.goto('https://example.org/')
      await page.waitForSelector('#orbi-mv3', { timeout: 5000, state: 'attached' })
    }
    await withContext({ profile: 'work', ...options }, async ctx => check(await ctx.newPage()))
    await withContext(options, async ctx => check(await ctx.newPage()))
    await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import sys
from orbibrowser import launch
from playwright.sync_api import sync_playwright
with launch(profile="python", extension_paths=[sys.argv[1]]) as instance, sync_playwright() as pw:
    page = pw.chromium.connect_over_cdp(instance.ws_endpoint).contexts[0].new_page()
    page.route("**/*", lambda r: r.fulfill(content_type="text/html", body="<title>local</title>"))
    page.goto("https://example.org/")
    page.wait_for_selector("#orbi-mv3", state="attached", timeout=5000)
`, root], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
  })
