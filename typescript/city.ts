import { createHash, randomBytes } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { errorCode } from './errors.js'

export interface CityRecord {
  country?: { iso_code?: string }
  location?: { time_zone?: string; latitude?: number; longitude?: number; accuracy_radius?: number }
}

interface CityReader {
  metadata: {
    databaseType: string
    ipVersion: number
    binaryFormatMajorVersion: number
    nodeCount: number
    buildEpoch: Date
  }
  get(ipAddress: string): CityRecord | null
}

// Keep the optional decoder out of the required build and runtime dependencies.
function loadDecoder(): Promise<{ Reader: new (data: Buffer) => CityReader }> {
  const name = 'mmdb-lib'
  return import(name)
}

function windowsRoot(key: 'SystemRoot' | 'LOCALAPPDATA') {
  const dir = process.env[key]
  if (!dir) throw Error('MISSING_WINDOWS_DIRECTORY')
  return dir
}

const win = process.platform === 'win32'
export const curl = win ? path.join(windowsRoot('SystemRoot'), 'System32', 'curl.exe') : '/usr/bin/curl'
const mirror = 'https://raw.githubusercontent.com/P3TERX/GeoLite.mmdb/download/GeoLite2-City.mmdb'
const limit = 128 * 1024 * 1024
const day = 86400000
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const self = fileURLToPath(import.meta.url)

async function location() {
  const root = process.env.ORBI_CACHE_ROOT ?? (win
    ? path.join(windowsRoot('LOCALAPPDATA'), 'OrbiBrowser', 'Cache')
    : path.join(os.homedir(), 'Library', 'Caches', 'OrbiBrowser'))
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw Error()
  const dir = path.join(root, 'geoip')
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  for (const p of [root, dir]) if (!(await fs.lstat(p)).isDirectory()) throw Error()
  return path.join(dir, 'GeoLite2-City.cache')
}

async function decode(data: Buffer) {
  const { Reader } = await loadDecoder()
  const reader = new Reader(data)
  const m = reader.metadata
  if (m.databaseType !== 'GeoLite2-City' || m.ipVersion !== 6 || m.binaryFormatMajorVersion !== 2 ||
      m.nodeCount < 1000000 || !Number.isFinite(+m.buildEpoch)) throw Error()
  return reader
}

function expired(epoch: number, now: number) {
  return epoch <= now - 30 * day || epoch > now + day
}

async function read(file: string, locked = false) {
  const info = await fs.lstat(file).catch((e: unknown) => { if (errorCode(e) !== 'ENOENT') throw e })
  if (!info) return
  if (!info.isFile()) throw Error()
  if (info.size <= 64 || info.size > limit + 64) return
  const bytes = await fs.readFile(file)
  const data = bytes.subarray(64)
  if (data.length > limit || digest(data) !== bytes.toString('utf8', 0, 64)) return
  const reader = await decode(data)
  const now = Date.now()
  const epoch = +reader.metadata.buildEpoch
  if (expired(epoch, now)) {
    // Re-read under the shared writer lock before removing an old edition.
    if (locked && epoch <= now - 30 * day) await fs.unlink(file)
    return
  }
  const age = now - info.mtimeMs
  return { reader, stale: age < 0 || age >= 30 * day || (now - epoch >= 23 * day && age >= day) }
}

async function update(file: string, background: boolean) {
  const lock = file + '.sdk-lock'
  const deadline = performance.now() + 400000
  for (;;) {
    try {
      await (await fs.open(lock, 'wx', 0o600)).close()
      break
    } catch (e) {
      if (errorCode(e) !== 'EEXIST' || performance.now() >= deadline) throw e
      const info = await fs.lstat(lock).catch(() => null)
      if (info && !info.isFile()) throw Error()
      if (info && Date.now() - info.mtimeMs > 450000) await fs.unlink(lock).catch(() => {})
      else if (background) return
      else await delay(100)
    }
  }
  const temp = file + '.' + randomBytes(16).toString('hex')
  try {
    const old = await read(file, true)
    if (old && !old.stale) return old.reader
    const { stdout } = await promisify(execFile)(curl, [
      '-q', '--silent', '--fail', '--proto', '=https', '--connect-timeout', '15',
      '--max-time', '360', '--retry', '1', '--retry-max-time', '30', '--max-filesize',
      String(limit), '--output', temp, '--write-out', '%{http_code}', mirror
    ], { windowsHide: true, timeout: 395000 })
    const info = await fs.lstat(temp)
    if (stdout !== '200' || !info.isFile() || info.size > limit) throw Error()
    const bytes = await fs.readFile(temp)
    const reader = await decode(bytes)
    const epoch = +reader.metadata.buildEpoch
    if (expired(epoch, Date.now()) ||
        (old && epoch < +old.reader.metadata.buildEpoch)) throw Error()
    await fs.writeFile(temp, Buffer.concat([Buffer.from(digest(bytes)), bytes]))
    await fs.rename(temp, file)
    return reader
  } finally {
    await fs.unlink(temp).catch(() => {})
    await fs.unlink(lock)
  }
}

export async function cityReader(): Promise<CityReader> {
  // An optional decoder missing from the install must not cause a download.
  try { await loadDecoder() }
  catch { throw Error('GeoIP requires mmdb-lib') }
  try {
    const file = await location()
    const cache = await read(file)
    const reader = cache?.reader ?? await update(file, false)
    if (!reader) throw Error()
    if (cache?.stale) {
      try {
        const child = spawn(process.execPath, [self, '--refresh'], {
          stdio: 'ignore', detached: true, windowsHide: true
        })
        child.once('error', () => {})
        child.unref()
      } catch { /* Retry on the next launch. */ }
    }
    return reader
  } catch {
    throw Error('GEOIP_UNAVAILABLE')
  }
}

if (process.argv[1] === self && process.argv[2] === '--refresh') {
  try { await update(await location(), true) } catch { process.exitCode = 1 }
}
