import { stage } from './progress.js'
import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { isIP } from 'node:net'
import type { Observation, PreparedLaunch } from './internal.js'
import type { RuntimeOptions } from './types.js'
import { coreCall } from './core.js'
import { geoRoot, curl, type CityRecord } from './city.js'
import { normalizeOptions } from './options.js'
import { licenseOptions } from './license.js'

// This also restricts what can enter the curl configuration on stdin.
function fixedProxy(server: unknown): server is string {
  if (typeof server !== 'string' || !server || server.length > 512) return false
  const match = /^(?:https?|socks5):\/\/(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?\/?$/i.exec(server)
  if (!match || match[0] !== server) return false
  const [, host, port = '80'] = match
  if (+port < 1 || +port > 65535) return false
  if (host.startsWith('[')) return isIP(host.slice(1, -1)) === 6
  if (/^[0-9.]+$/.test(host)) return isIP(host) === 4
  const name = host.replace(/\.$/, '')
  return name.length <= 253 && name.split('.').every(label =>
    label.length > 0 && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'))
}

export function probeAddress(proxy: string) {
  const [protocol, authority] = proxy.replace(/\/$/, '').split('://')
  const scheme = protocol.toLowerCase()
  const defaults: Record<string, number> = { http: 80, https: 443, socks5: 1080 }
  const port = /:\d+$/.test(authority) ? '' : `:${defaults[scheme]}`
  return `${scheme === 'socks5' ? 'socks5h' : scheme}://${authority}${port}`
}

function validCredential(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^\x20-\x7e]/.test(value)
}

function proxyConfig(runtime: RuntimeOptions) {
  const proxy = typeof runtime.proxy === 'object' ? { ...runtime.proxy } : runtime.proxy
  const server = typeof proxy === 'string' ? proxy : proxy?.server
  if (!proxy || !fixedProxy(server)) throw TypeError('expected a fixed HTTP, HTTPS or SOCKS5 proxy')
  const config = `proxy = "${probeAddress(server)}"`
  if (typeof proxy === 'string' || Object.keys(proxy).length === 1) {
    runtime.proxy = server
    return config
  }
  const { username, password } = proxy
  if (Object.keys(proxy).length !== 3 || !Object.hasOwn(proxy, 'username') || !Object.hasOwn(proxy, 'password') ||
      /^socks5:/i.test(server) || !validCredential(username) || !validCredential(password) || username.includes(':')) {
    throw TypeError('INVALID_PROXY')
  }
  runtime.proxy = { server, username, password }
  // Printable ASCII requires only quote/backslash escaping in curl config.
  return `${config}\nproxy-basic\nproxy-user = ${JSON.stringify(`${username}:${password}`)}`
}

const probeEndpoints = [
  { url: 'https://cloudflare.com/cdn-cgi/trace', kind: 'trace' },
  { url: 'https://ifconfig.me/ip', kind: 'plain' },
  { url: 'https://api.ipify.org/', kind: 'plain' },
] as const

export function parseProbeResponse(kind: string, body: string) {
  let value = body.trim()
  if (kind === 'trace') {
    const match = /^ip=(.+)$/m.exec(value)
    if (!match) return undefined
    value = match[1].trim()
  } else if (kind === 'ipip') {
    const match = /\b(?:\d{1,3}\.){3}\d{1,3}\b/.exec(value)
    if (!match) return undefined
    value = match[0]
  }
  return isIP(value) && !value.includes('%') ? value : undefined
}

function probeOnce(config: string, endpoint: typeof probeEndpoints[number]) {
  return new Promise<string>((resolve, reject) => {
    const fail = () => reject(Error('PROXY_EXIT_UNAVAILABLE'))
    const child = execFile(curl, ['-q', '--silent', '--fail', '--proto', '=https',
      '--max-time', '5', '--max-filesize', '4096', '--noproxy', '', '--config', '-',
      '--write-out', '%{http_code}', endpoint.url],
    { timeout: 6000, windowsHide: true, maxBuffer: 4099 }, (error, output) => {
      const ip = parseProbeResponse(endpoint.kind, output?.slice(0, -3) ?? '')
      if (error || !output.endsWith('200') || !ip) return fail()
      resolve(ip)
    })
    child.stdin?.on('error', fail).end(config + '\n')
  })
}

async function probe(config: string) {
  for (const endpoint of probeEndpoints) {
    try {
      return await probeOnce(config, endpoint)
    } catch {
      // Try the next public exit service through the same proxy.
    }
  }
  throw Error('PROXY_EXIT_UNAVAILABLE')
}

export function cityFields(record: CityRecord | null) {
  const countryCode = record?.country?.iso_code
  if (!record || typeof countryCode !== 'string' || !/^[A-Z]{2}$/.test(countryCode)) throw Error()
  const data: Observation = { countryCode }
  const { time_zone, latitude, longitude, accuracy_radius } = record.location ?? {}
  if (time_zone !== undefined) {
    if (typeof time_zone !== 'string' || !time_zone) throw Error()
    data.timezone = time_zone
  }
  if ([latitude, longitude, accuracy_radius].some(n => n !== undefined)) {
    if (latitude === undefined || longitude === undefined || accuracy_radius === undefined ||
        ![latitude, longitude, accuracy_radius].every(Number.isFinite) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180 ||
        accuracy_radius < 0 || accuracy_radius > 40075) throw Error()
    data.position = { latitude, longitude, accuracy: accuracy_radius * 1000 }
  }
  return data
}

async function extensionArgs(paths: readonly string[] = []) {
  const result: string[] = []
  for (const value of paths) {
    if (!path.isAbsolute(value) || value.includes(',') ||
        !(await stat(path.join(value, 'manifest.json')).catch(() => null))?.isFile()) {
      throw TypeError('INVALID_EXTENSION_PATH')
    }
    const canonical = await realpath(value)
    if (canonical.includes(',') || result.includes(canonical)) throw TypeError('INVALID_EXTENSION_PATH')
    result.push(canonical)
  }
  return result.length ? ['--load-extension=' + result.join(',')] : []
}

function validateTabs(urls: readonly string[]) {
  if (urls.length > 16) throw TypeError('INVALID_STARTUP_URLS')
  for (const url of urls) {
    if (url === 'about:blank') continue
    const authority = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1]
    if (!authority || authority.includes('@') || /[\x00-\x20\x7f\\]/.test(url) ||
        !URL.canParse(url)) throw TypeError('INVALID_STARTUP_URLS')
  }
}

// Keep CDP, security, proxy, storage and identity switches under kernel control.
function windowArgs(args: readonly string[] = []) {
  const seen = new Set<string>()
  for (const arg of args) {
    const name = arg.split('=')[0]
    const pair = /^--window-(size|position)=(-?\d{1,5}),(-?\d{1,5})$/.exec(arg)
    const valid = pair ? pair.slice(2).every(n => Math.abs(+n) <= 32767 && (pair[1] === 'position' || +n > 0))
      : ['--start-maximized', '--start-fullscreen', '--mute-audio', '--hide-scrollbars'].includes(arg)
    if (!valid || seen.has(name)) throw TypeError('UNSUPPORTED_ARGUMENT')
    seen.add(name)
  }
  return args
}

// Only the kernel knows the complete UA for a saved profile.
function validateUserAgent(value?: string) {
  if (value === undefined) return
  if (value.length > 256 || /[^\x20-\x7e]/.test(value)) throw TypeError('INVALID_USER_AGENT')
  if (value.startsWith('Mozilla/5.0 (')) {
    const index = value.indexOf(' App-')
    if (index < 0) return
    value = value.slice(index + 1)
  }
  if (value.length > 80 || !/^App-[A-Za-z0-9_-]+\/[0-9]+(?:\.[0-9]+)*$/.test(value)) {
    throw TypeError('INVALID_USER_AGENT')
  }
}

export async function prepareLaunch(options: unknown = {}): Promise<PreparedLaunch> {
  const { request, sdk } = normalizeOptions(options)
  const { runtime, stableOptions } = request
  const { headless = true, geoip } = runtime
  validateUserAgent(runtime.userAgent)
  const startupUrls = runtime.startupUrls ?? []
  validateTabs(startupUrls)
  delete runtime.startupUrls
  const args = [...windowArgs(runtime.args), ...await extensionArgs(runtime.extensionPaths)]
  delete runtime.args
  delete runtime.extensionPaths
  const { licenseKey, licenseRoute, ...kernel } = sdk
  if (Object.keys(kernel).some(k => !['browserVersion', 'releaseChannel'].includes(k)) || Object.keys(runtime).some(k =>
    !['headless', 'proxy', 'geoip', 'geolocation', 'webrtcIp', 'colorScheme',
      'allow3pCookies', 'searchEngine', 'userAgent'].includes(k))) throw TypeError('UNSUPPORTED_OPTION')
  delete runtime.headless
  const proxy = runtime.proxy || geoip ? proxyConfig(runtime) : undefined
  const authorize = await licenseOptions(licenseKey ?? process.env.ORBI_LICENSE_KEY, licenseRoute, proxy)
  const observation: Observation = {}
  if (proxy && (geoip || (stableOptions.webrtc === 'custom' && runtime.webrtcIp !== undefined))) {
    if (geoip) stage('GeoIP: checking proxy exit')
    observation.exitIp = await probe(proxy)
    if (geoip) Object.assign(observation, await coreCall('runtime.geoip', {
      root: geoRoot(), ip: observation.exitIp
    }))
  }
  return { headless, request: { ...request, observation }, args, startupUrls, kernel, authorize }
}
