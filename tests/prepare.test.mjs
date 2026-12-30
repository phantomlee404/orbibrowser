import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { cityFields, parseProbeResponse, prepareLaunch, probeAddress } from '../dist/typescript/prepare.js'

const python = (script, data) => JSON.parse(execFileSync(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import json, sys
from orbibrowser._prepare import prepare_launch, city_fields, _probe_address
results = []
for item in json.load(sys.stdin):
    try:
        results.append(${script})
    except (ValueError, KeyError, TypeError):
        results.append(None)
print(json.dumps(results))
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)), input: JSON.stringify(data) }))

test('unsupported options fail before any probe; headless and sdk options stay out of the frame', async () => {
  const proxy = 'http://127.0.0.1:8080'
  const valid = [{}, { seed: 0, headless: false }, { proxy, webrtc: 'disabled' },
    { proxy: 'socks5://host.test', webrtc: 'disabled' },
    { proxy: 'https://proxy.test', webrtc: 'disabled' },
    { args: ['--window-size=1200,730', '--window-position=-20,10', '--mute-audio'] },
    { geoip: false, webrtc: 'default', proxy: { server: 'HTTP://[::1]:8080/' } }]
  const invalid = [{ geoip: true }, { args: ['--no-sandbox'] }, { humanize: true, proxy },
    { args: ['--window-size=0,2'] }, { args: ['--mute-audio', '--mute-audio'] },
    { args: ['--proxy-server=http://example.org'] }, { args: ['--disable-web-security'] },
    ...['socks4://example.org', 'http://127.1', 'http://bad:65536', 'http://[::zz]',
      'http://user:secret@example.org', 'http://example.org/path',
      { server: proxy, password: 'secret' }].map(proxy => ({ proxy, geoip: true }))]
  const results = await Promise.all(valid.map(prepareLaunch))
  for (const value of results) {
    assert.deepEqual(value.request.observation, {})
    assert(!Object.hasOwn(value.request.runtime, 'headless'))
  }
  assert.equal(results[1].headless, false)
  for (const value of invalid) await assert.rejects(prepareLaunch(value), TypeError)
  assert.deepEqual(python('prepare_launch(**item)', [...valid, ...invalid]),
    [...results, ...invalid.map(() => null)])
})

test('application UA syntax is checked before any network observation', async () => {
  const tags = ['App-Demo_2/1.2', `App-${'x'.repeat(74)}/1`]
  const bad = ['App-/1', 'App-x/1..2', 'App-x/1\n', 'App-x/1 Chrome/1', `App-${'x'.repeat(75)}/1`,
    'App-x/２', 'App-x/1\r\nX-Other: bad', `Mozilla/5.0 (${'x'.repeat(256)})`]
  const proxy = 'http://127.0.0.1:1'
  for (const userAgent of bad) await assert.rejects(prepareLaunch({ userAgent, proxy }), /INVALID_USER_AGENT/)
  const results = await Promise.all(tags.map(userAgent => prepareLaunch({ userAgent })))
  assert.deepEqual(python('prepare_launch(**item)', [
    ...tags.map(user_agent => ({ user_agent })), ...bad.map(user_agent => ({ user_agent, proxy }))
  ]), [...results, ...bad.map(() => null)])
})

test('curl and Chromium agree on proxy ports and SOCKS5 DNS', () => {
  const values = ['HTTP://[::1]/', 'https://example.org', 'socks5://example.org/', 'SOCKS5://[::1]:123']
  const expected = ['http://[::1]:80', 'https://example.org:443', 'socks5h://example.org:1080', 'socks5h://[::1]:123']
  assert.deepEqual(values.map(probeAddress), expected)
  assert.deepEqual(python('_probe_address(item)', values), expected)
})

test('Basic proxy credentials require a complete pair on a single HTTP(S) server', async () => {
  const proxy = { server: 'https://proxy.test', username: 'demo', password: 'a:<"\\b' }
  const options = proxy => ({ proxy, webrtc: 'disabled' })
  const valid = [proxy, { ...proxy, server: 'http://127.0.0.1:8080', password: 'x'.repeat(256) }].map(options)
  const invalid = [{ username: 'a:b' }, { password: 'x\n' }, { password: '' }, { username: 'u'.repeat(257) },
    { server: 'socks5://proxy.test' }, { bypass: '*' }, { password: 'café' }]
    .map(fields => options({ ...proxy, ...fields }))
  const prepared = await Promise.all(valid.map(prepareLaunch))
  assert.deepEqual(prepared[0].request.runtime.proxy, proxy)
  assert.deepEqual(prepared[0].request.stableOptions, { webrtc: 'disabled' })
  for (const value of invalid) await assert.rejects(prepareLaunch(value), /INVALID_PROXY/)
  assert.deepEqual(python('prepare_launch(**item)', [...valid, ...invalid]), [...prepared, ...invalid.map(() => null)])
})

test('exit probing skips disabled WebRTC, falls back native for custom without GeoIP, and tries all public endpoints', async () => {
  const server = createServer()
  const targets = []
  server.on('connect', (req, socket) => {
    targets.push(req.url)
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const proxy = `http://127.0.0.1:${server.address().port}`
    for (const options of [{ proxy, geoip: false }, { proxy, geoip: false, webrtc: 'disabled' },
      { proxy, geoip: false, webrtc: 'custom' }]) {
      const prepared = await prepareLaunch(options)
      assert.deepEqual(prepared.request.observation, {})
    }
    assert.deepEqual(targets, [])
    await assert.rejects(prepareLaunch({ proxy, geoip: true, webrtc: 'disabled' }), /PROXY_EXIT_UNAVAILABLE/)
    const endpoints = ['cloudflare.com:443', 'ifconfig.me:443', 'api.ipify.org:443']
    assert.deepEqual(targets, endpoints)
    await assert.rejects(prepareLaunch({ proxy, geoip: false, webrtc: 'custom', webrtcIp: '192.0.2.9' }), /PROXY_EXIT_UNAVAILABLE/)
    assert.deepEqual(targets, [...endpoints, ...endpoints])
  } finally {
    server.close()
  }
})

test('GeoLite country, timezone and radius agree; registered country and partial fixes are rejected', () => {
  const country = { iso_code: 'JP' }
  const location = { latitude: 0, longitude: 1.25, accuracy_radius: 15, time_zone: 'Asia/Tokyo' }
  const valid = [{ country, location }, { country }]
  const invalid = [{ registered_country: country }, { country: { iso_code: 'jp' } },
    { country, location: { latitude: 1 } }, { country, location: { ...location, accuracy_radius: -1 } }]
  const results = valid.map(cityFields)
  assert.deepEqual(results[0], { countryCode: 'JP', timezone: 'Asia/Tokyo',
    position: { latitude: 0, longitude: 1.25, accuracy: 15000 } })
  for (const value of invalid) assert.throws(() => cityFields(value))
  assert.deepEqual(python('city_fields(item)', [...valid, ...invalid]),
    [...results, ...invalid.map(() => null)])
})

test('exit endpoint response formats agree across adapters', () => {
  const cases = [
    ['ipip', '当前 IP：8.8.8.8 来自于：示例'],
    ['plain', ' 2606:4700:4700::1111\n'],
    ['trace', 'fl=1\nh=cloudflare.com\nip=8.8.8.8\nts=1\n'],
    ['plain', 'not-an-ip'],
  ]
  const results = cases.map(([kind, body]) => parseProbeResponse(kind, body) ?? null)
  assert.deepEqual(results, ['8.8.8.8', '2606:4700:4700::1111', '8.8.8.8', null])
  const py = JSON.parse(execFileSync(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import json, sys
from orbibrowser._prepare import _parse_probe_response
print(json.dumps([_parse_probe_response(kind, body) for kind, body in json.load(sys.stdin)]))
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)), input: JSON.stringify(cases) }))
  assert.deepEqual(py, results)
})
