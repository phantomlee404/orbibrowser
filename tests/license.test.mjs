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
import { hostTag } from '../dist/typescript/host.js'
import { prepareLaunch } from '../dist/typescript/prepare.js'

test('JS and Python agree on native launch hosts, including Linux aarch64', async () => {
  const cases = [
    ['darwin', 'arm64', 'arm64', 'darwin-arm64'],
    ['darwin', 'x64', 'x86_64', 'darwin-x64'],
    ['linux', 'x64', 'x86_64', 'linux-x64'],
    ['linux', 'arm64', 'aarch64', 'linux-arm64'],
    ['linux', 'arm64', 'arm64', 'linux-arm64'],
    ['win32', 'x64', 'AMD64', 'win32-x64'],
    ['win32', 'arm64', 'ARM64', null],
    ['linux', 'ia32', 'i686', null],
    ['freebsd', 'x64', 'x86_64', null]
  ]
  const { stdout } = await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import json, sys
from orbibrowser._host import host_tag
print(json.dumps([host_tag(os, machine) for os, _, machine, _ in json.loads(sys.argv[1])]))
`, JSON.stringify(cases)], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
  const expected = cases.map(([, , , host]) => host)
  assert.deepEqual(JSON.parse(stdout), expected)
  assert.deepEqual(cases.map(([os, arch]) => hostTag(os, arch)), expected)
})

test('both SDKs use one installation and disclose only grant scope to the licensing service', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-license-'))
  const key = 'orbi_' + randomBytes(32).toString('hex')
  const seen = []
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    assert.equal(req.url, '/v2/launch')
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push(JSON.parse(body))
    res.writeHead(403).end(JSON.stringify({ error: seen.at(-1).challenge.startsWith('b') ? 'ACCOUNT_SUSPENDED' : 'CONCURRENCY_LIMIT' }))
  })
  const old = { ...process.env }
  t.after(async () => {
    for (const k of ['ORBI_PROFILE_ROOT', 'ORBI_LICENSE_ORIGIN']) {
      if (old[k] === undefined) delete process.env[k]
      else process.env[k] = old[k]
    }
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  process.env.ORBI_PROFILE_ROOT = root
  delete process.env.ORBI_LICENSE_ORIGIN
  assert.ok((await prepareLaunch({ licenseKey: key })).authorize)
  await promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser._prepare import prepare_launch
assert prepare_launch()['authorize']
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)), env: { ...process.env, ORBI_LICENSE_KEY: key } })
  process.env.ORBI_LICENSE_ORIGIN = ''
  await assert.rejects(prepareLaunch({ licenseKey: key }), /INVALID_LICENSE_ORIGIN/)
  process.env.ORBI_LICENSE_ORIGIN = 'http://example.org'
  await assert.rejects(prepareLaunch({ licenseKey: key }), /INVALID_LICENSE_ORIGIN/)
  process.env.ORBI_LICENSE_ORIGIN = `http://127.0.0.1:${server.address().port}`
  await assert.rejects(prepareLaunch({ licenseKey: key, licenseRoute: 'proxy' }), /INVALID_LICENSE_ROUTE/)
  const python = promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser._prepare import prepare_launch
p = prepare_launch(seed=123)
for char, build, code in [("a", "152.0.7977.82.1", "CONCURRENCY_LIMIT"),
                          ("b", "159.0.8154.112.1", "ACCOUNT_SUSPENDED"),
                          ("c", "159.0.8154.112", "INVALID_GRANT")]:
    try:
        p["authorize"](char*64, build, p["request"])
    except ValueError as exc:
        assert str(exc) == code
    else:
        raise AssertionError()
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)), env: { ...process.env, ORBI_LICENSE_KEY: key } })
  const prepared = await prepareLaunch({ seed: 123, licenseKey: key, licenseRoute: 'direct' })
  assert(!JSON.stringify(prepared).includes(key))
  await Promise.all([python,
    assert.rejects(prepared.authorize('c'.repeat(64), '159.0.8154.112', prepared.request), /INVALID_GRANT/),
    assert.rejects(prepared.authorize('b'.repeat(64), '159.0.8154.112.1', prepared.request), /ACCOUNT_SUSPENDED/),
    assert.rejects(prepared.authorize('a'.repeat(64), '152.0.7977.82.1', prepared.request), /CONCURRENCY_LIMIT/)])
  assert.equal(seen.length, 4)
  seen.sort((a, b) => a.challenge.localeCompare(b.challenge))
  assert.match(seen[0].device, /^[a-f0-9]{32}$/)
  assert.deepEqual(seen[0], { challenge: 'a'.repeat(64), build: '152.0.7977.82.1',
    host: `${process.platform}-${process.arch}`, device: seen[0].device, profileId: '-', detached: false })
  assert.deepEqual(seen[1], seen[0])
  assert.deepEqual(seen[2], { ...seen[0], challenge: 'b'.repeat(64), build: '159.0.8154.112.1' })
  assert.deepEqual(seen[3], seen[2])
})
