import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { normalizeOptions } from '../dist/typescript/options.js'

// Run the same public examples and error cases through both adapters.
const cases = [
  ...['google', 'bing', 'duckduckgo', 'baidu', 'yahoo'].map(searchEngine =>
    [{ searchEngine }, { request: { stableOptions: {}, runtime: { searchEngine } }, sdk: {} }]),
  [{}, { request: { stableOptions: {}, runtime: {} }, sdk: {} }],
  [{ webrtc: 'custom', webrtcIp: '192.0.2.9', geoip: false, timezone: 'Europe/Berlin',
    geolocation: { latitude: 52.5, longitude: 13.4, accuracy: 0 } },
  { request: { stableOptions: { webrtc: 'custom', timezone: 'Europe/Berlin' },
    runtime: { webrtcIp: '192.0.2.9', geoip: false,
      geolocation: { latitude: 52.5, longitude: 13.4, accuracy: 0 } } }, sdk: {} }],
  [{ webrtc: 'custom', geolocation: { latitude: 0, longitude: 0 }, webrtcIp: '2001:db8::1' },
  { request: { stableOptions: { webrtc: 'custom' }, runtime: {
    geolocation: { latitude: 0, longitude: 0 }, webrtcIp: '2001:db8::1' } }, sdk: {} }],
  [{ webrtc: 'default', geolocation: { latitude: -90, longitude: 180, accuracy: 40075000 } },
  { request: { stableOptions: { webrtc: 'default' },
    runtime: { geolocation: { latitude: -90, longitude: 180, accuracy: 40075000 } } }, sdk: {} }],
  [{ webrtc: 'disabled', geoip: true },
  { request: { stableOptions: { webrtc: 'disabled' }, runtime: { geoip: true } }, sdk: {} }],
  [{ mediaDevices: {} }, { request: { stableOptions: {}, runtime: {} }, sdk: {} }],
  [{ platform: 'android', seed: 12345, maxTouchPoints: 5, taskbarHeight: 0,
    mediaDevices: { videoInput: 0, audioOutput: 2 }, headless: false, extensionPaths: [] },
  { request: { seed: '00000000000000000000000000003039',
    stableOptions: { platform: 'android', maxTouchPoints: 5, taskbarHeight: 0,
      mediaDevices: { videoInput: 0, audioOutput: 2 } },
    runtime: { headless: false, extensionPaths: [] } }, sdk: {} }],
  [{ mediaDevices: { videoInput: 64, audioInput: 0, audioOutput: 0 } },
  { request: { stableOptions: { mediaDevices: { videoInput: 64, audioInput: 0, audioOutput: 0 } },
    runtime: {} }, sdk: {} }],
  [{ seed: 12345, platform: 'android', maxTouchPoints: 5, taskbarHeight: 0,
    headless: false, extensionPaths: [], licenseKey: 'example', humanize: false },
  { request: { seed: '00000000000000000000000000003039',
    stableOptions: { platform: 'android', maxTouchPoints: 5, taskbarHeight: 0 },
    runtime: { headless: false, extensionPaths: [] } }, sdk: { licenseKey: 'example', humanize: false } }],
  [{ seed: 'ABCDEF0123456789ABCDEF0123456789', platform: 'macos', allow3pCookies: false,
    proxy: { server: 'http://localhost:1234', password: 'example' } },
  { request: { seed: 'abcdef0123456789abcdef0123456789', stableOptions: { platform: 'macos' },
    runtime: { allow3pCookies: false, proxy: { server: 'http://localhost:1234', password: 'example' } } }, sdk: {} }],
  [{ platform: 'windows', locale: 'en-US,el-GR', args: ['--window-size=800,600'] },
  { request: { stableOptions: { platform: 'windows', locale: 'en-US,el-GR' },
    runtime: { args: ['--window-size=800,600'] } }, sdk: {} }]
]
const invalid = [
  { searchEngine: 'https://example.org/?q=%s' }, { searchEngine: 'Google' }, { searchEngine: true },
  { storageQuota: 0 }, { storageQuota: 10240 },
  { webrtc: false }, { webrtc: 'Custom' }, { webrtc: { mode: 'custom' } },
  { webrtcIp: '192.0.2.9', webrtc: 'default' }, { webrtc: 'disabled', webrtcIp: '192.0.2.9' },
  { webrtcIp: '192.0.2.9' },
  ...[null, [], {}, { longitude: 1 }, { latitude: 0 }, { latitude: 0, longitude: true },
    { latitude: '1', longitude: 1 }, { latitude: -90.01, longitude: 1 },
    { latitude: 0, longitude: 180.01 }, { latitude: 1, longitude: 2, accuracy: -1 },
    { latitude: 1, longitude: 2, accuracy: 40075001 }, { latitude: 1, longitude: 2, accuracy: null },
    { latitude: 1, longitude: 2, permission: 'allow' }].map(geolocation => ({ geolocation })),
  ...[null, [], 'default', { audioInput: true }, { audioOutput: '1' }, { videoInput: 1.5 },
    { audioInput: -1 }, { audioOutput: 65 }, { label: 'mic' }, { deviceId: '' },
    { videoInput: 0, microphone: 1 }].map(mediaDevices => ({ mediaDevices })),
  { platform: 'linux' }, { platform: 'ios' }, { platform: '' }, { platform: null },
  { seed: -1 }, { seed: true }, { seed: 2 ** 53 }, { seed: 'not-a-seed' },
  { hardwareConcurrency: 0 }, { deviceMemory: false }, { screenHeight: 1.5 },
  { proxy: { password: 'example' } }, { sync: true }, { args: ['--'] },
  { args: ['--fingerprint-platform=linux'] }, { args: ['--User-data-dir=/tmp'] },
  { args: ['--remote-debugging-port=9222'] }, { args: ['--type=renderer'] }
]

test('explicit values are preserved; no defaults, license or proxy in stable identity', () => {
  for (const [options, expected] of cases) assert.deepEqual(normalizeOptions(options), expected)
  for (const options of invalid) assert.throws(() => normalizeOptions(options), TypeError)
})

test('coordinates must be finite in both adapters before JSON encoding', () => {
  for (const latitude of [NaN, Infinity, -Infinity]) {
    assert.throws(() => normalizeOptions({ geolocation: { latitude, longitude: 1 } }), TypeError)
  }
  execFileSync(process.env.PYTHON ?? 'python3', ['-B', '-c', `
from orbibrowser._options import normalize_options
for latitude in (float("nan"), float("inf"), float("-inf")):
    try:
        normalize_options(geolocation={"latitude": latitude, "longitude": 1})
    except ValueError:
        continue
    raise AssertionError("accepted non-finite latitude")
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
})

test('media counts use each adapter’s own spelling and preserve explicit zero', () => {
  assert.throws(() => normalizeOptions({ mediaDevices: { audio_input: 0 } }), TypeError)
  const result = execFileSync(process.env.PYTHON ?? 'python3', ['-B', '-c', `
import json
from orbibrowser._options import normalize_options
try:
    normalize_options(media_devices={"audioInput": 0})
except ValueError:
    print(json.dumps(normalize_options(media_devices={"audio_input": 0})))
else:
    raise AssertionError("unexpected camelCase input")
`], { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })
  assert.deepEqual(JSON.parse(result), normalizeOptions({ mediaDevices: { audioInput: 0 } }))
})

test('Python and JS agree on wire values and rejected options', () => {
  const inputs = [...cases.map(([options]) => options), ...invalid]
  const python = `
import json, sys
from orbibrowser._options import normalize_options
results = []
for options in json.load(sys.stdin):
    try:
        results.append(normalize_options(**options))
    except ValueError:
        results.append(None)
print(json.dumps(results))
`
  const snake = key => key.replace(/[A-Z]|3p/g, s => `_${s.toLowerCase()}`)
  const output = execFileSync(process.env.PYTHON ?? 'python3', ['-B', '-c', python], {
    cwd: fileURLToPath(new URL('../python/', import.meta.url)),
    input: JSON.stringify(inputs.map(options => Object.fromEntries(
      Object.entries(options).map(([k, v]) => [snake(k),
        k === 'mediaDevices' && v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).map(([name, count]) => [snake(name), count]))
          : v])
    )))
  })
  assert.deepEqual(JSON.parse(output), [...cases.map(([, expected]) => expected), ...invalid.map(() => null)])
})
