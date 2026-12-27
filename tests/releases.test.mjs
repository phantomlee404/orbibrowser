import assert from 'node:assert/strict'
import test from 'node:test'
import { host, hostTag } from '../dist/typescript/host.js'
import { selectRelease } from '../dist/typescript/releases.js'

const base = 'https://download.orbibrowser.com/kernels'
const labels = {
  'darwin-arm64': 'mac-arm64', 'darwin-x64': 'mac-x64', 'win32-x64': 'win-x64',
  'linux-x64': 'linux-x64', 'linux-arm64': 'linux-arm64'
}

function release(version, native = host, channel = 'stable') {
  return {
    host: native, channel, version, url: `${base}/${version}/OrbiBrowser-${labels[native]}.zip`,
    bytes: 42, sha256: 'a'.repeat(64), executable: 'bin/browser', executableSha256: 'b'.repeat(64)
  }
}

function withCDN(t, reply) {
  const override = process.env.ORBI_RELEASE_MANIFEST
  delete process.env.ORBI_RELEASE_MANIFEST
  t.after(() => { if (override !== undefined) process.env.ORBI_RELEASE_MANIFEST = override })
  return t.mock.method(globalThis, 'fetch', reply)
}

test('native hosts use platform and process architecture together', () => {
  for (const key of Object.keys(labels)) assert.equal(hostTag(...key.split('-')), key)
  for (const key of ['win32-arm64', 'linux-ia32', 'freebsd-x64']) assert.equal(hostTag(...key.split('-')), null)
})

test('CDN resolution uses numeric order and isolates exact pins, channels and hosts', { skip: !host }, async t => {
  const releases = [
    release('99.0.1.1.1'), release('159.0.1.9.1'), release('159.0.1.10.2'),
    ...Object.keys(labels).map(native => release('158.0.1.1.1', native)),
    release('159.0.1.10.10'), release('160.0.1.1.1'), release('159.0.1.10.9'),
    release('162.0.1.1.1', host, 'preview'), release('170.0.1.1.1', Object.keys(labels).find(tag => tag !== host))
  ]
  const fetch = withCDN(t, () => Response.json({ version: 1, releases }))
  assert.equal((await selectRelease()).version, '160.0.1.1.1')
  assert.equal((await selectRelease({ browserVersion: '159' })).version, '159.0.1.10.10')
  assert.equal((await selectRelease({ browserVersion: '159.0.1.10.2' })).version, '159.0.1.10.2')
  assert.equal((await selectRelease({ releaseChannel: 'preview' })).version, '162.0.1.1.1')
  await assert.rejects(selectRelease({ browserVersion: '170' }), /KERNEL_NOT_PUBLISHED/)
  await assert.rejects(selectRelease({ browserVersion: '159.0.1.10.8' }), /KERNEL_NOT_PUBLISHED/)
  await assert.rejects(selectRelease({ browserVersion: '159.0' }), /INVALID_KERNEL_VERSION/)
  assert.equal(fetch.mock.callCount(), 6)
  for (const { arguments: [url, options] } of fetch.mock.calls) {
    assert.equal(url, base + '/releases-v1.json')
    assert.equal(options.redirect, 'manual')
    assert.ok(options.signal instanceof AbortSignal)
  }
})

test('redirects, invalid online manifests and noncanonical bundle URLs fail closed', { skip: !host }, async t => {
  const item = release('159.0.1.1.1')
  const reply = (...releases) => Response.json({ version: 1, releases })
  const responses = [
    new Response(null, { status: 302 }), new Response('{'), new Response(' '.repeat((2 << 20) + 1)),
    reply(item, item), reply({ ...item, executable: '../browser' }), reply({ ...item, bytes: 0 }),
    reply({ ...item, sha256: 'invalid' })
  ]
  const count = responses.length
  withCDN(t, () => responses.shift())
  for (let i = 0; i < count; i++) await assert.rejects(selectRelease(), /INVALID_RELEASE_MANIFEST/)
  for (const url of ['https://example.invalid/kernel.zip', item.url + '?extra', item.url.replace('159.', '160.')]) {
    responses.push(reply({ ...item, url }))
    await assert.rejects(selectRelease(), /INVALID_KERNEL_URL/)
  }
  responses.push(reply())
  await assert.rejects(selectRelease(), /KERNEL_NOT_PUBLISHED/)
})
