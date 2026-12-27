import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { isKernelMajor, isKernelVersion, parseKernelVersion } from './environment.mjs'
import { bundleLabels, host } from './host.mjs'

const base = 'https://download.orbibrowser.com/kernels'
const embedded = new URL('../contract/releases-v1.json', import.meta.url)
const manifestLimit = 2 * 1024 * 1024
const digest = /^[0-9a-f]{64}$/
const invalid = () => Error('INVALID_RELEASE_MANIFEST')

export function compareVersions(a, b) {
  const left = parseKernelVersion(a).parts
  const right = parseKernelVersion(b).parts
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i]
  }
  return 0
}

function parse(bytes) {
  if (bytes.length > manifestLimit) throw invalid()
  let data
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw invalid() }
  if (data?.version !== 1 || !Array.isArray(data.releases)) throw invalid()
  return data.releases
}

async function fetchManifest() {
  const response = await fetch(base + '/releases-v1.json', {
    redirect: 'manual', signal: AbortSignal.timeout(10000)
  })
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > manifestLimit) {
    await response.body?.cancel()
    if (response.status >= 400) return null
    throw invalid()
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > manifestLimit) throw invalid()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function manifest() {
  const file = process.env.ORBI_RELEASE_MANIFEST
  if (file !== undefined) {
    if (!path.isAbsolute(file)) throw invalid()
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size > manifestLimit) throw invalid()
      return { entries: parse(await readFile(file)), privateManifest: true }
    } catch { throw invalid() }
  }

  const bytes = await fetchManifest().catch(error => {
    if (error.message === 'INVALID_RELEASE_MANIFEST') throw error
    return null
  })
  // Never mask a malformed, redirected or explicitly empty CDN manifest.
  const entries = parse(bytes ?? await readFile(embedded))
  if (bytes === null && !entries.length) throw Error('RELEASE_MANIFEST_UNAVAILABLE')
  return { entries, privateManifest: false }
}

function validate(item, privateManifest) {
  if (!item || typeof item.host !== 'string' || !Object.hasOwn(bundleLabels, item.host) ||
      !['stable', 'preview'].includes(item.channel) || !isKernelVersion(item.version) ||
      !item.version.split('.').every(n => Number.isSafeInteger(Number(n))) ||
      ![item.sha256, item.executableSha256, item.executable, item.url].every(v => typeof v === 'string') ||
      !digest.test(item.sha256) || !digest.test(item.executableSha256) ||
      !item.executable.split('/').every(s => /^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/.test(s) && !/[. ]$/.test(s)) ||
      !Number.isSafeInteger(item.bytes) || item.bytes <= 0 || item.bytes > 2 ** 31) throw invalid()
  if (!item.url.isWellFormed() || /[\x00-\x1f\x7f]/.test(item.url)) throw Error('INVALID_KERNEL_URL')
  const expected = `${base}/${item.version}/OrbiBrowser-${bundleLabels[item.host]}.zip`
  if (!privateManifest && item.url !== expected) throw Error('INVALID_KERNEL_URL')
  let url
  try { url = new URL(item.url) } catch { throw Error('INVALID_KERNEL_URL') }
  const local = privateManifest && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((!local && url.protocol !== 'https:') || !url.hostname || url.username || url.password || url.port === '0' || url.hash) {
    throw Error('INVALID_KERNEL_URL')
  }
  return { ...item, local }
}

export async function selectRelease({ browserVersion: version, releaseChannel = 'stable' } = {}) {
  if (!host) throw Error('UNSUPPORTED_HOST')
  if (!['stable', 'preview'].includes(releaseChannel) ||
      (version !== undefined && !isKernelMajor(version) && !isKernelVersion(version))) {
    throw TypeError('INVALID_KERNEL_VERSION')
  }
  const { entries, privateManifest } = await manifest()
  let latest
  const seen = new Set()
  for (const entry of entries) {
    const item = validate(entry, privateManifest)
    const key = `${item.host}/${item.channel}/${item.version}`
    if (seen.has(key)) throw invalid()
    seen.add(key)
    if (item.host !== host || item.channel !== releaseChannel) continue
    if (version !== undefined && !(isKernelMajor(version)
      ? item.version.startsWith(version + '.') : item.version === version)) continue
    if (!latest || compareVersions(item.version, latest.version) > 0) latest = item
  }
  if (!latest) throw Error('KERNEL_NOT_PUBLISHED')
  return latest
}
