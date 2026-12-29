import { stage } from './progress.js'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { isKernelMajor, isKernelVersion, parseKernelVersion } from './environment.js'
import { bundleLabels, host, isHost, type Host } from './host.js'
import type { ReleaseChannel } from './types.js'

export interface Release {
  host: Host
  channel: ReleaseChannel
  version: string
  url: string
  bytes: number
  sha256: string
  executable: string
  executableSha256: string
  local: boolean
}

const base = 'https://download.orbibrowser.com/kernels'
const embedded = new URL('../../contract/releases.json', import.meta.url)
const manifestLimit = 2 * 1024 * 1024
const digest = /^[0-9a-f]{64}$/
const invalid = () => Error('INVALID_RELEASE_MANIFEST')

export function isReleaseChannel(channel: unknown): channel is ReleaseChannel {
  return channel === 'stable' || channel === 'preview'
}

export function compareVersions(a: string, b: string) {
  const left = parseKernelVersion(a).parts
  const right = parseKernelVersion(b).parts
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i]
  }
  return 0
}

function parse(bytes: Uint8Array): unknown[] {
  if (bytes.length > manifestLimit) throw invalid()
  let data: { version?: unknown; releases?: unknown } | null
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw invalid() }
  if (data?.version !== 1 || !Array.isArray(data.releases)) throw invalid()
  return data.releases
}

async function fetchManifest(file = "releases.json"): Promise<Buffer | null> {
  const response = await fetch(base + '/' + file, {
    redirect: 'manual', signal: AbortSignal.timeout(10000)
  })
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > manifestLimit) {
    await response.body?.cancel()
    if (response.status === 404 && file === 'releases.json') return fetchManifest('releases-v1.json')
    if (response.status >= 400) return null
    throw invalid()
  }
  const chunks: Uint8Array[] = []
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

  stage('Checking kernel releases')
  const bytes = await fetchManifest().catch((error: unknown) => {
    if (error instanceof Error && error.message === 'INVALID_RELEASE_MANIFEST') throw error
    return null
  })
  // Never mask a malformed, redirected or explicitly empty CDN manifest.
  const entries = parse(bytes ?? await readFile(embedded))
  if (bytes === null && !entries.length) throw Error('RELEASE_MANIFEST_UNAVAILABLE')
  return { entries, privateManifest: false }
}

function checkEntry(value: unknown): asserts value is Omit<Release, 'local'> {
  if (!value || typeof value !== 'object') throw invalid()
  const item = value as Record<string, unknown>
  if (!isHost(item.host) || !isReleaseChannel(item.channel) ||
      typeof item.version !== 'string' || !isKernelVersion(item.version) ||
      !item.version.split('.').every(n => Number.isSafeInteger(Number(n))) ||
      typeof item.sha256 !== 'string' || !digest.test(item.sha256) ||
      typeof item.executableSha256 !== 'string' || !digest.test(item.executableSha256) ||
      typeof item.executable !== 'string' || typeof item.url !== 'string' ||
      !item.executable.split('/').every(s => /^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/.test(s) && !/[. ]$/.test(s)) ||
      typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes <= 0 || item.bytes > 2 ** 31) {
    throw invalid()
  }
}

function validate(item: unknown, privateManifest: boolean): Release {
  checkEntry(item)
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

// The CLI passes unvalidated strings; the public SDK accepts KernelOptions.
export async function selectRelease({
  browserVersion: version, releaseChannel = 'stable'
}: { browserVersion?: string; releaseChannel?: string } = {}): Promise<Release> {
  if (!host) throw Error('UNSUPPORTED_HOST')
  if (!isReleaseChannel(releaseChannel) ||
      (version !== undefined && !isKernelMajor(version) && !isKernelVersion(version))) {
    throw TypeError('INVALID_KERNEL_VERSION')
  }
  const { entries, privateManifest } = await manifest()
  let latest: Release | undefined
  const seen = new Set<string>()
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
