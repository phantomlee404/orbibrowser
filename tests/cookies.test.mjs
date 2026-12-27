import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launch } from 'orbibrowser'
import { withContext } from './context.mjs'

const site = 'https://first.test/'
const child = 'https://other.test/'
const html = `<iframe src="${child}"></iframe>`

async function check(page, allowed, seedCookies) {
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html', body: route.request().url() === site ? html : '<title>child</title>'
  }))
  await page.goto(child)
  if (seedCookies) await page.evaluate(() => {
    document.cookie = 'shared=yes; Secure; SameSite=None; Max-Age=3600'
    document.cookie = 'local=yes; Secure; SameSite=Strict; Max-Age=3600'
  })
  assert.deepEqual(await page.evaluate(() => document.cookie.split('; ').sort()), ['local=yes', 'shared=yes'])
  await page.goto(site)
  assert.equal(await page.frame({ url: child }).evaluate(() => document.cookie), allowed ? 'shared=yes' : '')
}

test('cookie policy is per launch, preserves first-party data and respects SameSite',
  { skip: !process.env.ORBI_EXECUTABLE_PATH }, async t => {
    const old = process.env.ORBI_PROFILE_ROOT
    const root = process.env.ORBI_PROFILE_ROOT = await mkdtemp(path.join(os.tmpdir(), 'orbi-cookies-'))
    t.after(async () => {
      if (old === undefined) delete process.env.ORBI_PROFILE_ROOT
      else process.env.ORBI_PROFILE_ROOT = old
      await rm(root, { recursive: true, force: true, maxRetries: 6 })
    })
    await assert.rejects(launch({ allow3pCookies: 'false' }), TypeError)
    await withContext({ allow3pCookies: false }, async ctx => check(await ctx.newPage(), false, true))
    await withContext({ profile: 'cookies', allow3pCookies: true }, async ctx => check(await ctx.newPage(), true, true))
    await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser import launch
from playwright.sync_api import sync_playwright
with launch(profile="cookies", allow_3p_cookies=False) as instance, sync_playwright() as pw:
    page = pw.chromium.connect_over_cdp(instance.ws_endpoint).contexts[0].new_page()
    page.route("**/*", lambda r: r.fulfill(content_type="text/html",
        body='${html}' if r.request.url == '${site}' else '<title>child</title>'))
    page.goto('${site}')
    assert page.frame(url='${child}').evaluate("document.cookie") == ""
    page.goto('${child}')
    assert "shared=yes" in page.evaluate("document.cookie")
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
    await withContext({ profile: 'cookies' }, async ctx => check(await ctx.newPage(), true, false))
  })
