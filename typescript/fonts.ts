import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, unlink, utimes, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { curl } from './city.js'
import { defaultTargetPlatform, fontPlatform, TARGET_PLATFORMS } from './environment.js'
import { Progress, stage } from './progress.js'
import { errorCode } from './errors.js'
import type { TargetPlatform } from './types.js'

interface FontFace {
  index: number
  family: string
  fullName: string
  postScriptName: string
}

interface FontEntry {
  name: string
  sizeBytes: number
  sha256: string
  faces: FontFace[]
}

interface FontCatalog {
  version: number
  files: FontEntry[]
}

interface FontOptions {
  platform?: TargetPlatform
  root?: string
}

const run = promisify(execFile)
const MAX_CATALOG_COMPRESSED = 2 * 1024 * 1024
const MAX_CATALOG_JSON = 8 * 1024 * 1024
const MAX_FILE_SIZE = 512 * 1024 * 1024
const MAX_TOTAL_SIZE = 2 * 1024 * 1024 * 1024
const MAX_FILES = 4096
const MAX_FACES = 256
const sha256Pattern = /^[0-9a-f]{64}$/
const catalogKeys = ['files', 'version']
const entryKeys = ['faces', 'name', 'sha256', 'sizeBytes']
const faceKeys = ['family', 'fullName', 'index', 'postScriptName']

function baseUrl() {
  const raw = process.env.ORBI_FONT_BASE_URL ?? 'https://download.orbibrowser.com'
  let url
  try { url = new URL(raw) } catch { throw Error('INVALID_FONT_BASE_URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  const local = !!process.env.ORBI_FONT_BASE_URL && url.protocol === 'http:' && loopback
  if ((url.protocol !== 'https:' && !local) || !url.hostname || url.username || url.password ||
      url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw Error('INVALID_FONT_BASE_URL')
  }
  return { origin: url.origin, local }
}

export function fontRoot() {
  const root = process.env.ORBI_FONT_ROOT ?? path.join(os.homedir(), '.orbibrowser', 'fonts')
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw Error('INVALID_FONT_ROOT')
  return root
}

function hasKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === keys.join(',')
}

function validList(value: unknown, max: number): value is unknown[] {
  return Array.isArray(value) && value.length > 0 && value.length <= max
}

function validInteger(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function isFontFilename(name: unknown): name is string {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name) > 255 ||
      !/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(name)) return false
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  if (!['.ttf', '.otf', '.ttc', '.otc'].includes(name.slice(dot).toLowerCase())) return false
  const stem = name.slice(0, name.indexOf('.')).replace(/ +$/, '').toUpperCase()
  return !['CON', 'PRN', 'AUX', 'NUL'].includes(stem) && !/^(?:COM|LPT)[1-9]$/.test(stem)
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 1024 &&
    value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
}

function validateFaces(faces: unknown): asserts faces is FontFace[] {
  if (!validList(faces, MAX_FACES)) throw Error('INVALID_FONT_CATALOG')
  const indexes = new Set<number>()
  for (const face of faces) {
    if (!hasKeys(face, faceKeys) || !validInteger(face.index, 0, 65535) ||
        indexes.has(face.index) || !validName(face.family) || !validName(face.fullName) ||
        !validName(face.postScriptName)) throw Error('INVALID_FONT_CATALOG')
    indexes.add(face.index)
  }
}

export function parseCatalog(bytes: Buffer): FontCatalog {
  if (!Buffer.isBuffer(bytes) || bytes.length < 18 || bytes.length > MAX_CATALOG_COMPRESSED ||
      bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw Error('INVALID_FONT_CATALOG')
  let text
  try { text = gunzipSync(bytes, { maxOutputLength: MAX_CATALOG_JSON }).toString('utf8') }
  catch { throw Error('INVALID_FONT_CATALOG') }
  let value: unknown
  try { value = JSON.parse(text) } catch { throw Error('INVALID_FONT_CATALOG') }
  if (!hasKeys(value, catalogKeys) || !validInteger(value.version, 1) || !validList(value.files, MAX_FILES)) {
    throw Error('INVALID_FONT_CATALOG')
  }
  const names = new Set<string>()
  let total = 0
  const files: FontEntry[] = []
  for (const entry of value.files) {
    if (!hasKeys(entry, entryKeys) || !isFontFilename(entry.name) ||
        !validInteger(entry.sizeBytes, 12, MAX_FILE_SIZE) ||
        typeof entry.sha256 !== 'string' || !sha256Pattern.test(entry.sha256)) {
      throw Error('INVALID_FONT_CATALOG')
    }
    validateFaces(entry.faces)
    const folded = entry.name.toLowerCase()
    if (names.has(folded)) throw Error('INVALID_FONT_CATALOG')
    names.add(folded)
    total += entry.sizeBytes
    if (total > MAX_TOTAL_SIZE) throw Error('INVALID_FONT_CATALOG')
    files.push({ name: entry.name, sizeBytes: entry.sizeBytes, sha256: entry.sha256, faces: entry.faces })
  }
  return { version: value.version, files }
}

export async function fileDigest(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function missingFile(error: unknown) {
  if (errorCode(error) === 'ENOENT') return null
  throw error
}

async function matchesFile(file: string, entry: FontEntry) {
  const info = await lstat(file).catch(missingFile)
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== entry.sizeBytes) return false
  return await fileDigest(file) === entry.sha256
}

async function readLocalCatalog(file: string) {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CATALOG_COMPRESSED) return null
    return parseCatalog(await readFile(file))
  } catch {
    return null
  }
}

async function catalogFilesMatch(directory: string, catalog: FontCatalog) {
  for (const entry of catalog.files) {
    if (!await matchesFile(path.join(directory, entry.name), entry)) return false
  }
  return true
}

function protocolArgs(local: boolean) {
  return local ? ['--noproxy', '*', '--proto', '=http'] :
    ['--location', '--max-redirs', '4', '--proto', '=https', '--proto-redir', '=https']
}

async function download(url: string, destination: string, maxBytes: number, local: boolean, timeout: number) {
  const args = ['-q', '--silent', '--fail', ...protocolArgs(local),
    '--connect-timeout', '15', '--max-time', String(timeout), '--max-filesize', String(maxBytes),
    '--output', destination, '--write-out', '%{http_code}', '--url', url]
  let stdout
  try { ({ stdout } = await run(curl, args, { windowsHide: true, timeout: (timeout + 5) * 1000 })) }
  catch { throw Error('FONT_DOWNLOAD_FAILED') }
  if (stdout !== '200') throw Error('FONT_DOWNLOAD_FAILED')
  const info = await lstat(destination).catch(() => null)
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    throw Error('FONT_DOWNLOAD_FAILED')
  }
}

async function acquireLock(directory: string, background: boolean) {
  const file = path.join(directory, '.sync-lock')
  const owner = randomBytes(16).toString('hex')
  let deadline = performance.now() + 630000
  let last = -1
  for (;;) {
    try {
      const handle = await open(file, 'wx', 0o600)
      try { await handle.writeFile(owner) } finally { await handle.close() }
      return {
        async refresh() {
          if (await readFile(file, 'utf8') !== owner) throw Error('FONT_SYNC_TIMEOUT')
          const now = new Date()
          await utimes(file, now, now)
        },
        async release() {
          try { if (await readFile(file, 'utf8') === owner) await unlink(file) } catch {}
        }
      }
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
      if (performance.now() >= deadline) throw Error('FONT_SYNC_TIMEOUT')
      const info = await lstat(file).catch(() => null)
      if (!info) continue
      if (!info.isFile() || info.isSymbolicLink()) throw Error('INVALID_FONT_ROOT')
      if (info.mtimeMs !== last) {
        last = info.mtimeMs
        deadline = performance.now() + 630000
      }
      // Go prefetch workers use a short, renewable "bg:" + 32 hex lease.
      const age = Date.now() - info.mtimeMs
      if (age > 600000 || (info.size === 35 && age > 15000 &&
          (await readFile(file, 'utf8').catch(missingFile))?.startsWith('bg:'))) {
        const current = await lstat(file).catch(() => null)
        if (current?.ino === info.ino && current.mtimeMs === info.mtimeMs) await unlink(file).catch(missingFile)
        continue
      }
      if (background) return null
      await delay(100)
    }
  }
}

async function ensureDirectory(directory: string, mode = 0o700) {
  await mkdir(directory, { recursive: true, mode })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('INVALID_FONT_ROOT')
}

async function removeFileIfPresent(file: string) {
  const info = await lstat(file).catch(missingFile)
  if (!info) return
  if (!info.isFile() || info.isSymbolicLink()) throw Error('INVALID_FONT_PACK')
  await unlink(file)
}

export async function syncFonts(options: FontOptions = {}) {
  const result = await syncPack(options, false)
  if (!result) throw Error('FONT_SYNC_TIMEOUT')
  return result
}

async function syncPack({ platform = defaultTargetPlatform(), root = fontRoot() }: FontOptions, background: boolean) {
  if (!TARGET_PLATFORMS.includes(platform)) throw TypeError('INVALID_TARGET_PLATFORM')
  const folder = fontPlatform(platform)
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw Error('INVALID_FONT_ROOT')
  await ensureDirectory(root)
  const directory = path.join(root, folder)
  await ensureDirectory(directory)
  const { origin, local } = baseUrl()
  const catalogUrl = `${origin}/fonts/${folder}/catalog`
  const lock = await acquireLock(directory, background)
  if (!lock) return
  try {
    const catalogPath = path.join(directory, 'catalog')
    if (background && existsSync(catalogPath)) return
    const catalogTemp = path.join(directory, `.catalog.${randomBytes(8).toString('hex')}.download`)
    let fetched
    try {
      await removeFileIfPresent(catalogTemp)
      await download(catalogUrl, catalogTemp, MAX_CATALOG_COMPRESSED, local, 30)
      const bytes = await readFile(catalogTemp)
      fetched = { bytes, catalog: parseCatalog(bytes) }
    } catch (error) {
      await removeFileIfPresent(catalogTemp).catch(() => {})
      if (error instanceof Error && error.message === 'INVALID_FONT_CATALOG') throw error
      const localCatalog = await readLocalCatalog(catalogPath)
      if (localCatalog && await catalogFilesMatch(directory, localCatalog)) {
        return { updated: false, offline: true, version: localCatalog.version, files: localCatalog.files.length, downloaded: 0 }
      }
      throw Error('FONT_CATALOG_UNAVAILABLE')
    } finally {
      await removeFileIfPresent(catalogTemp).catch(() => {})
    }
    const previousBytes = await readFile(catalogPath).catch(() => null)
    const oldCatalog = previousBytes ? await readLocalCatalog(catalogPath) : null
    const missing = []
    for (const entry of fetched.catalog.files) {
      if (!await matchesFile(path.join(directory, entry.name), entry)) missing.push(entry)
    }
    const label = { macos: 'macOS', windows: 'Windows', android: 'Android' }[platform] + ' fonts'
    const progress = missing.length && !background
      ? new Progress(label, missing.reduce((total, entry) => total + entry.sizeBytes, 0)) : null
    const pending = []
    for (const entry of missing) {
      await lock.refresh()
      const target = path.join(directory, entry.name)
      const temp = `${target}.new`
      await removeFileIfPresent(temp)
      const transfer = () => download(`${origin}/fonts/${folder}/objects/${entry.sha256}`, temp,
        entry.sizeBytes, local, 120)
      if (progress) await progress.track(temp, entry.sizeBytes, transfer)
      else await transfer()
      const info = await lstat(temp)
      if (!info.isFile() || info.isSymbolicLink() || info.size !== entry.sizeBytes ||
          await fileDigest(temp) !== entry.sha256) {
        await removeFileIfPresent(temp).catch(() => {})
        throw Error('INVALID_FONT_FILE')
      }
      pending.push({ entry, target, temp, old: `${target}.old` })
    }
    await lock.refresh()
    if (progress) stage(`Installing verified ${label}`)
    for (const item of pending) {
      await removeFileIfPresent(item.old)
      const exists = await lstat(item.target).catch(missingFile)
      if (exists) {
        if (!exists.isFile() || exists.isSymbolicLink()) throw Error('INVALID_FONT_PACK')
        await rename(item.target, item.old)
      }
      await rename(item.temp, item.target)
    }
    const sameCatalog = previousBytes && previousBytes.equals(fetched.bytes)
    if (!sameCatalog) {
      const tempCatalog = path.join(directory, `.catalog.${randomBytes(8).toString('hex')}.tmp`)
      try {
        await writeFile(tempCatalog, fetched.bytes, { mode: 0o600, flag: 'wx' })
        await rename(tempCatalog, catalogPath)
      } catch (error) {
        await unlink(tempCatalog).catch(() => {})
        throw error
      }
    }
    for (const item of pending) await removeFileIfPresent(item.old)
    if (oldCatalog) {
      const current = new Set(fetched.catalog.files.map(entry => entry.name.toLowerCase()))
      for (const old of oldCatalog.files) {
        if (current.has(old.name.toLowerCase())) continue
        await removeFileIfPresent(path.join(directory, old.name))
        await removeFileIfPresent(path.join(directory, `${old.name}.new`))
        await removeFileIfPresent(path.join(directory, `${old.name}.old`))
      }
    }
    if (progress) stage(`${label} ready`)
    return {
      updated: pending.length > 0 || !sameCatalog,
      offline: false,
      version: fetched.catalog.version,
      files: fetched.catalog.files.length,
      downloaded: pending.length
    }
  } finally {
    await lock.release()
  }
}

const self = fileURLToPath(import.meta.url)

export function prefetchFonts(active: TargetPlatform) {
  if (process.env.ORBI_PREFETCH_FONTS === '0') return
  try {
    const root = fontRoot()
    const targets = TARGET_PLATFORMS.filter(p =>
      p !== active && !existsSync(path.join(root, fontPlatform(p), 'catalog')))
    if (!targets.length) return
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => key.toUpperCase() !== 'ORBI_LICENSE_KEY'))
    const child = spawn(process.execPath, [self, '--prefetch', ...targets], {
      env, stdio: 'ignore', detached: true, windowsHide: true
    })
    child.once('error', () => {})
    child.unref()
  } catch { /* Optional cache warming must not fail an active session. */ }
}

if (process.argv[1] === self && process.argv[2] === '--prefetch') {
  for (const platform of TARGET_PLATFORMS) {
    if (process.argv.slice(3).includes(platform)) {
      try { await syncPack({ platform }, true) } catch { /* Retry on demand. */ }
    }
  }
}
