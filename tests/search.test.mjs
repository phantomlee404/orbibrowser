import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withContext } from './context.mjs'

const readEngines = async () => {
  const { sendWithPromise } = await import('chrome://resources/js/cr.js')
  return Object.values(await sendWithPromise('getSearchEnginesList')).flat()
}

test('search fallback switches across adapters and gives way to a saved choice',
  { skip: !process.env.ORBI_EXECUTABLE_PATH }, async t => {
    const old = process.env.ORBI_PROFILE_ROOT
    const root = process.env.ORBI_PROFILE_ROOT = await mkdtemp(path.join(os.tmpdir(), 'orbi-search-'))
    t.after(async () => {
      if (old === undefined) delete process.env.ORBI_PROFILE_ROOT
      else process.env.ORBI_PROFILE_ROOT = old
      await rm(root, { recursive: true, force: true, maxRetries: 6 })
    })
    const check = (expected, select) =>
      withContext({ profile: 'search', searchEngine: 'duckduckgo' }, async context => {
        const page = await context.newPage()
        await page.goto('chrome://settings/searchEngines')
        const engines = await page.evaluate(readEngines)
        assert(engines.find(engine => engine.default).keyword.includes(expected))
        if (select) {
          const choice = engines.find(engine => engine.isPrepopulated && engine.keyword.includes(select))
          // This is the settings page's own user action (SEARCH_ENGINE_SETTINGS).
          await page.evaluate(id => chrome.send('setDefaultSearchEngine', [id, 2, null]), choice.id)
          assert((await page.evaluate(readEngines)).find(engine => engine.default).keyword.includes(select))
        }
      })
    await check('duckduckgo.')
    await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser import launch
from playwright.sync_api import sync_playwright
with launch(profile="search", search_engine="bing") as instance, sync_playwright() as pw:
    page = pw.chromium.connect_over_cdp(instance.ws_endpoint).contexts[0].new_page()
    page.goto("chrome://settings/searchEngines")
    engines = page.evaluate("""${readEngines}""")
    assert "bing." in next(item["keyword"] for item in engines if item["default"])
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
    await check('duckduckgo.', 'bing.')
    await check('bing.')
  })
