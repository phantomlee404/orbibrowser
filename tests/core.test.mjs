import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { coreCall, coreLaunch } from '../dist/typescript/core.js'

const binary = process.env.ORBI_CORE_PATH
const fixture = binary && path.join(path.dirname(binary), 'examples',
  process.platform === 'win32' ? 'lifecycle_fixture.exe' : 'lifecycle_fixture')
const skip = !fixture || !existsSync(fixture)

test('invalid Core override cannot fall through to legacy launch', async () => {
  const { launch } = await import('orbibrowser')
  try {
    process.env.ORBI_CORE_PATH = 'relative'
    await assert.rejects(launch(), /INVALID_CORE_PATH/)
  } finally {
    if (binary === undefined) delete process.env.ORBI_CORE_PATH
    else process.env.ORBI_CORE_PATH = binary
  }
})

test('Node and Python share Core and isolate concurrent owners', { skip }, async () => {
  const status = () => coreCall('core.status', {})
  const start = (mode = '') => coreLaunch(fixture, {
    headless: true, args: [], startupUrls: [],
    request: { stableOptions: {}, observation: {}, runtime: { fixture: mode } }
  })
  const [node, py] = await Promise.all([
    status(),
    promisify(execFile)(process.env.PYTHON ?? 'python3', [
      '-B', '-c', 'from orbibrowser import _core; print(_core.call("core.status", {})["pid"])'
    ], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
  ])
  assert.equal(node.protocol, 1)
  assert.equal(node.pid, Number(py.stdout))
  const browsers = await Promise.all(Array.from({ length: 8 }, () => start()))
  try {
    assert.equal(new Set(browsers.map(b => b.pid)).size, browsers.length)
    assert.equal(new Set(browsers.map(b => b.port)).size, browsers.length)
    await assert.rejects(start('reject'), /FIXTURE_REJECTED/)
    assert.equal((await status()).pid, node.pid)
  } finally {
    await Promise.all(browsers.flatMap(b => [b.close(), b.close()]))
  }
})
