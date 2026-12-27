import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { cityReader } from '../dist/typescript/city.js'

test('GeoLite build time overrides fresh mtime; both SDKs retire expired data even when offline',
  { skip: !process.env.ORBI_TEST_CITY_CACHE }, async t => {
    const { Reader } = await import('mmdb-lib')
    const original = process.env.ORBI_TEST_CITY_CACHE
    const epoch = +new Reader((await readFile(original)).subarray(64)).metadata.buildEpoch
    const expiry = epoch + 30 * 86400000
    const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-expiry-'))
    const dir = path.join(root, 'geoip')
    await mkdir(dir)
    const file = path.join(dir, 'GeoLite2-City.cache')
    const server = createServer()
    let connects = 0
    server.on('connect', (req, socket) => {
      connects++
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const old = { ...process.env }
    const clock = Date.now
    t.after(async () => {
      Date.now = clock
      server.close()
      for (const name of ['ORBI_CACHE_ROOT', 'https_proxy', 'no_proxy', 'NO_PROXY']) {
        if (old[name] === undefined) delete process.env[name]
        else process.env[name] = old[name]
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    })
    process.env.ORBI_CACHE_ROOT = root
    process.env.https_proxy = `http://127.0.0.1:${server.address().port}`
    process.env.NO_PROXY = process.env.no_proxy = ''
    async function reset() {
      await copyFile(original, file)
      await utimes(file, (expiry - 1000) / 1000, (expiry - 1000) / 1000)
    }
    await reset()
    Date.now = () => expiry - 1000
    assert.equal(+(await cityReader()).metadata.buildEpoch, epoch)
    Date.now = () => expiry
    await assert.rejects(cityReader(), /GEOIP_UNAVAILABLE/)
    assert.deepEqual(await readdir(dir), [])
    Date.now = clock
    await reset()
    await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser import _city
from unittest.mock import patch
with patch.object(_city.time, "time", return_value=${expiry / 1000 - 1}):
    _city.city_reader().close()
with patch.object(_city.time, "time", return_value=${expiry / 1000}):
    try:
        _city.city_reader()
    except RuntimeError as exc:
        assert str(exc) == "GEOIP_UNAVAILABLE"
    else:
        raise AssertionError()
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
    assert.deepEqual(await readdir(dir), [])
    assert.equal(connects, 2)
  })
