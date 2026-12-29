import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { geoRoot } from '../dist/typescript/city.js'

// Database age, retry and decoding checks live in core/src/resources/geo.rs.
test('Node and Python use the same GeoIP root without a language decoder', t => {
  const original = process.env.ORBI_CACHE_ROOT
  t.after(() => {
    if (original === undefined) delete process.env.ORBI_CACHE_ROOT
    else process.env.ORBI_CACHE_ROOT = original
  })
  process.env.ORBI_CACHE_ROOT = path.join(os.tmpdir(), 'synthetic-city-cache')
  const py = execFileSync(process.env.PYTHON ?? 'python3', ['-B', '-c',
    'from orbibrowser._city import geo_root; print(geo_root())'],
    {cwd: fileURLToPath(new URL('../python/', import.meta.url)), encoding: 'utf8'})
  assert.equal(geoRoot(), py.trim())
  process.env.ORBI_CACHE_ROOT = 'relative'
  assert.throws(geoRoot, /INVALID_CACHE_DIRECTORY/)
})
