import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withContext } from './context.mjs'

test('CDP default contexts inherit launch colors across temporary and named profiles',
  { skip: !process.env.ORBI_EXECUTABLE_PATH }, async t => {
    const old = process.env.ORBI_PROFILE_ROOT
    const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-color-'))
    process.env.ORBI_PROFILE_ROOT = root
    t.after(async () => {
      if (old === undefined) delete process.env.ORBI_PROFILE_ROOT
      else process.env.ORBI_PROFILE_ROOT = old
      await rm(root, { recursive: true, force: true, maxRetries: 6 })
    })
    const dark = () => matchMedia('(prefers-color-scheme: dark)').matches
    await withContext({ colorScheme: 'dark', platform: 'android', seed: 0 }, async (ctx, browser) => {
      const page = await ctx.newPage()
      assert(await page.evaluate(dark))
      assert.equal(await page.evaluate(() => screen.width), 393)
      const context = await browser.newContext({ colorScheme: 'light' })
      assert.equal(await (await context.newPage()).evaluate(dark), false)
    })
    await withContext({ profile: 'color', colorScheme: 'dark' }, async ctx => {
      assert(await (await ctx.newPage()).evaluate(dark))
    })
    await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser import launch
from playwright.sync_api import sync_playwright
dark = "matchMedia('(prefers-color-scheme: dark)').matches"
with launch(profile="color", color_scheme="no-preference") as instance, sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(instance.ws_endpoint, no_defaults=True)
    assert not browser.contexts[0].new_page().evaluate(dark)
with launch(color_scheme="dark") as instance, sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(instance.ws_endpoint, no_defaults=True)
    assert browser.contexts[0].new_page().evaluate(dark)
    assert not browser.new_page(color_scheme="light").evaluate(dark)
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
  })
